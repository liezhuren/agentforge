/**
 * 子进程执行层。
 *
 * 这一层必须比业务逻辑更小心 —— 一个「检查工具」自己把宿主卡死，比它检查不通过糟得多。
 * 下面每一条都是从真实事故里换来的：
 *
 * 1. **必须挂 `error` 监听器。** spawn 失败是**异步** `error` 事件，`try/catch` 抓不到；
 *    没有监听器时 Node 会直接终结整个进程 —— 也就是「命令不存在」能把 MCP 服务器搞死。
 *
 * 2. **必须杀进程树。** `npm run test` 会派生子进程；只杀 npm 会留下孤儿进程占着端口，
 *    下一次检查就会莫名其妙失败。Windows 用 `taskkill /T /F`，POSIX 用负 PID 杀进程组。
 *
 * 3. **必须限制输出体积。** 一次失败的构建可以吐几 MB 的 stderr；
 *    这些内容要进 MCP 响应（可能进模型上下文）。截断并**明确标注已截断**。
 *
 * 4. **输出走临时文件，不走管道。** 管道式 stdio 在某些受限沙箱里会 EPERM，
 *    而「拿不到输出」会让检查结果看起来像「没有输出」。文件重定向没有这个问题。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, open, readFile, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IS_WIN = process.platform === 'win32';
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

export type RunResult = {
  commandLine: string;
  cwd: string;
  exitCode: number | null;
  /** 超时被杀或调用方中止。 */
  termination: 'timeout' | 'aborted' | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  /** spawn 本身失败（命令不存在等）时的错误信息 —— 与「命令跑了但失败」区分开。 */
  spawnError?: string;
};

export type RunOptions = {
  cwd: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
};

/** 把命令与参数拼成一条命令行（仅在 shell 模式下使用）。 */
function toCommandLine(cmd: string, args: readonly string[]): string {
  const quote = (s: string): string => {
    if (s === '') return '""';
    if (!/[\s"'\\$`&|<>^()%!]/.test(s)) return s;
    // Windows 与 POSIX 的引号规则不同，各自用最常见且正确的那一种。
    return IS_WIN ? `"${s.replace(/"/g, '\\"')}"` : `'${s.replace(/'/g, `'\\''`)}'`;
  };
  return [cmd, ...args].map(quote).join(' ');
}

/**
 * 启动一个进程，但**不等待它结束** —— 给需要「起服务再探测」的场景用。
 *
 * 返回的句柄必须被 `stop()`；调用方要保证在 finally 里停掉，
 * 否则会留下占着端口的孤儿进程。
 */
/**
 * 「这个命令压根不存在」的识别。
 *
 * 为什么需要单独识别：经 shell 启动时（`cmd.exe /c` / `sh -c`），
 * **spawn 会成功** —— 因为执行的是 shell 本身。命令不存在是 shell 报的错，
 * 表现为退出码 9009（cmd）或 127（sh）+ 一段固定的 stderr。
 *
 * 这两种情况的处置完全不同：
 *   - 命令跑了但失败 → 项目真的有问题 → fail
 *   - 命令不存在     → 工具没装 / 脚本名写错 → 也要 fail，但结论要说清（`tool-not-found`）
 * 如果混为一谈，报告里会出现「测试失败」而真实原因是 `vitest` 没装。
 */
const NOT_FOUND_PATTERNS: readonly RegExp[] = [
  /is not recognized as an internal or external command/i, // cmd.exe
  /The term '[^']*' is not recognized/i, // PowerShell
  /command not found/i, // sh/bash
  /^ENOENT$/m,
  /Cannot find module '[^']*'/, // node 直接执行 .js 时
];

export function isCommandNotFound(r: RunResult): boolean {
  if (r.spawnError !== undefined) return true;
  if (r.termination !== null) return false; // 被杀了，不是找不到
  if (r.exitCode === 9009) return true; // cmd.exe "not recognized"
  if (r.exitCode === 127) return true; // POSIX "command not found"
  return NOT_FOUND_PATTERNS.some((re) => re.test(r.stderr));
}

export type ManagedProcess = {
  child: ChildProcess;
  pid: number | undefined;
  /** 已退出则返回退出码，否则 null。 */
  exited: () => number | null;
  /** 杀掉整个进程树。幂等。 */
  stop: () => Promise<void>;
  stdoutPath: string;
  stderrPath: string;
  /** 读到目前为止的输出（带截断）。 */
  readOutput: (maxBytes?: number) => Promise<{ stdout: string; stderr: string; truncated: boolean }>;
};

export type SpawnResult =
  | { ok: true; handle: ManagedProcess }
  | { ok: false; error: string };

async function openRedirects(): Promise<{ dir: string; out: FileHandle; err: FileHandle }> {
  const dir = await mkdtemp(join(tmpdir(), 'anchor-mcp-'));
  return { dir, out: await open(join(dir, 'out.txt'), 'w'), err: await open(join(dir, 'err.txt'), 'w') };
}

function spawnShell(commandLine: string, cwd: string, out: FileHandle, err: FileHandle, env?: RunOptions['env']): ChildProcess {
  const baseEnv = { ...process.env, ...(env ?? {}) };
  if (IS_WIN) {
    return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', commandLine], {
      cwd,
      stdio: ['ignore', out.fd, err.fd],
      windowsHide: true,
      // 让 cmd.exe 原样接收命令行，不被 Node 再转义一次
      windowsVerbatimArguments: true,
      env: baseEnv,
    });
  }
  return spawn('/bin/sh', ['-c', commandLine], {
    cwd,
    stdio: ['ignore', out.fd, err.fd],
    detached: true,
    env: baseEnv,
  });
}

/** 杀掉整个进程树。 */
async function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (IS_WIN) {
    await new Promise<void>((resolve) => {
      const k = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      k.on('error', () => resolve());
      k.on('exit', () => resolve());
    });
    return;
  }
  try {
    // 负 PID = 整个进程组（因为 spawn 时 detached: true）
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已经没了 */
    }
  }
}

async function readCapped(
  path: string,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  try {
    const buf = await readFile(path);
    if (buf.length <= maxBytes) return { text: buf.toString('utf8'), truncated: false };
    // 截断时保留**尾部**：错误信息通常在最后
    return {
      text: `…（前 ${buf.length - maxBytes} 字节已省略）\n` + buf.subarray(buf.length - maxBytes).toString('utf8'),
      truncated: true,
    };
  } catch {
    return { text: '', truncated: false };
  }
}

/**
 * 启动一个受管进程（不等待结束）。
 *
 * `spawn` 的失败必须是返回值而不是抛异常，这样调用方能把「命令不存在」
 * 和「命令跑了但退出码非零」区分开。
 */
export async function spawnManaged(
  cmd: string,
  args: readonly string[],
  opts: RunOptions,
): Promise<SpawnResult> {
  const commandLine = toCommandLine(cmd, args);
  const { dir, out, err } = await openRedirects();

  let child: ChildProcess;
  try {
    child = spawnShell(commandLine, opts.cwd, out, err, opts.env);
  } catch (e) {
    await out.close().catch(() => {});
    await err.close().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: (e as Error).message };
  }

  let exitCode: number | null = null;
  const spawnFailure = new Promise<string | null>((resolve) => {
    child.on('error', (e) => resolve(e.message));
    child.on('exit', (code) => {
      exitCode = code;
      resolve(null);
    });
  });
  // 立刻探一下 spawn 是否已经失败（ENOENT 通常在下一个 tick 抛出）
  const earlyFailure = await Promise.race([
    spawnFailure,
    new Promise<'pending'>((r) => setImmediate(() => r('pending'))),
  ]);
  if (earlyFailure !== 'pending' && earlyFailure !== null && exitCode === null) {
    await out.close().catch(() => {});
    await err.close().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: earlyFailure };
  }

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await killTree(child);
    await out.close().catch(() => {});
    await err.close().catch(() => {});
  };

  return {
    ok: true,
    handle: {
      child,
      pid: child.pid,
      exited: () => exitCode,
      stop,
      stdoutPath: join(dir, 'out.txt'),
      stderrPath: join(dir, 'err.txt'),
      readOutput: async (maxBytes = DEFAULT_MAX_OUTPUT_BYTES) => {
        const o = await readCapped(join(dir, 'out.txt'), maxBytes);
        const e = await readCapped(join(dir, 'err.txt'), maxBytes);
        return { stdout: o.text, stderr: e.text, truncated: o.truncated || e.truncated };
      },
    },
  };
}

/**
 * 跑完一个命令并等它结束。
 *
 * 超时/中止时会杀**整个进程树**，并把 `termination` 标记出来 ——
 * 「超时被杀」和「自己以 1 退出」是两件完全不同的事，不能混成一个退出码。
 */
export async function runToCompletion(
  cmd: string,
  args: readonly string[],
  opts: RunOptions,
): Promise<RunResult> {
  const commandLine = toCommandLine(cmd, args);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const started = Date.now();
  const spawned = await spawnManaged(cmd, args, { ...opts, timeoutMs });

  if (!spawned.ok) {
    return {
      commandLine,
      cwd: opts.cwd,
      exitCode: null,
      termination: null,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: Date.now() - started,
      spawnError: spawned.error,
    };
  }

  const h = spawned.handle;
  let termination: RunResult['termination'] = null;

  const exitPromise = new Promise<number | null>((resolve) => {
    if (h.exited() !== null) {
      resolve(h.exited());
      return;
    }
    h.child.on('exit', (code) => resolve(code));
    h.child.on('error', () => resolve(null));
  });

  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });

  const onAbort = (): void => {
    termination = 'aborted';
  };
  opts.signal?.addEventListener('abort', onAbort);

  const abortPromise = new Promise<'aborted'>((resolve) => {
    if (opts.signal?.aborted) {
      resolve('aborted');
      return;
    }
    opts.signal?.addEventListener('abort', () => resolve('aborted'));
  });

  const winner = await Promise.race([
    exitPromise.then((code) => ({ kind: 'exit' as const, code })),
    timeoutPromise.then(() => ({ kind: 'timeout' as const })),
    abortPromise.then(() => ({ kind: 'aborted' as const })),
  ]);

  if (winner.kind !== 'exit') {
    if (termination === null) termination = winner.kind;
    await h.stop();
  } else if (timer) {
    clearTimeout(timer);
  }
  opts.signal?.removeEventListener('abort', onAbort);

  const output = await h.readOutput(maxBytes);
  // 等进程彻底结束后再关句柄（stop 里已经关过；这里兜底）
  await h.stop();

  const exitCode = winner.kind === 'exit' ? winner.code : null;

  return {
    commandLine,
    cwd: opts.cwd,
    exitCode,
    termination,
    stdout: output.stdout,
    stderr: output.stderr,
    stdoutTruncated: output.truncated,
    stderrTruncated: output.truncated,
    durationMs: Date.now() - started,
  };
}

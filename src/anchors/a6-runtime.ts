/**
 * 检查「服务真的起来并响应了吗」。
 *
 * 这是所有检查里**最容易被谎报**的一项：代码能过类型检查、测试也能过，
 * 但入口文件根本没有监听端口 —— 进程加载完模块就退出，退出码还是 0。
 *
 * ## 三个 fail-closed 的设计决定
 *
 * 1. **不猜端口、不猜健康检查路径。** 项目没声明地址就报 skipped。
 *    猜一个默认端口（比如 3000）会时而探到别人的服务，时而毫无理由地失败 ——
 *    那比诚实地说"没得查"糟得多。
 *
 * 2. **启动前先探一次。** 如果那个地址在启动前就已经在响应，本次检查**不能算通过** ——
 *    因为我们无法区分响应来自本项目的服务，还是来自早就跑着的别的进程。
 *
 * 3. **无论成败都要杀干净。** 检查完留下一个占着端口的孤儿进程，
 *    下一次检查就会莫名失败，而人会以为是代码坏了。
 */

import { spawnManaged, isCommandNotFound, runToCompletion } from '../core/exec.ts';
import { pickStartScript, readProject, scriptCommand } from '../core/project.ts';
import { makeResult, statusFromFindings, type CheckResult, type Finding } from '../core/result.ts';

export type RuntimeOptions = {
  root: string;
  script?: string;
  /** 探针地址。省略时读 package.json 里的 agentforge.healthUrl / mcp.healthUrl。 */
  healthUrl?: string;
  /** 等待服务就绪的上限。默认 25 秒。 */
  readyTimeoutMs?: number;
  /** 每次探针的超时。默认 2 秒。 */
  probeTimeoutMs?: number;
  /** 允许复用「启动前就已在响应」的服务（默认不允许，见文件头第 2 条）。 */
  assumeAlreadyRunning?: boolean;
};

type Probe = { ok: boolean; status?: number; body?: string; error?: string };

async function probeOnce(url: string, timeoutMs: number): Promise<Probe> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    let body = '';
    try {
      body = (await res.text()).slice(0, 300);
    } catch {
      /* body 读不到不影响结论 */
    }
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function verifyRuntime(opts: RuntimeOptions): Promise<CheckResult> {
  const project = await readProject(opts.root);
  const picked = pickStartScript(project, opts.script);
  const healthUrl = opts.healthUrl ?? project.healthUrl;
  const readyTimeoutMs = opts.readyTimeoutMs ?? 25_000;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 2_000;

  if (picked === null) {
    return makeResult({
      check: 'runtime',
      status: 'skipped',
      reason: '这个项目没有声明启动入口，无法检查运行时',
      skippedBecause:
        'package.json 里没有 start / dev / serve 任一脚本。' +
        ' 补法：加一个 "start" 脚本，或用参数直接指定脚本名。',
      exitCode: null,
      durationMs: 0,
      doesNotProve: ['没有任何检查被执行'],
    });
  }

  if (healthUrl === undefined || healthUrl === '') {
    return makeResult({
      check: 'runtime',
      status: 'skipped',
      reason: '没有可探测的地址，无法检查服务是否真的响应',
      skippedBecause:
        '项目没有声明健康检查地址。在 package.json 里加 "agentforge": { "healthUrl": "http://127.0.0.1:<port>/health" }，' +
        '或用参数传入 healthUrl。' +
        ' **刻意不猜端口**：猜错会探到别的进程，给出一个假的通过。',
      exitCode: null,
      durationMs: 0,
      doesNotProve: ['没有任何检查被执行'],
    });
  }

  const started = Date.now();
  const findings: Finding[] = [];
  const { cmd, args } = scriptCommand(project, picked.script);
  const commandLine = `${cmd} ${args.join(' ')}`;

  // ── 启动前先探一次：地址已在响应就不能算本次通过 ──────────────
  const before = await probeOnce(healthUrl, probeTimeoutMs);
  if (before.ok && opts.assumeAlreadyRunning !== true) {
    return makeResult({
      check: 'runtime',
      status: 'skipped',
      reason: '目标地址在启动前就已在响应，无法确认响应来自本项目的服务',
      skippedBecause:
        `${healthUrl} 在启动前就返回 ${String(before.status)}。` +
        ' 这可能是你早就跑着的服务，也可能是别的进程占了这个端口 —— ' +
        '此时探测成功并不能证明"这个项目起得来"。' +
        ' 如果你确定要针对已运行的服务做探测，请显式传 assumeAlreadyRunning=true。',
      exitCode: null,
      durationMs: Date.now() - started,
      doesNotProve: ['没有任何检查被执行（探测到的可能是别的进程）'],
      evidence: { healthUrl, preExistingStatus: before.status },
    });
  }

  const spawned = await spawnManaged(cmd, args, { cwd: opts.root });
  if (!spawned.ok) {
    findings.push({
      code: 'tool-not-found',
      severity: 'fail',
      message: `启动命令无法执行：${spawned.error}`,
      data: { commandLine },
    });
    return makeResult({
      check: 'runtime',
      status: statusFromFindings(findings),
      reason: '启动命令无法执行',
      exitCode: null,
      durationMs: Date.now() - started,
      findings,
      doesNotProve: ['没有任何检查被执行'],
      evidence: { healthUrl },
    });
  }

  const handle = spawned.handle;
  let ready = false;
  let attempts = 0;
  let lastProbe: Probe = { ok: false, error: '未开始探测' };
  let earlyExit: number | null = null;

  try {
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(300);
      attempts++;
      earlyExit = handle.exited();
      lastProbe = await probeOnce(healthUrl, probeTimeoutMs);
      if (lastProbe.ok) {
        ready = true;
        break;
      }
      if (earlyExit !== null) break; // 进程已经退出了，再等也没意义
    }

    const output = await handle.readOutput(64 * 1024);
    const exitedCode = handle.exited();

    if (ready) {
      findings.push({
        code: 'ready',
        severity: 'warn',
        message: `服务在 ${Date.now() - started}ms 后就绪，${healthUrl} 返回 ${String(lastProbe.status)}`,
        data: { healthUrl, attempts, status: lastProbe.status, bodySample: lastProbe.body },
      });
      // 把这条 warn 去掉：就绪是好事，不该出现在 findings 里制造噪音
      findings.pop();
    } else if (exitedCode !== null) {
      // 进程在就绪前退出 —— 区分退出码 0 和 非 0，因为含义完全不同
      if (exitedCode === 0) {
        findings.push({
          code: 'exited-zero-before-ready',
          severity: 'fail',
          message:
            '进程在就绪前**以退出码 0 正常退出**。' +
            ' 这是「入口只导出了 startServer / createServer，却没有在顶层调用它」的典型形态：' +
            '模块加载完就结束，服务从未开始监听。写法本身合理（工厂函数便于测试），但入口必须自启。',
          data: { healthUrl, exitCode: exitedCode, stderrTail: output.stderr.slice(-1200) },
        });
      } else {
        findings.push({
          code: 'exited-before-ready',
          severity: 'fail',
          message: `进程在就绪前以退出码 ${String(exitedCode)} 退出，探针未成功`,
          data: { healthUrl, exitCode: exitedCode, stderrTail: output.stderr.slice(-2000) },
        });
      }
    } else if (isCommandNotFound({ commandLine: '', cwd: opts.root, exitCode: null, termination: null, stdout: '', stderr: output.stderr, stdoutTruncated: false, stderrTruncated: false, durationMs: 0 })) {
      findings.push({
        code: 'tool-not-found',
        severity: 'fail',
        message: '启动命令里的可执行文件找不到（依赖可能没安装）',
        data: { commandLine, stderrTail: output.stderr.slice(-1200) },
      });
    } else {
      findings.push({
        code: 'ready-timeout',
        severity: 'fail',
        message:
          `等了 ${readyTimeoutMs}ms 服务仍未就绪（探测 ${attempts} 次，最后一次：${lastProbe.error ?? String(lastProbe.status)}）。` +
          ' 进程还在运行但没监听目标地址 —— 可能端口对不上，或初始化阻塞了。',
        data: { healthUrl, attempts, lastProbe, stderrTail: output.stderr.slice(-1500) },
      });
    }
  } finally {
    // 无论如何都要杀干净，否则会留下占端口的孤儿进程
    await handle.stop();
  }

  const status = statusFromFindings(findings);
  const durationMs = Date.now() - started;

  return makeResult({
    check: 'runtime',
    status,
    reason:
      status === 'pass'
        ? `服务真的起来并响应了（${healthUrl} → ${String(lastProbe.status)}，${attempts} 次探测，${durationMs}ms）`
        : `运行时检查检出 ${findings.filter((f) => f.severity === 'fail').length} 个问题`,
    command: { cmd, args, cwd: opts.root },
    exitCode: handle.exited(),
    durationMs,
    findings,
    doesNotProve: [
      '端点响应 2xx 只证明「这个地址有东西在答」，不证明响应体符合约定',
      '健康检查通过不代表业务端点可用',
      '不代表业务流程正确',
    ],
    evidence: {
      healthUrl,
      attempts,
      lastProbe: lastProbe.ok ? { status: lastProbe.status, bodySample: lastProbe.body } : lastProbe,
      readyTimeoutMs,
      processKilled: true,
    },
  });
}

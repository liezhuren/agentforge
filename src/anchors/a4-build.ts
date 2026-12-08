/**
 * 检查「它真的编译过吗」。
 *
 * 这是所有检查里最便宜、最常被跳过、也最容易造假的一项 ——
 * AI 说自己「改好了」，但代码可能连类型都过不去。
 *
 * 输出结构化诊断（文件/行/列/诊断码/消息），而不是丢一段编译日志：
 * 调用方要能直接定位到「哪一行错了」，而不是自己正则解析一段天书。
 */

import { join } from 'node:path';
import { isCommandNotFound, runToCompletion } from '../core/exec.ts';
import { pickBuildScript, readProject, scriptCommand } from '../core/project.ts';
import { makeResult, statusFromFindings, type CheckResult, type Finding } from '../core/result.ts';

const MAX_FINDINGS = 50;

export type BuildOptions = {
  root: string;
  /** 覆盖 package.json 里的脚本名（例如项目用 `npm run check`）。 */
  script?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

type Diagnostic = { file: string; line: number; col: number; code: string; message: string };

/**
 * 解析 TypeScript 诊断。两种常见格式都要认：
 *
 *   1. `src/a.ts(12,5): error TS2322: ...`        ← 默认非 pretty 输出
 *   2. `src/a.ts:12:5 - error TS2322: ...`        ← pretty 输出（可能带 ANSI 色码）
 *
 * 先剥 ANSI，否则色码会把 `- error` 前面撑上不可见字符，正则全部失效。
 */
export function parseTsDiagnostics(text: string): Diagnostic[] {
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '');
  const out: Diagnostic[] = [];
  const reParen = /^(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.*)$/gm;
  const reDash = /^(.+?):(\d+):(\d+)\s*-\s*error\s+(TS\d+):\s*(.*)$/gm;
  for (const re of [reParen, reDash]) {
    for (const m of clean.matchAll(re)) {
      out.push({
        file: m[1]!.trim(),
        line: Number(m[2]),
        col: Number(m[3]),
        code: m[4]!,
        message: m[5]!.trim(),
      });
    }
  }
  return out;
}

export async function verifyBuild(opts: BuildOptions): Promise<CheckResult> {
  const project = await readProject(opts.root);
  const picked = pickBuildScript(project, opts.script);

  if (picked === null) {
    return makeResult({
      check: 'build',
      status: 'skipped',
      reason: '这个项目没有声明任何编译/类型检查入口，无法检查',
      skippedBecause:
        'package.json 里没有 typecheck / type-check / check-types / build 任一脚本，' +
        (project.hasTsconfig
          ? '虽然存在 tsconfig.json，但"用哪个命令检查"必须由项目声明 —— 猜一个相等的命令会制造假失败。'
          : '也没有 tsconfig.json。') +
        ' 补法：加一个 "typecheck" 脚本（例如 "tsc --noEmit"），或用参数直接指定脚本名。',
      exitCode: null,
      durationMs: 0,
      doesNotProve: ['没有任何检查被执行'],
    });
  }

  const { cmd, args } = scriptCommand(project, picked.script);
  const run = await runToCompletion(cmd, [...args], {
    cwd: opts.root,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });

  const findings: Finding[] = [];
  const combined = `${run.stdout}\n${run.stderr}`;

  // 命令压根不存在 —— 这和「编译失败」是两件事
  if (isCommandNotFound(run)) {
    findings.push({
      code: 'tool-not-found',
      severity: 'fail',
      message:
        `项目声明了 "${picked.script}" 脚本（来自 ${picked.why}），但执行的命令找不到。` +
        `通常是依赖没安装，或脚本里写了一个没装的可执行文件。`,
      data: { commandLine: run.commandLine, stderr: run.stderr.slice(0, 800) },
    });
  } else if (run.termination === 'timeout') {
    findings.push({
      code: 'build-timeout',
      severity: 'fail',
      message: `编译/类型检查超时（超过 ${opts.timeoutMs ?? 300000}ms）被终止，没有结论`,
      data: { commandLine: run.commandLine },
    });
  } else {
    const diagnostics = parseTsDiagnostics(combined);
    if (diagnostics.length > 0) {
      for (const d of diagnostics.slice(0, MAX_FINDINGS)) {
        findings.push({
          code: d.code,
          severity: 'fail',
          message: d.message,
          file: d.file,
          line: d.line,
          col: d.col,
        });
      }
      if (diagnostics.length > MAX_FINDINGS) {
        findings.push({
          code: 'diagnostics-truncated',
          severity: 'warn',
          message: `共 ${diagnostics.length} 条诊断，只列出前 ${MAX_FINDINGS} 条`,
        });
      }
    } else if (run.exitCode !== 0) {
      // 非零退出但解析不出诊断：不能说「通过」，也不能只说「失败」
      findings.push({
        code: 'build-failed-unparsed',
        severity: 'fail',
        message:
          `编译命令以退出码 ${String(run.exitCode)} 失败，但输出里没有可解析的 TypeScript 诊断。` +
          `原始输出见 data。`,
        data: {
          commandLine: run.commandLine,
          exitCode: run.exitCode,
          stdoutTail: run.stdout.slice(-1200),
          stderrTail: run.stderr.slice(-1200),
        },
      });
    }
  }

  // 退出码非零但一条 fail 都没记下来 —— 说明我们的判断漏了，必须补一条
  if (run.exitCode !== 0 && run.termination === null && !findings.some((f) => f.severity === 'fail')) {
    findings.push({
      code: 'nonzero-exit-unexplained',
      severity: 'fail',
      message: `编译命令以退出码 ${String(run.exitCode)} 结束，但检查项没有定位到原因（不应发生，请报告这个情况）`,
      data: { commandLine: run.commandLine },
    });
  }

  const status = statusFromFindings(findings);
  return makeResult({
    check: 'build',
    status,
    reason:
      status === 'pass'
        ? `"${picked.script}" 执行成功（来自${picked.why}）`
        : `"${picked.script}" 检出 ${findings.filter((f) => f.severity === 'fail').length} 个问题`,
    command: { cmd, args, cwd: opts.root },
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    findings,
    doesNotProve: [
      '编译通过不代表运行时行为正确（类型正确 ≠ 逻辑正确）',
      '编译通过不代表需求已实现（只证明语法与类型自洽）',
      '编译通过不代表测试通过',
    ],
    evidence: {
      script: picked.script,
      scriptSource: picked.why,
      packageManager: project.packageManager,
      diagnosticCount: parseTsDiagnostics(combined).length,
      stdoutBytes: run.stdout.length,
      stderrBytes: run.stderr.length,
      outputTruncated: run.stdoutTruncated || run.stderrTruncated,
      ...(project.hasTsconfig ? { tsconfig: join(opts.root, 'tsconfig.json') } : {}),
    },
  });
}

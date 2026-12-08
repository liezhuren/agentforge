/**
 * 检查「测试真的跑过吗」，以及**跑了几个**。
 *
 * ## 为什么必须解析计数，而不是只看退出码
 *
 * 「测试通过」这句话在退出码为 0 时有三种完全不同的含义：
 *   1. 真的跑了 20 个用例，全过
 *   2. **一个用例都没跑到**（文件没匹配上、测试被跳过、运行器什么都没干）
 *   3. 运行器根本没输出（配置错、被 `--passWithNoTests` 之类的开关放行）
 *
 * 第 2 种是「假绿灯」最典型的来源：`npm test` 退出 0，于是所有人认为测过了。
 * 所以这里要主动解析各框架的汇总行，**把「0 个用例」单独判成失败**。
 */

import { isCommandNotFound, runToCompletion } from '../core/exec.ts';
import { pickTestScript, readProject, scriptCommand } from '../core/project.ts';
import { makeResult, statusFromFindings, type CheckResult, type Finding } from '../core/result.ts';

export type TestsOptions = {
  root: string;
  script?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type TestCounts = {
  passed?: number;
  failed?: number;
  skipped?: number;
  total?: number;
  /** 哪个解析器认出来的，便于判断可信度。 */
  framework: string;
};

const num = (s: string | undefined): number | undefined => {
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * 解析常见测试框架的汇总行。
 *
 * 认不出来的情况**不算错**（返回 null），但要如实告诉调用方「计数未解析」——
 * 不能默认成 0，也不能默认成通过。
 */
export function parseTestCounts(text: string): TestCounts | null {
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '');

  // node:test（TAP 风格）：`# pass 5` / `# fail 1`
  //
  // ⚠️ 可能有多段汇总（例如 `npm test` 串了两个脚本，各自打一段）。
  // 第一版只取第一段，于是「12 通过 + 20 通过」被报成「12 通过」—— 少报。
  // 计数是这个工具最核心的产出，宁可求和也不要静默取第一段。
  {
    const passAll = [...clean.matchAll(/^[#ℹ]\s*pass\s+(\d+)/gm)].map((m) => Number(m[1]));
    const failAll = [...clean.matchAll(/^[#ℹ]\s*fail\s+(\d+)/gm)].map((m) => Number(m[1]));
    if (passAll.length > 0 || failAll.length > 0) {
      const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
      const p = passAll.length > 0 ? sum(passAll) : undefined;
      const f = failAll.length > 0 ? sum(failAll) : undefined;
      const skipAll = [...clean.matchAll(/^[#ℹ]\s*(?:skipped|todo)\s+(\d+)/gm)].map((m) => Number(m[1]));
      const s = skipAll.length > 0 ? sum(skipAll) : 0;
      return {
        passed: p,
        failed: f,
        ...(s > 0 ? { skipped: s } : {}),
        ...(p !== undefined && f !== undefined ? { total: p + f + s } : {}),
        framework: passAll.length > 1 ? 'node:test(多段汇总)' : 'node:test',
      };
    }
  }

  // vitest：`Tests  1 failed | 2 passed (3)`
  {
    const m = /Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed(?:\s*\|\s*(\d+)\s+skipped)?\s*\((\d+)\)/.exec(clean);
    if (m) {
      return {
        ...(m[1] ? { failed: num(m[1]) } : {}),
        passed: num(m[2]),
        ...(m[3] ? { skipped: num(m[3]) } : {}),
        total: num(m[4]),
        framework: 'vitest',
      };
    }
  }

  // jest：`Tests:       1 failed, 2 passed, 3 total`
  {
    const m = /Tests:\s*([0-9]+ failed,\s*)?([0-9]+ passed,\s*)?([0-9]+ total)/.exec(clean);
    if (m) {
      return {
        ...(m[1] ? { failed: num(m[1]) } : {}),
        ...(m[2] ? { passed: num(m[2]) } : {}),
        total: num(m[3]),
        framework: 'jest',
      };
    }
  }

  // mocha：`2 passing` / `1 failing`
  {
    const p = /(\d+)\s+passing/.exec(clean);
    const f = /(\d+)\s+failing/.exec(clean);
    if (p || f) {
      return {
        ...(p ? { passed: num(p[1]) } : {}),
        ...(f ? { failed: num(f[1]) } : {}),
        framework: 'mocha',
      };
    }
  }

  // pytest：`5 passed, 1 failed in 0.12s`
  {
    const m = /(\d+) passed(?:,\s*(\d+) failed)?/.exec(clean);
    if (m && /in\s+\d+(?:\.\d+)?s/.test(clean)) {
      return {
        passed: num(m[1]),
        ...(m[2] ? { failed: num(m[2]) } : {}),
        framework: 'pytest',
      };
    }
  }

  // cargo test：`test result: ok. 3 passed; 0 failed`
  {
    const m = /test result:\s*\w+\.\s*(\d+) passed;\s*(\d+) failed/.exec(clean);
    if (m) {
      return { passed: num(m[1]), failed: num(m[2]), framework: 'cargo test' };
    }
  }

  return null;
}

/**
 * 剥掉包管理器自己打的噪音。
 *
 * `npm run test` 会先打两行：
 *   > pkg@1.0.0 test
 *   > node noop.mjs
 * 这两行**不是测试输出**。如果把它们算进去，「命令什么都没干」就永远检测不出来 ——
 * 因为输出永远"非空"。第一版就是这么漏掉的：一个 `process.exit(0)` 的空脚本被判成了 pass。
 */
export function stripRunnerNoise(text: string): string {
  return text
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .filter((line) => {
      const l = line.trim();
      if (l === '') return false;
      if (/^>\s/.test(l)) return false; // npm / pnpm 脚本横幅
      if (/^>?\s*[A-Za-z]:\\/.test(l) && /^>/.test(l)) return false;
      if (/^Lifecycle script\b/i.test(l)) return false; // pnpm 横幅
      if (/^npm (notice|http|timing)\b/i.test(l)) return false; // npm 自身日志
      return true;
    })
    .join('\n');
}

export async function verifyTests(opts: TestsOptions): Promise<CheckResult> {
  const project = await readProject(opts.root);
  const picked = pickTestScript(project, opts.script);

  if (picked === null) {
    return makeResult({
      check: 'tests',
      status: 'skipped',
      reason: '这个项目没有声明测试入口，无法检查',
      skippedBecause:
        'package.json 里没有 test / tests / test:unit 任一脚本。' +
        ' 补法：加一个 "test" 脚本，或用参数直接指定脚本名。' +
        ' 注意：没有测试入口本身不代表项目有问题，但它意味着"测试通过"这句话无法被验证。',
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
  const counts = parseTestCounts(combined);

  if (isCommandNotFound(run)) {
    findings.push({
      code: 'tool-not-found',
      severity: 'fail',
      message: `项目声明了 "${picked.script}" 脚本，但执行的命令找不到（依赖可能没安装）`,
      data: { commandLine: run.commandLine, stderr: run.stderr.slice(0, 800) },
    });
  } else if (run.termination === 'timeout') {
    findings.push({
      code: 'tests-timeout',
      severity: 'fail',
      message: `测试超时（超过 ${opts.timeoutMs ?? 300000}ms）被终止，没有结论`,
      data: { commandLine: run.commandLine },
    });
  } else if (counts?.failed !== undefined && counts.failed > 0) {
    findings.push({
      code: 'tests-failed',
      severity: 'fail',
      message: `测试失败 ${counts.failed} 个${counts.passed !== undefined ? `（通过 ${counts.passed} 个）` : ''} · 框架 ${counts.framework}`,
      data: { ...counts, commandLine: run.commandLine, stdoutTail: run.stdout.slice(-1500) },
    });
  } else if (counts !== null && (counts.total ?? counts.passed ?? 0) === 0) {
    // 🔴 关键的假绿灯来源
    findings.push({
      code: 'tests-zero',
      severity: 'fail',
      message:
        `测试命令成功退出，但**一个用例都没跑到**（框架 ${counts.framework}）。` +
        ' 这通常意味着测试文件没被匹配、测试被全部跳过、或运行器什么都没做 —— ' +
        '退出码为 0 不等于"测过了"。',
      data: { ...counts, commandLine: run.commandLine },
    });
  } else if (counts === null && stripRunnerNoise(combined).trim() === '') {
    // 第二种假绿灯：命令退出 0、**零输出**、解析不出任何计数。
    // 这与「自定义运行器安静地跑完了」在观测上无法区分 —— 但差别很大：
    // 前者是"什么都没做"，后者是"做了但没报告"。
    // 这里选择 fail 而不是 pass：一个装作在测的测试命令，比一个明说没测的项目更危险。
    findings.push({
      code: 'tests-zero',
      severity: 'fail',
      message:
        '测试命令成功退出，但**没有任何输出**，因此无法确认跑了哪怕一个用例。' +
        ' 一个声称有测试、却什么都不打印的成功命令，与"根本没测"在观测上无法区分。' +
        ' 如果你的运行器确实是静默的，请改用会输出计数的运行器，或用 script 参数指定一个会输出的脚本。',
      data: { commandLine: run.commandLine, exitCode: run.exitCode },
    });
  } else if (run.exitCode !== 0) {
    findings.push({
      code: 'tests-failed-unparsed',
      severity: 'fail',
      message:
        `测试命令以退出码 ${String(run.exitCode)} 失败，但解析不出用例计数。原始输出见 data。`,
      data: {
        commandLine: run.commandLine,
        stdoutTail: run.stdout.slice(-1500),
        stderrTail: run.stderr.slice(-1500),
      },
    });
  } else if (counts === null) {
    // 退出 0 但没解析出计数：按项目自己的契约算通过，但必须标注这个不确定性
    findings.push({
      code: 'counts-unparsed',
      severity: 'warn',
      message:
        '测试命令成功退出，但没能解析出用例计数（可能是一次自定义运行器，或框架不在支持列表里）。' +
        ' 因此无法确认到底跑了几个用例 —— 也就无法排除"零用例通过"。',
      data: { commandLine: run.commandLine },
    });
  }

  const status = statusFromFindings(findings);
  const counted =
    counts === null
      ? '未解析出计数'
      : `通过 ${counts.passed ?? '?'} / 失败 ${counts.failed ?? '?'}${counts.total !== undefined ? ` / 共 ${counts.total}` : ''}`;

  return makeResult({
    check: 'tests',
    status,
    reason:
      status === 'pass'
        ? `"${picked.script}" 执行成功 · ${counted}`
        : `"${picked.script}" 检出问题 · ${counted}`,
    command: { cmd, args, cwd: opts.root },
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    findings,
    doesNotProve: [
      '测试通过不代表测试覆盖了需求（断言写错、用例缺失都会通过）',
      '测试通过不代表真实环境可用（mock 通过 ≠ 集成可用）',
      ...(counts === null ? ['本次未能解析出用例计数，无法排除「零用例通过」'] : []),
    ],
    evidence: {
      script: picked.script,
      scriptSource: picked.why,
      framework: counts?.framework ?? null,
      counts: counts ?? null,
      stdoutBytes: run.stdout.length,
      stderrBytes: run.stderr.length,
      outputTruncated: run.stdoutTruncated || run.stderrTruncated,
    },
  });
}

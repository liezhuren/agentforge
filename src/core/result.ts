/**
 * 检查结果的统一契约。
 *
 * ## 三个状态，**不是两个**
 *
 * `pass` / `fail` / **`skipped`**。
 *
 * 第三态是整套东西的核心。一个检查「跑不起来」（没装依赖、项目没声明测试命令、
 * 端口被占）绝不能算通过 —— 那是把所有「不知道」静默变成「没问题」的最短路径。
 * 所以 `skipped` 是独立的、显式的状态，而且一定要带 `skippedBecause` 说明缺什么。
 *
 * ## `doesNotProve` 为什么是必填
 *
 * 「编译通过了」很容易被读成「需求做完了」；「测试通过了」很容易被读成「可以交付了」。
 * 这两件事之间没有蕴含关系 —— 编译只证明语法与类型自洽，测试只证明那些断言成立。
 *
 * 所以每个结果都必须自己声明**它不能证明什么**。调用方是 AI 的时候尤其重要：
 * 给它一个 `pass`，它会把「某个检查过了」当成「事情成了」。
 */

export type CheckStatus = 'pass' | 'fail' | 'skipped';

export type Finding = {
  /** 稳定的机器可读标识，例如 `TS2835` / `tests-failed` / `not-ready-before-exit`。 */
  code: string;
  severity: 'fail' | 'warn';
  message: string;
  file?: string;
  line?: number;
  col?: number;
  /** 结构化证据：命令、退出码、原始诊断码……便于调用方二次判断。 */
  data?: Record<string, unknown>;
};

export type CommandEvidence = {
  cmd: string;
  args: string[];
  cwd: string;
};

export type CheckResult = {
  /** 检查标识，例如 `build` / `tests` / `runtime`。 */
  check: string;
  status: CheckStatus;
  /** 一句话说明「为什么是这个结论」，人和 agent 都要能读。 */
  reason: string;
  /**
   * `status === 'pass'` 的显式布尔。
   *
   * 重复表达是刻意的：调用方常常只读一个字段，而 `status` 是字符串、
   * 容易在 `if (result.status)` 里被当成真值（`'skipped'` 也是真值）。
   * 给一个明确的 `ok`，让「跳过」不可能被误读成「通过」。
   */
  ok: boolean;
  /** `status === 'skipped'` 时**必须**说明缺什么、怎么补。 */
  skippedBecause?: string;
  /** 实际执行的命令（可核查：调用方可以自己再跑一遍）。 */
  command?: CommandEvidence;
  exitCode: number | null;
  durationMs: number;
  findings: Finding[];
  /** 这次检查**不能**证明什么。必填，见文件头。 */
  doesNotProve: string[];
  /** 附加的可核查事实（文件数、端口、诊断计数……）。 */
  evidence?: Record<string, unknown>;
};

export type CheckResultInit = Omit<CheckResult, 'ok' | 'findings' | 'doesNotProve'> &
  Partial<Pick<CheckResult, 'findings' | 'doesNotProve' | 'evidence'>>;

/** 构造结果：自动补 `ok`，并在 skipped 时强制要求原因。 */
export function makeResult(init: CheckResultInit): CheckResult {
  if (init.status === 'skipped' && !init.skippedBecause) {
    // 在源头堵住：一个说不出「为什么没跑」的跳过，等于一个没有信息量的通过。
    throw new Error(
      `检查 ${init.check} 报了 skipped 却没说原因 —— 跳过必须说明缺什么（skippedBecause）`,
    );
  }
  return {
    ...init,
    ok: init.status === 'pass',
    findings: init.findings ?? [],
    doesNotProve: init.doesNotProve ?? [],
  };
}

/** 由 findings 推出状态：有 fail 级发现就是 fail，否则 pass。 */
export function statusFromFindings(findings: readonly Finding[] | undefined): CheckStatus {
  return (findings ?? []).some((f) => f.severity === 'fail') ? 'fail' : 'pass';
}

/** 结果 → 一行摘要（给日志用，不进 MCP 响应）。 */
export function summarize(r: CheckResult): string {
  const tail =
    r.status === 'skipped'
      ? `skipped（${r.skippedBecause ?? '未说明'}）`
      : r.status === 'fail'
        ? `fail（${r.findings.filter((f) => f.severity === 'fail').length} 条失败发现）`
        : 'pass';
  return `[${r.check}] ${tail} · ${r.durationMs}ms`;
}

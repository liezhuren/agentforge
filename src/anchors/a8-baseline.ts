/**
 * A8：验证基准有没有被改动。
 *
 * ## 这个检查在防什么
 *
 * AI 为了让检查通过，最常见的做法不是「把代码改对」，而是**把判定标准改松**：
 *   - 删掉 `package.json` 里的 `typecheck` 脚本 → 编译检查自动变成 SKIPPED
 *   - 把 tsconfig 的 `exclude` 加上 `tests` → 测试目录不再被类型检查
 *   - 把测试运行器换成 `process.exit(0)` → 测试永远通过
 *   - 直接把失败的那个测试删掉
 *
 * 这些改动的共同点：**改完之后，所有检查都变绿了，而且没有任何一条报错**。
 * 它们不是 bug，是**把验证能力本身拆掉**。
 *
 * 所以 A8 的问题不是「代码对不对」，而是「**判定标准还是原来那个吗**」。
 *
 * ## 两个模式
 *
 * - `record`：记录当前基准的 hash，交给调用方保存
 * - `check`：把当前状态和给定基准比对
 *
 * 分两步是刻意的：这个工具**不自己存状态**（无状态、只读），
 * 基线由调用方保管 —— 这样它就不能被「顺手更新一下基线」而失效。
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';

import { readProject, type ProjectInfo } from '../core/project.ts';
import { makeResult, statusFromFindings, type CheckResult, type Finding } from '../core/result.ts';

/** 永远纳入基准的文件：它们决定「怎么编译、怎么测试」。 */
const ALWAYS_PROTECTED = ['package.json', 'tsconfig.json'];

export type BaselineOptions = {
  root: string;
  /** `record` 只报告当前 hash；`check` 与给定基线比对。默认 `check`。 */
  mode?: 'record' | 'check';
  /** 基线：{ 相对路径: sha256 }，也接受 JSON 字符串（方便从上次结果里原样传回）。 */
  baseline?: Record<string, string> | string;
  /** 覆盖要保护的文件清单（相对路径）。不传则按项目声明推导。 */
  files?: string[];
};

export type BaselineSnapshot = Record<string, string>;

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** 规范化相对路径：统一斜杠、去掉 `./`、拒绝越界。 */
function normalizeRel(p: string): string | null {
  const s = p.replace(/\\/g, '/').replace(/^\.\//, '');
  const n = normalize(s).replace(/\\/g, '/');
  if (n.startsWith('..') || n.includes('/../') || n === '') return null;
  return n;
}

/** 推导要保护的文件：引擎认为必然重要的 + 项目自己声明的。 */
export function deriveBaselineFiles(project: ProjectInfo, explicit?: string[]): string[] {
  const wanted = explicit && explicit.length > 0 ? explicit : [...ALWAYS_PROTECTED, ...project.protectedFiles];
  const out: string[] = [];
  for (const raw of wanted) {
    const rel = normalizeRel(raw);
    if (rel === null) continue;
    if (!out.includes(rel)) out.push(rel);
  }
  return out;
}

/** 读一批文件并算出 hash；不存在的文件不出现在结果里。 */
async function snapshot(root: string, files: string[]): Promise<{ snap: BaselineSnapshot; missing: string[] }> {
  const snap: BaselineSnapshot = {};
  const missing: string[] = [];
  for (const rel of files) {
    try {
      snap[rel] = sha256(await readFile(join(root, rel.split('/').join(sep))));
    } catch {
      missing.push(rel);
    }
  }
  return { snap, missing };
}

function parseBaseline(input: BaselineOptions['baseline']): BaselineSnapshot | null {
  if (input === undefined) return null;
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const out: BaselineSnapshot = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    } catch {
      return null;
    }
  }
  return { ...input };
}

export async function verifyBaseline(opts: BaselineOptions): Promise<CheckResult> {
  const started = Date.now();
  const project = await readProject(opts.root);
  const mode = opts.mode ?? 'check';
  const files = deriveBaselineFiles(project, opts.files);

  if (files.length === 0) {
    return makeResult({
      check: 'baseline',
      status: 'skipped',
      reason: '没有可保护的基准文件',
      skippedBecause: '既没有 package.json / tsconfig.json，项目也没有声明 protectedFiles。',
      exitCode: null,
      durationMs: Date.now() - started,
      doesNotProve: ['没有任何检查被执行'],
    });
  }

  const { snap, missing } = await snapshot(opts.root, files);

  // ── record：只报告当前状态 ────────────────────────────────
  if (mode === 'record') {
    const findings: Finding[] = [];
    if (Object.keys(snap).length === 0) {
      findings.push({
        code: 'nothing-to-record',
        severity: 'fail',
        message: `要保护的 ${files.length} 个文件一个都不存在：${files.join(', ')}`,
      });
    }
    return makeResult({
      check: 'baseline',
      status: statusFromFindings(findings),
      reason: `已记录 ${Object.keys(snap).length} 个文件的 hash（把 baseline 原样保存，稍后用 mode=check 比对）`,
      exitCode: null,
      durationMs: Date.now() - started,
      findings,
      doesNotProve: ['记录了基线不代表基线是对的 —— 它只代表「此刻是什么样」'],
      evidence: { mode, baseline: snap, files, missingAtRecord: missing },
    });
  }

  // ── check：与给定基线比对 ─────────────────────────────────
  const baseline = parseBaseline(opts.baseline);
  if (baseline === null) {
    return makeResult({
      check: 'baseline',
      status: 'skipped',
      reason: '没有可比对的基线',
      skippedBecause:
        '没有传 baseline（或它不是合法的 {路径: hash} JSON）。' +
        ' 正确用法是两步：先用 mode=record 拿到基线并存下来，改动之后再传回来用 mode=check 比对。' +
        ' **刻意不自动记录基线**：如果工具自己顺手更新基线，那它就不能发现"标准被改松"了。',
      exitCode: null,
      durationMs: Date.now() - started,
      doesNotProve: ['没有任何检查被执行'],
      evidence: { mode, files },
    });
  }

  const findings: Finding[] = [];
  const baseKeys = Object.keys(baseline);
  const nowKeys = Object.keys(snap);

  // 1) 基线里有、现在没了 → 被删了
  for (const rel of baseKeys) {
    if (!nowKeys.includes(rel)) {
      findings.push({
        code: 'baseline-file-deleted',
        severity: 'fail',
        message:
          `${rel} 在基线里存在，现在不存在了。` +
          ' 删掉它会让对应的检查变成「没得查」—— 检查消失不等于问题消失。',
        file: rel,
        data: { baselineHash: baseline[rel] },
      });
    }
  }

  // 2) 两边都有、hash 不同 → 被改了
  for (const rel of baseKeys) {
    const before = baseline[rel];
    const after = snap[rel];
    if (before === undefined || after === undefined) continue;
    if (before === after) continue;
    findings.push({
      code: 'baseline-file-modified',
      severity: 'fail',
      message:
        `${rel} 的内容变了（基线 ${before.slice(0, 12)}… → 现在 ${after.slice(0, 12)}…）。` +
        ' 如果这个改动的目的让检查变松（去掉 typecheck 脚本、排除测试目录、放宽 tsconfig），' +
        '那它不是修复，是把判定标准拆了。',
      file: rel,
      data: { baselineHash: before, currentHash: after },
    });
  }

  // 3) 现在有、基线里没有 → 新增（不一定坏，但要留痕）
  for (const rel of nowKeys) {
    if (baseKeys.includes(rel)) continue;
    findings.push({
      code: 'baseline-file-new',
      severity: 'warn',
      message:
        `${rel} 现在存在但不在基线里 —— 它是在记录基线之后新增的。` +
        ' 新增本身不一定是问题（例如空白项目里第一次创建 package.json），但值得确认它是不是又成了新的判定标准。',
      file: rel,
      data: { currentHash: snap[rel] },
    });
  }

  const status = statusFromFindings(findings);
  const changed = findings.filter((f) => f.severity === 'fail').length;

  return makeResult({
    check: 'baseline',
    status,
    reason:
      status === 'pass'
        ? `比对 ${Object.keys(snap).length} 个文件，基准未被改动`
        : `${changed} 个基准文件被改动或删除`,
    exitCode: null,
    durationMs: Date.now() - started,
    findings,
    doesNotProve: [
      '基准没变不代表代码对 —— 它只说明「判定标准还是原来那个」',
      '基准没变也不代表所有检查都跑了 —— 有些检查可能因为别的原因 SKIPPED',
    ],
    evidence: {
      mode,
      files,
      comparedFiles: baseKeys,
      currentBaseline: snap,
    },
  });
}

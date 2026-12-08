/**
 * A1：声明在 package.json 里的依赖，真的存在吗？
 *
 * ## 这个检查在防什么
 *
 * AI 编造包名的能力非常稳定，而且编出来的名字往往**很像真的**：
 *
 *   "lodash": "^4.17.21"      ← 真
 *   "loadsh": "^4.17.21"      ← typo-squatting（真实存在的恶意包常用这种名字）
 *   "Left-Pad": "^1.0.0"      ← 非法名字（大写不允许）
 *   "some-internal-sdk": "*"  ← 也许存在，但**没人在这个环境里核实过**
 *
 * 其中最难发现的不是「拼错」，而是「这个包到底存不存在，没人知道」——
 * 装不上时 npm 会报错，但如果依赖被写进 optionalDependencies 或者部署时才装，
 * 这个问题会拖到很久之后才暴露。
 *
 * ## 三条独立的检查，三种强度
 *
 * | 检查 | 是否需要网络 | 结论 |
 * |---|---|---|
 * | 包名是否符合 npm 命名规则 | 否 | **fail**（确定性） |
 * | 是否已在本地 node_modules 里 | 否 | **fail**（声明了却没装 = 装不上或忘了装） |
 * | 是否真的存在于 registry | **是**（默认关闭） | fail / 未核实 |
 * | 与常见包名的编辑距离 ≤2 | 否 | **warn**（可能想写的是另一个） |
 *
 * registry 检查默认**关闭**：这个工具应该在离线环境下也能用，
 * 而且「无网」不应该被报成「依赖不存在」。需要时显式打开。
 */

import { readTextOrNull } from '../core/fs.ts';
import { readProject } from '../core/project.ts';
import { makeResult, statusFromFindings, type CheckResult, type Finding } from '../core/result.ts';

/**
 * npm 包名规则（合法字符 + 不允许大写）。
 * scoped 包形如 `@scope/name`，两段都遵守同一套字符规则。
 */
const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/**
 * 常见包名表 —— 只用于「你可能想写的是它」的提示。
 *
 * 刻意保持很小：这份名单覆盖不到的东西太多，把它说成「typo 检测」是夸大的。
 * 命中只报 warn，且措辞是「可能」。
 */
const COMMON = [
  'lodash',
  'react',
  'react-dom',
  'express',
  'axios',
  'typescript',
  'zod',
  'chalk',
  'commander',
  'dotenv',
  'uuid',
  'jest',
  'vitest',
  'eslint',
  'prettier',
  'mocha',
  'webpack',
  'vite',
  'yargs',
  'inquirer',
  'dayjs',
  'moment',
  'pg',
  'mongodb',
  'redis',
];

/** 编辑距离（Levenshtein），用于 typo-squatting 提示。 */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[n]!;
}

export type DepsOptions = {
  root: string;
  /** 是否向 registry 核实包是否存在。默认 false（离线可用）。 */
  checkRegistry?: boolean;
  /** registry 地址，默认官方源。 */
  registry?: string;
  /** 单次请求超时。默认 8 秒。 */
  requestTimeoutMs?: number;
};

type DepKind = 'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies';

async function installed(root: string, name: string): Promise<boolean> {
  const pj = await readTextOrNull(`${root}/node_modules/${name}/package.json`);
  return pj !== null;
}

async function registryStatus(
  name: string,
  registry: string,
  timeoutMs: number,
): Promise<{ state: 'exists' | 'missing' | 'unreachable'; status?: number }> {
  try {
    const res = await fetch(`${registry.replace(/\/$/, '')}/${name.replace('/', '%2F')}`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return { state: 'exists', status: res.status };
    if (res.status === 404) return { state: 'missing', status: 404 };
    return { state: 'unreachable', status: res.status };
  } catch {
    return { state: 'unreachable' };
  }
}

export async function verifyDeps(opts: DepsOptions): Promise<CheckResult> {
  const started = Date.now();
  const project = await readProject(opts.root);
  const registry = opts.registry ?? 'https://registry.npmjs.org';
  const timeoutMs = opts.requestTimeoutMs ?? 8000;

  if (!project.hasPackageJson) {
    return makeResult({
      check: 'deps',
      status: 'skipped',
      reason: '没有 package.json，没有依赖可查',
      skippedBecause: `${opts.root} 下没有 package.json。这个项目可能不是 Node 项目。`,
      exitCode: null,
      durationMs: Date.now() - started,
      doesNotProve: ['没有任何检查被执行'],
    });
  }

  // 读完整的四个字段（ProjectInfo 只带了 dependencies/devDependencies）
  const raw = await readTextOrNull(`${opts.root}/package.json`);
  let all: Array<{ name: string; kind: DepKind; range: string }> = [];
  if (raw !== null) {
    try {
      const pj = JSON.parse(raw) as Record<string, Record<string, string> | undefined>;
      for (const kind of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as DepKind[]) {
        for (const [name, range] of Object.entries(pj[kind] ?? {})) {
          all.push({ name, kind, range });
        }
      }
    } catch {
      return makeResult({
        check: 'deps',
        status: 'fail',
        reason: 'package.json 不是合法 JSON，无法读取依赖',
        exitCode: null,
        durationMs: Date.now() - started,
        findings: [
          {
            code: 'invalid-package-json',
            severity: 'fail',
            message: 'package.json 解析失败 —— 这本身就会让 npm 装不上任何东西',
            file: 'package.json',
          },
        ],
        doesNotProve: ['没有完成依赖检查'],
      });
    }
  }

  if (all.length === 0) {
    return makeResult({
      check: 'deps',
      status: 'pass',
      reason: '没有声明任何依赖（零依赖项目）',
      exitCode: null,
      durationMs: Date.now() - started,
      findings: [],
      doesNotProve: ['零依赖不代表零风险 —— 它只说明这里没有可核实的包名'],
      evidence: { declared: 0 },
    });
  }

  const findings: Finding[] = [];
  let installedCount = 0;
  let registryChecked = 0;
  let registryUnreachable = 0;

  for (const dep of all) {
    // 1) 名字合法吗
    if (!NPM_NAME.test(dep.name)) {
      findings.push({
        code: 'invalid-package-name',
        severity: 'fail',
        message:
          `依赖名 "${dep.name}" 不符合 npm 命名规则（只允许小写字母、数字、- . _ ~，可带 @scope/）—— ` +
          '这个名字不可能被安装。',
        file: 'package.json',
        data: { kind: dep.kind, range: dep.range },
      });
      continue;
    }

    // 2) 本地装了吗
    const isInstalled = await installed(opts.root, dep.name);
    if (isInstalled) installedCount++;
    else {
      // peerDependencies 本来就不该由自己安装，不算问题
      if (dep.kind !== 'peerDependencies') {
        findings.push({
          code: 'dependency-not-installed',
          severity: 'fail',
          message:
            `依赖 "${dep.name}" 声明在 ${dep.kind} 里，但 node_modules 里没有它。` +
            ' 要么是还没 npm install，要么是这个包根本装不上（名字错了 / 不存在 / 私有源没配）。',
          file: 'package.json',
          data: { kind: dep.kind, range: dep.range, installed: false },
        });
      }
    }

    // 3) typo 提示
    if (!isInstalled) {
      for (const known of COMMON) {
        if (known === dep.name) continue;
        const d = editDistance(dep.name.toLowerCase(), known);
        if (d > 0 && d <= 2) {
          findings.push({
            code: 'suspected-typo',
            severity: 'warn',
            message:
              `依赖名 "${dep.name}" 与常见包 "${known}" 只差 ${d} 个字符，而且本地也没装成功 —— ` +
              '确认一下是不是想写后者（typo-squatting 正是靠这个骗人）。',
            data: { name: dep.name, similarTo: known, distance: d },
          });
          break;
        }
      }
    }

    // 4) registry 核实（可选）
    if (opts.checkRegistry === true) {
      const r = await registryStatus(dep.name, registry, timeoutMs);
      if (r.state === 'exists') registryChecked++;
      else if (r.state === 'missing') {
        registryChecked++;
        findings.push({
          code: 'registry-not-found',
          severity: 'fail',
          message: `依赖 "${dep.name}" 在 registry 上返回 404 —— 这个包不存在（名字编错了？）。`,
          file: 'package.json',
          data: { name: dep.name, registry },
        });
      } else {
        registryUnreachable++;
      }
    }
  }

  const status = statusFromFindings(findings);
  const fails = findings.filter((f) => f.severity === 'fail').length;

  return makeResult({
    check: 'deps',
    status,
    reason:
      status === 'pass'
        ? `检查 ${all.length} 个依赖，全部合法且已安装` +
          (opts.checkRegistry === true ? `（其中 ${registryChecked} 个已向 registry 核实）` : '（未向 registry 核实）')
        : `检查 ${all.length} 个依赖：${fails} 个有问题`,
    exitCode: null,
    durationMs: Date.now() - started,
    findings,
    doesNotProve: [
      '依赖存在不代表版本兼容，也不代表能装上（peer 冲突、源不可用、平台不支持都可能）',
      '依赖存在不代表它没有恶意行为 —— 这个检查只看"名字能不能对上"',
      opts.checkRegistry === true
        ? 'registry 核实只证明"这个名字在源上存在"，不证明它的内容你审过'
        : '**本次未向 registry 核实**：只在本地比对，名字编错但恰好没装时会漏（需要时传 check_registry=true）',
      ...(registryUnreachable > 0 ? [`有 ${registryUnreachable} 个包因网络问题未能核实（不是"不存在"）`] : []),
    ],
    evidence: {
      declared: all.length,
      installed: installedCount,
      registryChecked: opts.checkRegistry === true ? registryChecked : null,
      registryUnreachable,
      fails,
      warns: findings.filter((f) => f.severity === 'warn').length,
      kinds: [...new Set(all.map((d) => d.kind))],
    },
  });
}

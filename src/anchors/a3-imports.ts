/**
 * A3：相对导入真的能在磁盘上解析吗？
 *
 * ## 这个检查在防什么
 *
 * AI 最容易编造的不是函数体，是**路径**。典型形态：
 *
 *   import { createApp } from './app.ts'              ← 文件叫 src/server.ts，根本没有 app.ts
 *   import { Task } from '../shared/contract-types.ts' ← shared/ 目录压根不存在
 *
 * 这类错误很隐蔽，因为**代码读起来完全合理**。而 tsc 会抓它（TS2307），
 * 但如果项目根本没配 typecheck，或者导入写在没被 tsconfig include 的目录里，
 * 它就一路安静地进到运行期 —— 直到那个模块被加载才崩。
 *
 * 所以这个检查是纯静态的、不需要装依赖、不需要编译，秒级完成。
 *
 * ## 「缺扩展名」要不要算错？取决于项目怎么解析
 *
 * - 项目是 ESM（`type: module`）且 tsconfig 用 `NodeNext`/`Node16` 解析：
 *   运行期 Node 不会帮你补扩展名 → `./app` 会直接抛 ERR_MODULE_NOT_FOUND → **fail**
 * - 项目用 bundler 解析（vite/webpack）或 CJS：补扩展名是常规行为 → **warn**
 *
 * 这个区别不能一刀切：把所有缺扩展名都判失败，会在 bundler 项目上制造一片假失败。
 */

import { dirname, join, normalize, sep } from 'node:path';

import { readTextOrNull, stripComments, walkFiles } from '../core/fs.ts';
import { readProject, type ProjectInfo } from '../core/project.ts';
import { makeResult, statusFromFindings, type CheckResult, type Finding } from '../core/result.ts';

const SOURCE_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

/** 尝试补全的扩展名顺序（TS 在前：NodeNext 里 `.js` 导入通常对应磁盘上的 `.ts`）。 */
const TRY_EXT = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

export type ImportsOptions = {
  root: string;
  /** 只检查这些子目录（相对路径）。不传则全项目扫描。 */
  include?: string[];
  maxFiles?: number;
};

export type ImportRef = {
  /** 引用所在文件。 */
  file: string;
  line: number;
  /** 原始说明符，例如 `./app`。 */
  specifier: string;
  /** 解析到哪个文件（解析失败时为 null）。 */
  resolved: string | null;
  /** 是否靠「补扩展名」才解析成功。 */
  neededExtension: boolean;
};

/**
 * 提取所有相对导入的说明符。
 *
 * 只认静态可见的四种写法：
 *   import ... from 'x' / import 'x' / export ... from 'x' / import('x') / require('x')
 * 并且**先剥注释**（注释掉的导入不是依赖）。
 */
export function extractRelativeImports(text: string, file: string): ImportRef[] {
  const clean = stripComments(text);
  const out: ImportRef[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"]([^'"\n]+)['"]/g;

  for (const m of clean.matchAll(re)) {
    const spec = m[1]!;
    if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
    const idx = m.index ?? 0;
    const line = clean.slice(0, idx).split('\n').length;
    out.push({ file, line, specifier: spec, resolved: null, neededExtension: false });
  }
  return out;
}

/** 判断「缺扩展名」在这个项目里会不会真的炸。 */
export function extensionMatters(project: ProjectInfo): boolean {
  const isEsm = project.packageType === 'module';
  const resolution = (project.moduleResolution ?? '').toLowerCase();
  const nodeLike = resolution === 'nodenext' || resolution === 'node16' || resolution === 'node';
  return isEsm && nodeLike;
}

type ResolveResult = { resolved: string | null; neededExtension: boolean; tried: string[] };

/**
 * 解析一个相对说明符。
 *
 * 处理三件事：
 *  1. 直接存在 → 命中
 *  2. 补扩展名 → 命中（记下 neededExtension）
 *  3. 目录 → 找 index.*
 *  4. `.js` 说明符 → 磁盘上可能是 `.ts`（NodeNext 的常见写法）
 */
export async function resolveRelative(root: string, fromFile: string, spec: string): Promise<ResolveResult> {
  const base = normalize(join(root, dirname(fromFile), spec)).replace(/\\/g, '/');
  const rootPosix = root.replace(/\\/g, '/');
  if (!base.startsWith(rootPosix)) return { resolved: null, neededExtension: false, tried: [] };

  const tried: string[] = [];
  const candidates: string[] = [];

  const asRel = (abs: string): string => abs.slice(rootPosix.length + 1);

  // 1) 原样
  candidates.push(base);
  // 2) 补扩展名
  for (const ext of TRY_EXT) candidates.push(base + ext);
  // 3) 目录 index
  for (const ext of TRY_EXT) candidates.push(`${base}/index${ext}`);
  // 4) .js/.mjs/.cjs 说明符 → 对应 .ts 家族
  if (/\.(js|mjs|cjs)$/.test(spec)) {
    const stem = base.replace(/\.(js|mjs|cjs)$/, '');
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) candidates.push(stem + ext);
  }

  const specHasExt = /\.[A-Za-z0-9]+$/.test(spec);

  for (const cand of candidates) {
    tried.push(asRel(cand));
    const text = await readTextOrNull(join(cand.split('/').join(sep)));
    if (text === null) continue;
    const neededExtension = cand !== base && !specHasExt;
    return { resolved: asRel(cand), neededExtension, tried };
  }

  return { resolved: null, neededExtension: false, tried };
}

export async function verifyImports(opts: ImportsOptions): Promise<CheckResult> {
  const started = Date.now();
  const project = await readProject(opts.root);

  let files = (await walkFiles(opts.root, { extensions: SOURCE_EXT, maxFiles: opts.maxFiles ?? 5000 })).filter(
    (f) => !f.endsWith('.d.ts'),
  );
  if (opts.include && opts.include.length > 0) {
    files = files.filter((f) => opts.include!.some((pre) => f.startsWith(pre.replace(/\\/g, '/').replace(/\/$/, ''))));
  }

  if (files.length === 0) {
    return makeResult({
      check: 'imports',
      status: 'skipped',
      reason: '没有找到任何源文件',
      skippedBecause:
        `在 ${opts.root} 下没找到 ${SOURCE_EXT.join(' / ')} 源文件（已排除 node_modules / dist / build 等目录）。` +
        (opts.include ? ` 指定的 include 是：${opts.include.join(', ')}` : ''),
      exitCode: null,
      durationMs: Date.now() - started,
      doesNotProve: ['没有任何检查被执行'],
    });
  }

  const findings: Finding[] = [];
  let totalImports = 0;
  let resolvedCount = 0;
  const extMatters = extensionMatters(project);

  for (const file of files) {
    const text = await readTextOrNull(join(opts.root, file.split('/').join(sep)));
    if (text === null) continue;

    for (const ref of extractRelativeImports(text, file)) {
      totalImports++;
      const r = await resolveRelative(opts.root, file, ref.specifier);
      if (r.resolved !== null) {
        resolvedCount++;
        if (r.neededExtension) {
          findings.push({
            code: 'missing-extension',
            severity: extMatters ? 'fail' : 'warn',
            message:
              `${file}:${ref.line} 的 "${ref.specifier}" 是靠补扩展名才找到 ${r.resolved} 的。` +
              (extMatters
                ? ' 这个项目按 ESM + NodeNext 解析，运行期 Node **不会**补扩展名，' +
                  '所以这行会在运行时报 ERR_MODULE_NOT_FOUND —— 请写成显式扩展名。'
                : ' 当前项目的解析方式通常会补扩展名（bundler / CJS），所以这不一定是错，但显式写出来更稳。'),
            file,
            line: ref.line,
            data: { specifier: ref.specifier, resolved: r.resolved },
          });
        }
        continue;
      }

      findings.push({
        code: 'unresolved-relative-import',
        severity: 'fail',
        message:
          `${file}:${ref.line} 导入的 "${ref.specifier}" 在磁盘上找不到对应文件。` +
          ` 已尝试：${r.tried.slice(0, 6).join(' / ')}${r.tried.length > 6 ? ' …' : ''}`,
        file,
        line: ref.line,
        data: { specifier: ref.specifier, tried: r.tried.slice(0, 12) },
      });
    }
  }

  const status = statusFromFindings(findings);
  const unresolved = findings.filter((f) => f.code === 'unresolved-relative-import').length;
  const missingExt = findings.filter((f) => f.code === 'missing-extension').length;

  return makeResult({
    check: 'imports',
    status,
    reason:
      status === 'pass'
        ? `扫描 ${files.length} 个文件、${totalImports} 条相对导入，全部能解析`
        : `扫描 ${files.length} 个文件 / ${totalImports} 条相对导入：${unresolved} 条找不到文件` +
          (missingExt > 0 ? `，${missingExt} 条缺扩展名` : ''),
    exitCode: null,
    durationMs: Date.now() - started,
    findings,
    doesNotProve: [
      '只检查相对路径能不能找到文件，不检查那个文件里有没有你要的导出',
      '只检查静态可见的导入写法（动态拼接的路径不在覆盖范围内）',
      '导入能解析不代表代码能编译，也不代表运行正确',
    ],
    evidence: {
      filesScanned: files.length,
      relativeImports: totalImports,
      resolved: resolvedCount,
      unresolved,
      missingExtension: missingExt,
      extensionIsFatal: extMatters,
      moduleResolution: project.moduleResolution ?? null,
      packageType: project.packageType ?? null,
    },
  });
}

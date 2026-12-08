/**
 * A2：你 import 的那个符号，真的被导出了吗？
 *
 * ## 这个检查在防什么
 *
 * AI 最擅长编的不是函数体，是 **API 名**：
 *
 *   import { readJson, ensureDir } from 'node:fs'     ← 两个都不存在
 *   import { spawnAsync } from 'node:child_process'   ← 不存在
 *   import { useDebounce } from 'react'               ← 不存在
 *
 * 这些名字**读起来都像真的**，而且往往能过类型检查（如果项目没装类型、或用了 any）。
 * 它们要到运行期第一次调用时才炸。
 *
 * ## 两类目标，两种可信度
 *
 * | 目标 | 做法 | 结论强度 |
 * |---|---|---|
 * | `node:` 内置模块 | 真的 `await import()`，检查导出键是否存在 | **fail**（确定性） |
 * | 本地已装的三方包 | 文本扫描入口文件的 export 声明 | **warn**（可能漏 re-export） |
 *
 * 绝不把文本启发式的结果报成 fail —— 一旦把「我没解析到」当成「不存在」，
 * 这个工具就会在正常项目上制造假失败，然后没人再信它。
 *
 * `import type` 不参与运行时核对：类型在运行期不存在，`import type { Stats } from 'node:fs'`
 * 是完全合法的 TS，却过不了「导出键里有没有 Stats」这个检查。
 */

import { join, sep } from 'node:path';

import { readTextOrNull, stripComments, walkFiles } from '../core/fs.ts';
import { readProject } from '../core/project.ts';
import { makeResult, statusFromFindings, type CheckResult, type Finding } from '../core/result.ts';

const SOURCE_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

export type ExportsOptions = {
  root: string;
  include?: string[];
  maxFiles?: number;
};

export type ImportRef = {
  file: string;
  line: number;
  specifier: string;
  /** 具名导入的符号。 */
  names: string[];
  hasDefault: boolean;
  /** `import type ...` —— 不参与运行时核对。 */
  typeOnly: boolean;
};

/**
 * 提取具名导入。
 *
 * 支持：
 *   import { a, b as c } from 'x'
 *   import Def, { a } from 'x'
 *   import type { T } from 'x'
 *   import Def from 'x'
 * 不支持（刻意跳过）：命名空间导入 `import * as ns`、动态 specifier。
 */
export function extractNamedImports(text: string, file: string): ImportRef[] {
  const clean = stripComments(text);
  const out: ImportRef[] = [];
  const re = /^\s*import\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"\n]+)['"]/gm;

  for (const m of clean.matchAll(re)) {
    const typeOnly = Boolean(m[1]);
    const clause = m[2]!.trim();
    const spec = m[3]!;
    const idx = m.index ?? 0;
    const line = clean.slice(0, idx).split('\n').length;

    // 命名空间导入：不检查（我们不知道它会被怎么用）
    if (/^\*\s+as\s/.test(clause)) continue;

    const names: string[] = [];
    const brace = /\{([\s\S]*?)\}/.exec(clause);
    if (brace) {
      for (const part of brace[1]!.split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (name) names.push(name);
      }
    }
    // 默认导入：clause 里有 `{` 之前的部分
    const beforeBrace = brace ? clause.slice(0, brace.index) : clause;
    const hasDefault = /^[A-Za-z_$][\w$]*\s*,?\s*$/.test(beforeBrace.trim());

    if (names.length === 0 && !hasDefault) continue;
    out.push({ file, line, specifier: spec, names, hasDefault, typeOnly });
  }

  return out;
}

/** 内置模块的真实导出（运行时动态取，准确）。 */
async function builtinExports(spec: string): Promise<Set<string> | null> {
  try {
    const mod = (await import(spec)) as Record<string, unknown>;
    return new Set(Object.keys(mod));
  } catch {
    return null;
  }
}

/**
 * 三方包：文本扫描入口文件的 export 声明。
 *
 * 这是**启发式**，所以调用方只能拿它报 warn。
 * 覆盖：export function/const/let/var/class/interface/type/enum、export { a, b }、export default。
 * 不覆盖：`export * from`（视为未知 → 不报）。
 */
export function textExports(source: string): { names: Set<string>; hasDefault: boolean; hasStarExport: boolean } {
  const clean = stripComments(source);
  const names = new Set<string>();
  let hasDefault = false;
  let hasStarExport = false;

  for (const m of clean.matchAll(/\bexport\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]!);
  }
  for (const m of clean.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const part of m[1]!.split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (name) names.add(name);
    }
  }
  if (/\bexport\s+default\b/.test(clean)) hasDefault = true;
  if (/\bexport\s*\*/.test(clean)) hasStarExport = true;

  return { names, hasDefault, hasStarExport };
}

/** 找到某个包在本地 node_modules 里的入口文件。 */
async function packageEntryFile(root: string, pkg: string): Promise<string | null> {
  const dir = join(root, 'node_modules', ...pkg.split('/'));
  const pj = await readTextOrNull(join(dir, 'package.json'));
  const candidates: string[] = [];
  if (pj) {
    try {
      const meta = JSON.parse(pj) as { types?: string; typings?: string; main?: string; module?: string };
      if (meta.types) candidates.push(meta.types);
      if (meta.typings) candidates.push(meta.typings);
      if (meta.module) candidates.push(meta.module);
      if (meta.main) candidates.push(meta.main);
    } catch {
      /* 忽略坏的 package.json */
    }
  }
  candidates.push('index.d.ts', 'index.js', 'index.mjs');

  for (const c of candidates) {
    const abs = join(dir, c.split('/').join(sep));
    const text = await readTextOrNull(abs);
    if (text !== null) return abs;
  }
  return null;
}

const isBuiltin = (spec: string): boolean => spec.startsWith('node:');

export async function verifyExports(opts: ExportsOptions): Promise<CheckResult> {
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
      check: 'exports',
      status: 'skipped',
      reason: '没有找到任何源文件',
      skippedBecause: `在 ${opts.root} 下没找到源文件（已排除 node_modules / dist / build）。`,
      exitCode: null,
      durationMs: Date.now() - started,
      doesNotProve: ['没有任何检查被执行'],
    });
  }

  const findings: Finding[] = [];
  const builtinCache = new Map<string, Set<string> | null>();
  const pkgCache = new Map<string, { names: Set<string>; hasDefault: boolean; hasStarExport: boolean } | null>();

  let checkedNames = 0;
  let valueImports = 0;
  let typeOnlySkipped = 0;
  let packagesChecked = 0;

  for (const file of files) {
    const text = await readTextOrNull(join(opts.root, file.split('/').join(sep)));
    if (text === null) continue;

    for (const imp of extractNamedImports(text, file)) {
      if (imp.typeOnly) {
        typeOnlySkipped++;
        continue;
      }
      valueImports++;

      if (isBuiltin(imp.specifier)) {
        if (!builtinCache.has(imp.specifier)) builtinCache.set(imp.specifier, await builtinExports(imp.specifier));
        const exportSet = builtinCache.get(imp.specifier) ?? null;
        if (exportSet === null) {
          findings.push({
            code: 'builtin-not-loadable',
            severity: 'fail',
            message: `${file}:${imp.line} 引用的内置模块 ${imp.specifier} 无法加载（名字拼写？）`,
            file,
            line: imp.line,
            data: { specifier: imp.specifier },
          });
          continue;
        }
        for (const name of imp.names) {
          checkedNames++;
          if (!exportSet.has(name)) {
            const near = [...exportSet]
              .filter((n) => n.toLowerCase().startsWith(name.slice(0, 3).toLowerCase()))
              .slice(0, 5);
            findings.push({
              code: 'missing-builtin-export',
              severity: 'fail',
              message:
                `${file}:${imp.line} 从 ${imp.specifier} 导入了 ${name}，但这个内置模块**没有这个导出**。` +
                ` 相近的导出：${near.length > 0 ? near.join(', ') : '(没有明显相近的)'}`,
              file,
              line: imp.line,
              data: { specifier: imp.specifier, name, exportCount: exportSet.size },
            });
          }
        }
        continue;
      }

      // 三方包：只对本地已安装的做文本核对
      if (imp.specifier.startsWith('.') || imp.specifier.startsWith('/')) continue;
      const pkgName = imp.specifier.startsWith('@')
        ? imp.specifier.split('/').slice(0, 2).join('/')
        : imp.specifier.split('/')[0]!;

      if (!pkgCache.has(pkgName)) {
        const entry = await packageEntryFile(opts.root, pkgName);
        if (entry === null) {
          pkgCache.set(pkgName, null);
        } else {
          const src = (await readTextOrNull(entry)) ?? '';
          pkgCache.set(pkgName, textExports(src));
          packagesChecked++;
        }
      }
      const info = pkgCache.get(pkgName) ?? null;
      if (info === null) continue; // 没装 → 交给 A1，这里不说话

      // 有 `export *` 时无法判断，跳过（宁可漏报也不要假失败）
      if (info.hasStarExport) continue;

      for (const name of imp.names) {
        checkedNames++;
        if (info.names.has(name)) continue;
        findings.push({
          code: 'missing-package-export',
          severity: 'warn',
          message:
            `${file}:${imp.line} 从 ${pkgName} 导入了 ${name}，但在它的入口文件里**没找到**这个导出。` +
            ' 这是文本扫描的结果，如果那个包用了 re-export 或特殊的 exports 映射，可能是我看漏了 —— ' +
            '请以类型检查 / 文档为准。',
          file,
          line: imp.line,
          data: { specifier: imp.specifier, package: pkgName, name },
        });
      }
      if (imp.hasDefault && !info.hasDefault) {
        findings.push({
          code: 'missing-package-default',
          severity: 'warn',
          message: `${file}:${imp.line} 默认导入了 ${pkgName}，但入口文件里没找到 export default（可能是 esModuleInterop 的包装，也可能真的没有）`,
          file,
          line: imp.line,
          data: { package: pkgName },
        });
      }
    }
  }

  const status = statusFromFindings(findings);
  const fails = findings.filter((f) => f.severity === 'fail').length;
  const warns = findings.filter((f) => f.severity === 'warn').length;

  return makeResult({
    check: 'exports',
    status,
    reason:
      status === 'pass'
        ? `核对了 ${checkedNames} 个导入符号（${valueImports} 条导入，${packagesChecked} 个三方包），没有发现不存在的导出`
        : `核对了 ${checkedNames} 个导入符号：${fails} 个确定不存在，${warns} 个疑似不存在`,
    exitCode: null,
    durationMs: Date.now() - started,
    findings,
    doesNotProve: [
      '只核对「被导入的符号是否存在」，不核对它的类型、签名或行为',
      '内置模块是精确核对；三方包是文本扫描，可能漏报 re-export',
      '`import type` 不参与核对（类型在运行期不存在）',
      '导出存在不代表用法正确',
    ],
    evidence: {
      filesScanned: files.length,
      valueImports,
      symbolsChecked: checkedNames,
      packagesChecked,
      typeOnlySkipped,
      fails,
      warns,
    },
  });
}

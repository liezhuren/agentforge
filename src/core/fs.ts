/**
 * 文件遍历 + 读文本 + 注释剥离。
 *
 * ## 为什么「剥注释」是个必须做对的事
 *
 * 静态检查（导入解析、符号存在性）都要在源码里找字符串。而源码里最容易出现
 * 「看起来像代码、其实是注释」的地方：
 *
 *   // import { createApp } from './app.ts'      ← 注释掉的导入
 *   /* 计划改成 import { x } from './y.ts' *\/   ← 注释里的计划
 *   const url = 'https://example.com/a';         ← 字符串里的 // 不是注释
 *
 * 直接对全文跑正则会把这些都算进去：
 *   - 注释掉的导入 → 报「导入的文件不存在」→ **假失败**
 *   - 字符串里的 `//` 被当成注释 → 后面真正的代码被吞掉 → **漏报**
 *
 * 所以要真的走一遍状态机：区分「注释」和「字符串」。
 * 这比正则麻烦，但假失败和漏报都会让整个工具失去可信度。
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const DEFAULT_SKIP = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  '.agentforge',
]);

export type WalkOptions = {
  extensions?: string[];
  skipDirs?: Set<string>;
  maxFiles?: number;
};

/** 递归列出文件，返回相对 root 的 POSIX 路径（排序后稳定）。 */
export async function walkFiles(root: string, opts: WalkOptions = {}): Promise<string[]> {
  const skip = opts.skipDirs ?? DEFAULT_SKIP;
  const max = opts.maxFiles ?? 20_000;
  const out: string[] = [];

  async function rec(dir: string): Promise<void> {
    if (out.length >= max) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= max) return;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (skip.has(e.name)) continue;
        await rec(abs);
      } else if (e.isFile()) {
        if (opts.extensions && !opts.extensions.some((x) => e.name.endsWith(x))) continue;
        out.push(relative(root, abs).split(sep).join('/'));
      }
    }
  }

  await rec(root);
  return out.sort();
}

export async function readTextOrNull(abs: string): Promise<string | null> {
  try {
    return await readFile(abs, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 剥掉注释，保留字符串字面量原样。
 *
 * 状态机只区分三个状态：代码 / 字符串 / 注释。
 * 遇到 `//` 或 `/*` 且当前**不在**字符串里，才算注释。
 */
export function stripComments(src: string): string {
  let out = '';
  let i = 0;
  type State = 'code' | 'line' | 'block' | 'single' | 'double' | 'template';
  let state: State = 'code';

  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];

    if (state === 'code') {
      if (c === '/' && next === '/') {
        state = 'line';
        i += 2;
        continue;
      }
      if (c === '/' && next === '*') {
        state = 'block';
        i += 2;
        continue;
      }
      if (c === "'") {
        state = 'single';
        out += c;
        i++;
        continue;
      }
      if (c === '"') {
        state = 'double';
        out += c;
        i++;
        continue;
      }
      if (c === '`') {
        state = 'template';
        out += c;
        i++;
        continue;
      }
      out += c;
      i++;
      continue;
    }

    if (state === 'line') {
      if (c === '\n') {
        state = 'code';
        out += c;
      }
      i++;
      continue;
    }

    if (state === 'block') {
      if (c === '*' && next === '/') {
        state = 'code';
        i += 2;
        continue;
      }
      // 保留换行，避免行号错位
      if (c === '\n') out += c;
      i++;
      continue;
    }

    // 字符串内部：处理转义，保留内容
    if (c === '\\') {
      out += c + (next ?? '');
      i += 2;
      continue;
    }
    if ((state === 'single' && c === "'") || (state === 'double' && c === '"') || (state === 'template' && c === '`')) {
      state = 'code';
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }

  return out;
}

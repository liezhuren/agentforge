/**
 * 项目识别：从目录里读出「这个项目怎么编译 / 怎么测试 / 怎么启动」。
 *
 * ## 刻意只读显式声明，不猜
 *
 * 猜「大概是用 tsconfig.json 编译」会制造两类错误：
 * 猜错了 ⇒ 检查跑了个不相干的命令，结论无意义；
 * 猜对了但项目其实用别的工具 ⇒ 报告里出现一堆项目方不认的失败。
 *
 * 所以优先顺序永远是：**调用方显式指定 > package.json 脚本 > 什么都没有就诚实报 skipped**。
 * 不猜端口、不猜健康检查路径、不猜测试框架。
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export type ProjectInfo = {
  root: string;
  hasPackageJson: boolean;
  /** package.json 的 scripts（没有就是空对象）。 */
  scripts: Record<string, string>;
  packageManager: PackageManager;
  /** 声明了 `agentforge.healthUrl`（或 `mcp.healthUrl`）时的健康检查地址。 */
  healthUrl?: string;
  hasTsconfig: boolean;
  /** 依赖名清单（用于判断某个 CLI 工具到底装没装）。 */
  dependencies: string[];
  devDependencies: string[];
};

const LOCKFILES: ReadonlyArray<[string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['package-lock.json', 'npm'],
];

async function readTextOrNull(p: string): Promise<string | null> {
  try {
    return await readFile(p, 'utf8');
  } catch {
    return null;
  }
}

/** 读一份 JSON，失败返回 null（检查工具不该因为 package.json 有注释就崩）。 */
async function readJsonOrNull<T>(p: string): Promise<T | null> {
  const t = await readTextOrNull(p);
  if (t === null) return null;
  try {
    return JSON.parse(t) as T;
  } catch {
    return null;
  }
}

export async function readProject(root: string): Promise<ProjectInfo> {
  type RawPkg = {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    agentforge?: { healthUrl?: string };
    mcp?: { healthUrl?: string };
  };

  const pkg = await readJsonOrNull<RawPkg>(join(root, 'package.json'));
  const tsconfig = await readJsonOrNull<unknown>(join(root, 'tsconfig.json'));

  let packageManager: PackageManager = 'npm';
  for (const [file, pm] of LOCKFILES) {
    if ((await readTextOrNull(join(root, file))) !== null) {
      packageManager = pm;
      break;
    }
  }

  const healthUrl = pkg?.agentforge?.healthUrl ?? pkg?.mcp?.healthUrl;

  return {
    root,
    hasPackageJson: pkg !== null,
    scripts: pkg?.scripts ?? {},
    packageManager,
    ...(healthUrl ? { healthUrl } : {}),
    hasTsconfig: tsconfig !== null,
    dependencies: Object.keys(pkg?.dependencies ?? {}),
    devDependencies: Object.keys(pkg?.devDependencies ?? {}),
  };
}

/** 某个 CLI 工具是否被项目声明过（只看声明，不看有没有装）。 */
export function declaresTool(p: ProjectInfo, name: string): boolean {
  return p.dependencies.includes(name) || p.devDependencies.includes(name);
}

/**
 * 把 `run <script>` 变成具体命令。
 *
 * ⚠️ 这里必须是**两个参数** `['run', 'build']`，不能是一个字符串 `['run build']` ——
 * 后者经 shell 拼起来会变成 `npm "run build"`，npm 会把整个字符串当成一个命令名，
 * 报 `Unknown command: "run build"`。
 * 这个 bug 单测和类型检查都发现不了（类型完全正确），只有真的跑一次才看得见。
 */
export function scriptCommand(p: ProjectInfo, script: string): { cmd: string; args: string[] } {
  const needsRun = p.packageManager !== 'yarn' && p.packageManager !== 'bun';
  return { cmd: p.packageManager, args: needsRun ? ['run', script] : [script] };
}

/**
 * 挑一个「编译/类型检查」用哪个脚本。
 *
 * `typecheck` 优先于 `build`：build 常带打包、副作用、产物落盘，
 * 而这一项检查只想知道「类型和语法自洽吗」。带副作用的检查更慢也更容易假失败。
 */
export function pickBuildScript(
  p: ProjectInfo,
  override?: string,
): { script: string; why: string } | null {
  if (override) return { script: override, why: '调用方指定' };
  for (const s of ['typecheck', 'type-check', 'check-types', 'build']) {
    if (p.scripts[s]) return { script: s, why: `package.json 有 ${s} 脚本` };
  }
  return null;
}

export function pickTestScript(
  p: ProjectInfo,
  override?: string,
): { script: string; why: string } | null {
  if (override) return { script: override, why: '调用方指定' };
  for (const s of ['test', 'tests', 'test:unit']) {
    if (p.scripts[s]) return { script: s, why: `package.json 有 ${s} 脚本` };
  }
  return null;
}

export function pickStartScript(
  p: ProjectInfo,
  override?: string,
): { script: string; why: string } | null {
  if (override) return { script: override, why: '调用方指定' };
  for (const s of ['start', 'dev', 'serve']) {
    if (p.scripts[s]) return { script: s, why: `package.json 有 ${s} 脚本` };
  }
  return null;
}

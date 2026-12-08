/**
 * 示例项目共用本仓库 devDependencies 里的 TypeScript。
 *
 * 为什么不给每个示例单独装依赖：示例的用途是「拷走就能看懂」，
 * 让它自己 npm install 一遍 tsc 既慢又容易在没网时失败。
 * 示例都在本仓库里，直接复用根 node_modules 更省事。
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const tsc = join(here, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc');

const r = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', ...process.argv.slice(2)], {
  stdio: 'inherit',
});
process.exit(r.status ?? 1);

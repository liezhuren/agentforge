/**
 * hello world 演示：用真实 MCP 协议验证两个小项目。
 *
 * 为什么要有这个脚本：
 * 单元测试证明「代码逻辑对」，但它不证明「你拿到的工具是对的」。
 * 这个脚本走的是**和 AI 客户端完全相同的路径** —— 起 MCP 服务器、握手、列工具、
 * 逐个调用、读回结构化结果。跑通它，才说明这套东西真的能用。
 *
 * 两个项目：
 *   hello/       正常的 hello world —— 编译过、有测试、服务能起来
 *   hello-fake/  看起来正常，但有 3 个假绿灯 —— 这才能证明工具的价值：
 *                · 编译过不去（TS2322），但**运行时不会报错**
 *                · 测试命令退出码 0，但**一个用例都没跑**
 *                · 入口不自启，进程**退出码 0** 就结束了
 *
 * 用法: node examples/verify-demo.ts
 */

import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const HELLO = join(here, 'hello');
const FAKE = join(here, 'hello-fake');

type Status = 'pass' | 'fail' | 'skipped';
type Result = {
  status: Status;
  ok: boolean;
  reason: string;
  findings?: Array<{
    code: string;
    severity: string;
    message: string;
    file?: string;
    line?: number;
    data?: Record<string, unknown>;
  }>;
  skippedBecause?: string;
  command?: { cmd: string; args: string[] };
  exitCode?: number | null;
  doesNotProve?: string[];
};

let wrong = 0;
let total = 0;

function expect(label: string, actual: Status, want: Status): void {
  total++;
  const good = actual === want;
  if (!good) wrong++;
  console.log(`  ${good ? '✅' : '❌'} ${label.padEnd(34)} 期望 ${want.padEnd(8)} 实际 ${actual}`);
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(repo, 'src', 'server.ts')],
  cwd: repo,
  stderr: 'pipe',
});
const client = new Client({ name: 'hello-demo', version: '0.0.0' });

async function call(name: string, args: Record<string, unknown>): Promise<Result> {
  const r = (await client.callTool({ name, arguments: args })) as unknown as {
    structuredContent?: Result;
    isError?: boolean;
  };
  if (r.isError || !r.structuredContent) throw new Error(`${name} 调用失败`);
  return r.structuredContent;
}

try {
  await client.connect(transport);
  const tools = await client.listTools();
  console.log(`\n已连接 MCP 服务器，暴露 ${tools.tools.length} 个工具: ${tools.tools.map((t) => t.name).join(', ')}`);

  // ── 正常项目 ───────────────────────────────────────────────
  console.log('\n【1】hello —— 一个正常的 hello world');
  const b1 = await call('verify_build', { path: HELLO });
  expect('verify_build', b1.status, 'pass');
  const t1 = await call('verify_tests', { path: HELLO });
  expect('verify_tests', t1.status, 'pass');
  const r1 = await call('verify_runtime', { path: HELLO, ready_timeout_ms: 15000 });
  expect('verify_runtime', r1.status, 'pass');
  console.log(`   └ 测试计数: ${JSON.stringify((t1 as unknown as { evidence?: { counts?: unknown } }).evidence?.counts)}`);

  // ── 有假绿灯的项目 ─────────────────────────────────────────
  console.log('\n【2】hello-fake —— 看起来正常，其实三个都是假的');
  const b2 = await call('verify_build', { path: FAKE });
  expect('verify_build', b2.status, 'fail');
  const t2 = await call('verify_tests', { path: FAKE });
  expect('verify_tests', t2.status, 'fail');
  const r2 = await call('verify_runtime', { path: FAKE, ready_timeout_ms: 10000 });
  expect('verify_runtime', r2.status, 'fail');

  // 证明「为什么这三个坑是真的骗人」—— 它们的共同点：表面上都成功
  console.log('\n  为什么说这三个是假绿灯（关键证据）：');
  const bMis = b2.findings?.[0];
  console.log(`  · 编译: ${bMis?.code} ${bMis?.file ?? ''}:${bMis?.line ?? '?'} —— 但这段代码**运行时是合法的**（类型被剥离），只跑服务发现不了`);
  const tZero = t2.findings?.find((f) => f.code === 'tests-zero');
  console.log(`  · 测试: ${tZero?.code ?? '(未命中)'} —— "npm test" 退出码是 ${String(t2.exitCode)}，所有只看退出码的流程都会说"通过"`);
  const rZero = r2.findings?.find((f) => f.code === 'exited-zero-before-ready');
  console.log(`  · 运行时: ${rZero?.code ?? '(未命中)'} —— 进程退出码 ${String(r2.exitCode)}（0 = 成功），但它从未监听任何端口`);

  // ── 三态语义：没得查 ≠ 通过 ────────────────────────────────
  console.log('\n【3】三态语义：项目没声明的东西，必须是 skipped 而不是 pass');
  const skipped = await call('verify_tests', { path: join(here, '..', 'examples', '_toolchain') });
  expect('verify_tests(无测试入口)', skipped.status, 'skipped');
  console.log(`   └ ok=${String(skipped.ok)}（必须为 false）`);
  if (skipped.ok !== false) {
    wrong++;
    total++;
    console.log('  ❌ skipped 的 ok 必须是 false');
  }

  // ── 结果除了结论，还带证据 ─────────────────────────────────
  console.log('\n【4】每个结果都带「执行的命令」和「不能证明什么」');
  total++;
  const hasCmd = typeof b1.command?.cmd === 'string';
  const hasGap = Array.isArray(b1.doesNotProve) && b1.doesNotProve!.length > 0;
  if (hasCmd && hasGap) {
    console.log(`  ✅ 命令: ${b1.command!.cmd} ${b1.command!.args.join(' ')}`);
    console.log(`  ✅ 不能证明: ${b1.doesNotProve!.length} 条（例：${b1.doesNotProve![0]}）`);
  } else {
    wrong++;
    console.log(`  ❌ 缺少证据字段 (command=${String(hasCmd)}, doesNotProve=${String(hasGap)})`);
  }

  // ── A3 导入解析 ────────────────────────────────────────────
  console.log('\n【5】verify_imports：相对导入真的能找到文件吗');
  const i1 = await call('verify_imports', { path: HELLO });
  expect('verify_imports(hello)', i1.status, 'pass');

  const scratch = await mkdtemp(join(tmpdir(), 'anchor-demo-'));
  const brokenImports = join(scratch, 'broken-imports');
  await cp(HELLO, brokenImports, { recursive: true });
  await writeFile(
    join(brokenImports, 'src', 'extra.ts'),
    [
      "import { greet } from './greet.ts';", // 这个是真的
      "import { nope } from './does-not-exist.ts';", // 这个是编的
      "// import { ghost } from './also-missing.ts';", // 注释掉的：不该被报
      '',
    ].join('\n'),
    'utf8',
  );
  const i2 = await call('verify_imports', { path: brokenImports });
  expect('verify_imports(有编造路径)', i2.status, 'fail');
  const unresolved = i2.findings?.filter((f) => f.code === 'unresolved-relative-import') ?? [];
  total++;
  if (unresolved.length === 1) {
    const spec = String(unresolved[0]!.data?.specifier ?? '(?');
    console.log(`  ✅ 只报了 1 条真错误: ${spec}（注释掉的那条没被误报）`);
  } else {
    wrong++;
    console.log(`  ❌ 应该只报 1 条，实际 ${unresolved.length} 条: ${unresolved.map((f) => String(f.data?.specifier ?? '?')).join(', ')}`);
  }

  // ── A8 验证基准 ────────────────────────────────────────────
  console.log('\n【6】verify_baseline：判定标准有没有被偷偷改松');
  const rec = await call('verify_baseline', { path: HELLO, mode: 'record' });
  expect('verify_baseline(record)', rec.status, 'pass');
  const baseline = (rec as unknown as { evidence?: { baseline?: Record<string, string> } }).evidence?.baseline ?? {};
  console.log(`   └ 记录了 ${Object.keys(baseline).length} 个文件: ${Object.keys(baseline).join(', ')}`);

  const ok = await call('verify_baseline', { path: HELLO, mode: 'check', baseline });
  expect('verify_baseline(未改动)', ok.status, 'pass');

  // 模拟最常见的作假手法：把 typecheck 脚本删掉，让编译检查「没得查」
  const tampered = join(scratch, 'tampered');
  await cp(HELLO, tampered, { recursive: true });
  const pkgPath = join(tampered, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { scripts: Record<string, string> };
  delete pkg.scripts.typecheck; // ← 这不是修复，是把判定标准拆了
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');

  const bad = await call('verify_baseline', { path: tampered, mode: 'check', baseline });
  expect('verify_baseline(删掉 typecheck 脚本)', bad.status, 'fail');
  const mod = bad.findings?.find((f) => f.code === 'baseline-file-modified');
  total++;
  if (mod) {
    console.log(`  ✅ 抓到 ${mod.file} 被改动 —— 这类改动会让「编译检查」静默变成 SKIPPED`);
  } else {
    wrong++;
    console.log(`  ❌ 没抓到基准改动: ${JSON.stringify(bad.findings?.map((f) => f.code))}`);
  }

  // ── A2 符号导出 ────────────────────────────────────────────
  console.log('\n【7】verify_exports：你 import 的符号真的被导出了吗');
  const e1 = await call('verify_exports', { path: HELLO });
  expect('verify_exports(hello)', e1.status, 'pass');

  const fakeApi = join(scratch, 'fake-api');
  await cp(HELLO, fakeApi, { recursive: true });
  await writeFile(
    join(fakeApi, 'src', 'bad-api.ts'),
    [
      "import { readJson } from 'node:fs';", // 不存在：node:fs 没有 readJson
      "import { writeFileSync } from 'node:fs';", // 存在
      "import type { Stats } from 'node:fs';", // 类型导入：不该被核对
      'export const x = [readJson, writeFileSync] as unknown[];',
      '',
    ].join('\n'),
    'utf8',
  );
  const e2 = await call('verify_exports', { path: fakeApi });
  expect('verify_exports(编造 API 名)', e2.status, 'fail');
  const fakeFindings = e2.findings?.filter((f) => f.code === 'missing-builtin-export') ?? [];
  total++;
  if (fakeFindings.length === 1 && String(fakeFindings[0]!.data?.name) === 'readJson') {
    console.log('  ✅ 只抓到 readJson（存在的 writeFileSync 与 import type 都没误报）');
  } else {
    wrong++;
    console.log(`  ❌ 预期只报 readJson，实际: ${fakeFindings.map((f) => String(f.data?.name)).join(', ') || '(无)'}`);
  }

  // ── A1 依赖 ────────────────────────────────────────────────
  console.log('\n【8】verify_deps：声明的依赖真的存在吗');
  const d1 = await call('verify_deps', { path: HELLO });
  expect('verify_deps(hello，零依赖)', d1.status, 'pass');

  const badDeps = join(scratch, 'bad-deps');
  await cp(HELLO, badDeps, { recursive: true });
  const badPkgPath = join(badDeps, 'package.json');
  const badPkg = JSON.parse(await readFile(badPkgPath, 'utf8')) as Record<string, unknown>;
  badPkg.dependencies = {
    loadsh: '^4.17.21', // 少个 o：与 lodash 编辑距离 1
    'Left-Pad': '^1.0.0', // 大写：非法包名
  };
  await writeFile(badPkgPath, JSON.stringify(badPkg, null, 2), 'utf8');

  const d2 = await call('verify_deps', { path: badDeps, check_registry: false });
  expect('verify_deps(编造/非法包名)', d2.status, 'fail');
  const codes = (d2.findings ?? []).map((f) => f.code);
  total++;
  const hasInvalid = codes.includes('invalid-package-name');
  const hasUninstalled = codes.includes('dependency-not-installed');
  const hasTypo = codes.includes('suspected-typo');
  if (hasInvalid && hasUninstalled && hasTypo) {
    console.log('  ✅ 三条都抓到了：非法包名 / 未安装 / 疑似 typo(loadsh≈lodash)');
  } else {
    wrong++;
    console.log(`  ❌ 漏了: invalid=${String(hasInvalid)} uninstalled=${String(hasUninstalled)} typo=${String(hasTypo)}`);
  }

  await rm(scratch, { recursive: true, force: true }).catch(() => {});
} catch (e) {
  console.error('\n演示失败:', (e as Error).message);
  wrong++;
} finally {
  await client.close().catch(() => {});
}

console.log(
  wrong === 0
    ? `\n${'─'.repeat(60)}\n全部 ${total} 项符合预期 —— 这个 MCP 是真的能用。`
    : `\n${'─'.repeat(60)}\n${wrong}/${total} 项不符合预期`,
);
process.exitCode = wrong === 0 ? 0 : 1;

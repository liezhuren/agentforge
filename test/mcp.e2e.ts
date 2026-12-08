/**
 * 端到端测试：真的把 MCP 服务器当子进程拉起来，用官方客户端走一遍协议。
 *
 * 为什么不用「单元测试 + mock」代替：
 * 这个仓库的全部价值在于「它报告的事实可信」。而协议层一旦错了（比如往 stdout 打了日志、
 * 或者工具的 inputSchema 写错了），单元测试全绿、真实客户端却连不上。
 * 只有真连一次才发现得了。
 *
 * 夹具在**运行时生成到临时目录**，不往仓库里塞测试项目 —— 那样既避免污染，也避免
 * 固定端口带来的偶发冲突。
 */

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = join(import.meta.dirname, '..', 'src', 'server.ts');

let failures = 0;
let total = 0;
function check(name: string, cond: boolean, detail = ''): void {
  total++;
  console.log(`${cond ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures++;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

const root = await mkdtemp(join(tmpdir(), 'anchor-mcp-e2e-'));

async function writeJson(dir: string, name: string, obj: unknown): Promise<void> {
  await writeFile(join(dir, name), JSON.stringify(obj, null, 2), 'utf8');
}

// ── 夹具 ────────────────────────────────────────────────────
const buildOk = join(root, 'build-ok');
await mkdir(buildOk, { recursive: true });
await writeJson(buildOk, 'package.json', { name: 'b-ok', scripts: { typecheck: 'node check.mjs' } });
await writeFile(join(buildOk, 'check.mjs'), 'console.log("ok");\n', 'utf8');

const buildErr = join(root, 'build-tserr');
await mkdir(buildErr, { recursive: true });
await writeJson(buildErr, 'package.json', { name: 'b-err', scripts: { typecheck: 'node check.mjs' } });
await writeFile(
  join(buildErr, 'check.mjs'),
  [
    'console.log("src/a.ts(3,7): error TS2322: Type \'string\' is not assignable to type \'number\'.");',
    'console.log("src/b.ts(10,1): error TS1005: \';\' expected.");',
    'process.exit(1);',
    '',
  ].join('\n'),
  'utf8',
);

const noScripts = join(root, 'no-scripts');
await mkdir(noScripts, { recursive: true });
await writeJson(noScripts, 'package.json', { name: 'none' });

const testsPass = join(root, 'tests-pass');
await mkdir(testsPass, { recursive: true });
await writeJson(testsPass, 'package.json', { name: 't-pass', scripts: { test: 'node --test' } });
await writeFile(
  join(testsPass, 'a.test.mjs'),
  [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('one', () => { assert.equal(1, 1); });",
    "test('two', () => { assert.equal(2, 2); });",
    '',
  ].join('\n'),
  'utf8',
);

const testsZero = join(root, 'tests-zero');
await mkdir(testsZero, { recursive: true });
await writeJson(testsZero, 'package.json', { name: 't-zero', scripts: { test: 'node noop.mjs' } });
await writeFile(join(testsZero, 'noop.mjs'), 'process.exit(0);\n', 'utf8');

const port = await freePort();
const runtimeOk = join(root, 'runtime-ok');
await mkdir(runtimeOk, { recursive: true });
await writeJson(runtimeOk, 'package.json', {
  name: 'r-ok',
  scripts: { start: 'node server.mjs' },
  agentforge: { healthUrl: `http://127.0.0.1:${port}/health` },
});
await writeFile(
  join(runtimeOk, 'server.mjs'),
  [
    "import { createServer } from 'node:http';",
    `const s = createServer((req, res) => {`,
    "  if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); res.end('{\"ok\":true}'); }",
    '  else { res.writeHead(404); res.end(); }',
    '});',
    `s.listen(${port}, '127.0.0.1');`,
    '',
  ].join('\n'),
  'utf8',
);

const runtimeExit0 = join(root, 'runtime-exit0');
await mkdir(runtimeExit0, { recursive: true });
await writeJson(runtimeExit0, 'package.json', {
  name: 'r-exit0',
  scripts: { start: 'node quit.mjs' },
  agentforge: { healthUrl: `http://127.0.0.1:${port}/health` },
});
await writeFile(join(runtimeExit0, 'quit.mjs'), 'process.exit(0);\n', 'utf8');

// ── 连接服务器 ──────────────────────────────────────────────
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [SERVER],
  cwd: join(import.meta.dirname, '..'),
  stderr: 'pipe',
});
const client = new Client({ name: 'e2e', version: '0.0.0' });

try {
  await client.connect(transport);
  check('MCP 握手成功', true);

  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name).sort();
  const EXPECTED = [
    'verify_baseline',
    'verify_build',
    'verify_deps',
    'verify_exports',
    'verify_imports',
    'verify_runtime',
    'verify_tests',
  ];
  check(`暴露 ${EXPECTED.length} 个工具`, names.length === EXPECTED.length, names.join(', '));
  check('工具名齐全', EXPECTED.every((n) => names.includes(n)), names.join(', '));

  type R = { structuredContent?: Record<string, unknown>; isError?: boolean };
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const r = (await client.callTool({ name, arguments: args })) as unknown as R;
    if (r.isError) throw new Error(`工具报错: ${JSON.stringify(r).slice(0, 300)}`);
    return r.structuredContent ?? {};
  };

  // A4
  const bOk = await call('verify_build', { path: buildOk });
  check('build-ok → pass', bOk.status === 'pass' && bOk.ok === true, String(bOk.status));

  const bErr = await call('verify_build', { path: buildErr });
  check('build-tserr → fail', bErr.status === 'fail', String(bErr.status));
  const findings = (bErr.findings as Array<{ code: string; file?: string; line?: number }>) ?? [];
  check('诊断被结构化（含 TS 码）', findings.some((f) => f.code === 'TS2322'), JSON.stringify(findings.map((f) => f.code)));
  check('诊断带文件与行号', findings.some((f) => f.file === 'src/a.ts' && f.line === 3));
  check('保留「不能证明什么」', Array.isArray(bErr.doesNotProve) && (bErr.doesNotProve as string[]).length > 0);

  const bSkip = await call('verify_build', { path: noScripts });
  check('无脚本 → skipped（不是 pass）', bSkip.status === 'skipped' && bSkip.ok === false, String(bSkip.status));
  check('skipped 说明了缺什么', typeof bSkip.skippedBecause === 'string' && bSkip.skippedBecause.length > 10);

  // A5
  const tPass = await call('verify_tests', { path: testsPass });
  check('tests-pass → pass', tPass.status === 'pass', String(tPass.status));
  const counts = tPass.evidence as { counts?: { passed?: number } } | undefined;
  check('解析出通过计数 = 2', counts?.counts?.passed === 2, JSON.stringify(counts?.counts));

  const tZero = await call('verify_tests', { path: testsZero });
  check('零用例通过 → fail（假绿灯被抓住）', tZero.status === 'fail', String(tZero.status));
  check(
    '失败码是 tests-zero',
    ((tZero.findings as Array<{ code: string }>) ?? []).some((f) => f.code === 'tests-zero'),
  );

  // A6
  const rOk = await call('verify_runtime', { path: runtimeOk, ready_timeout_ms: 15000 });
  check('runtime-ok → pass（真的起来并响应）', rOk.status === 'pass', String(rOk.status));
  check(
    '并把进程杀干净了',
    (rOk.evidence as { processKilled?: boolean } | undefined)?.processKilled === true,
  );

  const rExit = await call('verify_runtime', { path: runtimeExit0, ready_timeout_ms: 8000 });
  check('runtime-exit0 → fail', rExit.status === 'fail', String(rExit.status));
  check(
    '识别为「退出码 0 但没自启」',
    ((rExit.findings as Array<{ code: string }>) ?? []).some((f) => f.code === 'exited-zero-before-ready'),
    JSON.stringify(((rExit.findings as Array<{ code: string }>) ?? []).map((f) => f.code)),
  );

  const rNoUrl = await call('verify_runtime', { path: testsPass });
  check('没声明 healthUrl → skipped（不猜端口）', rNoUrl.status === 'skipped', String(rNoUrl.status));

  // 端口必须已经释放
  const stillOpen = await new Promise<boolean>((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(true));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(false)));
  });
  check('检查结束后端口已释放（没有留孤儿进程）', stillOpen === false, `port ${port}`);
} catch (e) {
  check('测试过程无异常', false, (e as Error).message);
} finally {
  await client.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

// TAP 汇总行：本工具能解析 `# pass N` / `# fail M`
console.log(`# pass ${total - failures}`);
console.log(`# fail ${failures}`);
process.exitCode = failures === 0 ? 0 : 1;

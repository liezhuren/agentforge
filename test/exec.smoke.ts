/** 执行层冒烟测试：正常/失败/超时/命令不存在/输出截断。 */
import { isCommandNotFound, runToCompletion } from '../src/core/exec.ts';

const cwd = process.cwd();
let failures = 0;
let total = 0;
function check(name: string, cond: boolean, detail = ''): void {
  total++;
  console.log(`${cond ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures++;
}

// 1) 正常退出
{
  const r = await runToCompletion('node', ['-e', 'console.log("hello-mcp")'], { cwd });
  check('正常退出 exitCode=0', r.exitCode === 0, `实际 ${r.exitCode}`);
  check('捕获到 stdout', r.stdout.includes('hello-mcp'), JSON.stringify(r.stdout.slice(0, 60)));
  check('无 spawn 错误', r.spawnError === undefined);
}

// 2) 非零退出
{
  const r = await runToCompletion('node', ['-e', 'process.exit(3)'], { cwd });
  check('非零退出 exitCode=3', r.exitCode === 3, `实际 ${r.exitCode}`);
  check('非零退出不算 spawn 错误', r.spawnError === undefined);
}

// 3) stderr 捕获
{
  const r = await runToCompletion('node', ['-e', 'console.error("bad-thing")'], { cwd });
  check('捕获到 stderr', r.stderr.includes('bad-thing'), JSON.stringify(r.stderr.slice(0, 60)));
}

// 4) 超时 → 杀进程树
{
  const t0 = Date.now();
  const r = await runToCompletion('node', ['-e', 'setTimeout(()=>{},60000)'], {
    cwd,
    timeoutMs: 1200,
  });
  const elapsed = Date.now() - t0;
  check('超时被终止', r.termination === 'timeout', `termination=${r.termination}`);
  check('超时后及时返回', elapsed < 8000, `${elapsed}ms`);
}

// 5) 命令不存在 → 可被识别（经 shell 启动时 spawn 会成功，所以靠退出码/stderr 判定）
{
  const r = await runToCompletion('definitely-not-a-real-command-xyz', [], { cwd, timeoutMs: 8000 });
  check(
    '不存在的命令被识别为 command-not-found',
    isCommandNotFound(r),
    `exitCode=${r.exitCode} stderr=${JSON.stringify(r.stderr.slice(0, 50))}`,
  );
}

// 5b) 对照：正常失败的命令**不能**被误判成「找不到」
{
  const r = await runToCompletion('node', ['-e', 'process.exit(1)'], { cwd });
  check('普通失败不误判为 command-not-found', !isCommandNotFound(r), `exitCode=${r.exitCode}`);
}

// 6) 输出截断
{
  const big = 'x'.repeat(3000);
  const r = await runToCompletion('node', ['-e', `process.stdout.write('${big}')`], {
    cwd,
    maxOutputBytes: 500,
  });
  check('超大输出被截断', r.stdoutTruncated === true);
  check('截断后体积受控', r.stdout.length < 2000, `${r.stdout.length} 字符`);
}

// TAP 汇总行：本工具能解析 `# pass N` / `# fail M`
console.log(`# pass ${total - failures}`);
console.log(`# fail ${failures}`);
process.exitCode = failures === 0 ? 0 : 1;

/**
 * 一个真的会监听端口的服务。
 *
 * 注意最后那行 `listen()` 是**在顶层调用**的 —— 这是刻意的。
 * 「只导出 startServer 而不在顶层调用它」会让进程加载完模块就以退出码 0 结束，
 * 而退出码 0 看起来完全正常。那正是 `verify_runtime` 专门要抓的假绿灯之一。
 */
import { createServer } from 'node:http';
import { greet } from './greet.ts';

const PORT = Number(process.env.PORT ?? 47821);

export function createApp(): ReturnType<typeof createServer> {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === '/hello') {
      const name = url.searchParams.get('name') ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: greet(name) }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
}

// 顶层自启：被直接执行时立刻开始监听
createApp().listen(PORT, '127.0.0.1', () => {
  console.log(`listening on http://127.0.0.1:${PORT}`);
});

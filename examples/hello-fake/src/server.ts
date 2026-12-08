/**
 * 三个假绿灯里的第三个：**入口不自启**。
 *
 * 这里只导出工厂函数，顶层从不调用 `listen()`。
 * 于是 `node src/server.ts` 会加载模块、打印一行、然后**以退出码 0 结束**。
 *
 * 「退出码 0」看起来完全正常 —— 很多自动化流程正是被这一条骗过去的：
 * 命令成功、没有报错、进程结束。但它从来没有监听任何端口。
 *
 * （写法本身不算错：导出工厂方便测试。错的是入口没有在顶层调用它。）
 */
import { createServer } from 'node:http';
import { greet } from './greet.ts';

const PORT = Number(process.env.PORT ?? 47822);

export function createApp(): ReturnType<typeof createServer> {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: greet(url.searchParams.get('name') ?? '') }));
  });
}

console.log(`（准备好了，但没有监听 —— 这个进程马上就要以退出码 0 结束）PORT=${PORT}`);

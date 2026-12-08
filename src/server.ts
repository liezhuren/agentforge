/**
 * 锚点检测 MCP 服务器。
 *
 * ⚠️ **stdout 是协议通道**：这个进程里任何 `console.log` 都会污染 MCP 的 JSON-RPC 流，
 * 客户端会看到「解析失败」而不知道原因。所有诊断日志一律走 `console.error`。
 *
 * 设计基线（每个工具都必须遵守）：
 *  - **只读**：不修改被检查的项目。唯一会写盘的地方是 os.tmpdir() 里的输出捕获文件。
 *  - **三态**：pass / fail / **skipped**。跳过必须说明缺什么，且 `ok` 为 false。
 *  - **带证据**：每次结果都附上实际执行的命令与退出码 —— 调用方可以自己复跑核实。
 *  - **声明它不能证明什么**：`doesNotProve` 不是装饰，
 *    它是防止「编译过了」被读成「需求做完了」的那道闸。
 */

import { resolve } from 'node:path';
import { stat } from 'node:fs/promises';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { verifyBuild } from './anchors/a4-build.ts';
import { verifyTests } from './anchors/a5-tests.ts';
import { verifyRuntime } from './anchors/a6-runtime.ts';
import type { CheckResult } from './core/result.ts';

const VERSION = '0.1.0';

/** 校验路径存在且是目录；不合法就抛出可读错误。 */
async function requireDir(p: string): Promise<string> {
  const abs = resolve(p);
  let s;
  try {
    s = await stat(abs);
  } catch {
    throw new Error(`路径不存在：${abs}`);
  }
  if (!s.isDirectory()) throw new Error(`不是一个目录：${abs}`);
  return abs;
}

/** 把结果渲染成「先给人看结论，再给机器看细节」的文本。 */
function renderText(r: CheckResult): string {
  const icon = r.status === 'pass' ? '✅' : r.status === 'fail' ? '❌' : '⏭️';
  const lines: string[] = [];
  lines.push(`${icon} ${r.check}: ${r.status.toUpperCase()} — ${r.reason}`);
  if (r.status === 'skipped' && r.skippedBecause) {
    lines.push('');
    lines.push(`为什么没查：${r.skippedBecause}`);
  }
  if (r.command) {
    lines.push('');
    lines.push(`执行的命令：${r.command.cmd} ${r.command.args.join(' ')}`);
    lines.push(`退出码：${String(r.exitCode)}　耗时：${r.durationMs}ms`);
  }
  if (r.findings.length > 0) {
    lines.push('');
    lines.push('发现：');
    for (const f of r.findings.slice(0, 20)) {
      const loc = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : '';
      lines.push(`  - [${f.severity}] ${f.code}${loc}`);
      lines.push(`    ${f.message.split('\n')[0]}`);
    }
    if (r.findings.length > 20) lines.push(`  …共 ${r.findings.length} 条`);
  }
  if (r.doesNotProve.length > 0) {
    lines.push('');
    lines.push('⚠️ 这个结果**不能**证明：');
    for (const d of r.doesNotProve) lines.push(`  - ${d}`);
  }
  return lines.join('\n');
}

/** 统一的返回形状：文本 + 结构化数据。 */
function toToolResult(r: CheckResult) {
  return {
    content: [{ type: 'text' as const, text: renderText(r) }],
    structuredContent: r as unknown as Record<string, unknown>,
    isError: false,
  };
}

/** 工具内部抛异常时的返回：明确是「检查本身失败」，不是「检查发现项目有问题」。 */
function toToolError(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return {
    content: [
      {
        type: 'text' as const,
        text:
          `检查没有跑起来：${msg}\n\n` +
          '注意这与「检查不通过」是两件事 —— 项目本身没有被判定，请修正参数或环境后重试。',
      },
    ],
    isError: true,
  };
}

const server = new McpServer(
  { name: 'agentforge-anchor-mcp', version: VERSION },
  {
    instructions: [
      '这个服务器只回答一类问题：**它到底能不能跑**。它不做代码审查，不评价架构，不猜需求。',
      '',
      '三个工具的共同约定：',
      '- 结果是三态：pass / fail / **skipped**。skipped 表示「没得查」，**绝不等价于通过**，',
      '  请把这个区别原样转达给用户，不要说成「检查通过」。',
      '- 每个结果都带 `command` 与 `exitCode`：你可以自己复跑同一条命令来核实。',
      '- 每个结果都带 `doesNotProve`：它列出这次检查**不能**证明什么。',
      '  尤其注意：编译通过与测试通过都不代表需求已实现。',
      '- 本服务器只读，不会修改被检查的项目。',
    ].join('\n'),
  },
);

// ── A4 编译 ──────────────────────────────────────────────────
server.registerTool(
  'verify_build',
  {
    title: '真的编译过吗',
    description:
      '运行项目的编译/类型检查命令（默认用 typecheck，其次 build），把 TypeScript 诊断解析成结构化条目。' +
      '回答「代码能不能过类型检查」。项目没有声明编译入口时返回 skipped，不会去猜命令。',
    inputSchema: {
      path: z.string().describe('项目根目录（绝对路径或相对当前工作目录）'),
      script: z
        .string()
        .optional()
        .describe('覆盖 package.json 里的脚本名，例如 "check"。不传则自动选 typecheck → build'),
      timeout_ms: z.number().int().positive().optional().describe('超时毫秒数，默认 300000'),
    },
  },
  async ({ path, script, timeout_ms }) => {
    try {
      const root = await requireDir(path);
      const r = await verifyBuild({
        root,
        ...(script ? { script } : {}),
        ...(timeout_ms ? { timeoutMs: timeout_ms } : {}),
      });
      return toToolResult(r);
    } catch (e) {
      return toToolError(e);
    }
  },
);

// ── A5 测试 ──────────────────────────────────────────────────
server.registerTool(
  'verify_tests',
  {
    title: '测试真的跑过吗',
    description:
      '运行项目的测试命令，解析通过/失败计数（支持 node:test / vitest / jest / mocha / pytest / cargo test）。' +
      '会专门识别「退出码 0 但一个用例都没跑」这种假绿灯。没有声明测试入口时返回 skipped。',
    inputSchema: {
      path: z.string().describe('项目根目录'),
      script: z.string().optional().describe('覆盖 package.json 里的 test 脚本名'),
      timeout_ms: z.number().int().positive().optional().describe('超时毫秒数，默认 300000'),
    },
  },
  async ({ path, script, timeout_ms }) => {
    try {
      const root = await requireDir(path);
      const r = await verifyTests({
        root,
        ...(script ? { script } : {}),
        ...(timeout_ms ? { timeoutMs: timeout_ms } : {}),
      });
      return toToolResult(r);
    } catch (e) {
      return toToolError(e);
    }
  },
);

// ── A6 运行时 ────────────────────────────────────────────────
server.registerTool(
  'verify_runtime',
  {
    title: '服务真的起来并响应了吗',
    description:
      '按项目的 start 脚本启动服务，轮询健康检查地址直到就绪，然后**无论成败都杀掉进程树**。' +
      '能区分三种典型失败：进程退出码 0（入口没自启）、非零退出（启动即崩）、超时未就绪。' +
      '没有声明 healthUrl 时返回 skipped —— 刻意不猜端口，因为猜错会探到别的进程而给出假通过。',
    inputSchema: {
      path: z.string().describe('项目根目录'),
      script: z.string().optional().describe('覆盖 package.json 里的 start 脚本名'),
      health_url: z
        .string()
        .optional()
        .describe('探针地址，例如 http://127.0.0.1:3000/health。不传则读项目声明的 agentforge.healthUrl'),
      ready_timeout_ms: z.number().int().positive().optional().describe('等待就绪的毫秒数，默认 25000'),
      assume_already_running: z
        .boolean()
        .optional()
        .describe(
          '默认情况下，若探针地址在启动前就已经在响应，本次检查会报 skipped（无法确认响应来自本项目）。设为 true 才会针对已运行的服务做探测',
        ),
    },
  },
  async ({ path, script, health_url, ready_timeout_ms, assume_already_running }) => {
    try {
      const root = await requireDir(path);
      const r = await verifyRuntime({
        root,
        ...(script ? { script } : {}),
        ...(health_url ? { healthUrl: health_url } : {}),
        ...(ready_timeout_ms ? { readyTimeoutMs: ready_timeout_ms } : {}),
        ...(assume_already_running === true ? { assumeAlreadyRunning: true } : {}),
      });
      return toToolResult(r);
    } catch (e) {
      return toToolError(e);
    }
  },
);

// ── 启动 ────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
// 只能写 stderr：stdout 是协议通道
console.error(`[anchor-mcp] v${VERSION} 已就绪（stdio）`);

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
import { verifyBaseline } from './anchors/a8-baseline.ts';
import { verifyImports } from './anchors/a3-imports.ts';
import { verifyExports } from './anchors/a2-exports.ts';
import { verifyDeps } from './anchors/a1-deps.ts';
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

// ── A8 基准 ─────────────────────────────────────────────────
server.registerTool(
  'verify_baseline',
  {
    title: '验证基准被改动过吗',
    description:
      '比对「验证基准文件」的 hash（默认 package.json / tsconfig.json + 项目声明的 protectedFiles）。' +
      '防的是「为了让检查通过而去改判断标准」：删掉 typecheck 脚本、把测试目录排除出编译、放宽 tsconfig。' +
      '两步用法：先用 mode=record 拿到基线并存下来，改动之后用 mode=check 传回来比对。' +
      '没有传 baseline 时返回 skipped —— 刻意不自动记录基线，否则它就无法发现「标准被改松」。',
    inputSchema: {
      path: z.string().describe('项目根目录'),
      mode: z
        .enum(['record', 'check'])
        .optional()
        .describe('record = 只报告当前 hash；check = 与 baseline 比对。默认 check'),
      baseline: z
        .union([z.record(z.string(), z.string()), z.string()])
        .optional()
        .describe('基线：{相对路径: sha256}，也接受上次 record 结果里的 JSON 字符串'),
      files: z.array(z.string()).optional().describe('覆盖要保护的文件清单（相对路径）'),
    },
  },
  async ({ path, mode, baseline, files }) => {
    try {
      const root = await requireDir(path);
      const r = await verifyBaseline({
        root,
        ...(mode ? { mode } : {}),
        ...(baseline !== undefined ? { baseline } : {}),
        ...(files ? { files } : {}),
      });
      return toToolResult(r);
    } catch (e) {
      return toToolError(e);
    }
  },
);

// ── A3 导入解析 ──────────────────────────────────────────────
server.registerTool(
  'verify_imports',
  {
    title: '相对导入真的能解析吗',
    description:
      '静态扫描所有相对导入（./ ../），检查目标文件在磁盘上是否真的存在。不需要装依赖、不需要编译。' +
      '专门抓「编造模块路径」这类错误 —— 它读起来完全合理，但如果项目没配类型检查就会一路进到运行期。' +
      '「缺扩展名」按项目解析方式判定：ESM + NodeNext 下会在运行期报错所以算 fail，bundler/CJS 下只算 warn。',
    inputSchema: {
      path: z.string().describe('项目根目录'),
      include: z
        .array(z.string())
        .optional()
        .describe('只检查这些子目录（相对路径），例如 ["src"]。不传则全项目扫描'),
      max_files: z.number().int().positive().optional().describe('最多扫描多少文件，默认 5000'),
    },
  },
  async ({ path, include, max_files }) => {
    try {
      const root = await requireDir(path);
      const r = await verifyImports({
        root,
        ...(include ? { include } : {}),
        ...(max_files ? { maxFiles: max_files } : {}),
      });
      return toToolResult(r);
    } catch (e) {
      return toToolError(e);
    }
  },
);

// ── A2 符号导出 ──────────────────────────────────────────────
server.registerTool(
  'verify_exports',
  {
    title: '导入的符号真的被导出了吗',
    description:
      '核对代码里 import 的具名符号在目标模块里是否真的存在。' +
      'node: 内置模块走**运行时动态核对**（结论确定，报 fail）；' +
      '本地已装的三方包走文本扫描（只报 warn，因为可能漏掉 re-export）。' +
      '专门抓 `import { readJson } from "node:fs"` 这类"读起来很合理但根本不存在"的 API。',
    inputSchema: {
      path: z.string().describe('项目根目录'),
      include: z.array(z.string()).optional().describe('只检查这些子目录（相对路径）'),
      max_files: z.number().int().positive().optional().describe('最多扫描多少文件，默认 5000'),
    },
  },
  async ({ path, include, max_files }) => {
    try {
      const root = await requireDir(path);
      const r = await verifyExports({
        root,
        ...(include ? { include } : {}),
        ...(max_files ? { maxFiles: max_files } : {}),
      });
      return toToolResult(r);
    } catch (e) {
      return toToolError(e);
    }
  },
);

// ── A1 依赖 ─────────────────────────────────────────────────
server.registerTool(
  'verify_deps',
  {
    title: '声明的依赖真的存在吗',
    description:
      '检查 package.json 里声明的依赖：包名是否符合 npm 命名规则、是否已装进 node_modules、' +
      '以及（可选）是否真的存在于 registry。会提示与常见包名只差一两个字符的疑似 typo。' +
      'registry 核实默认关闭，保证离线可用 —— 「无网」不会被报成「依赖不存在」。',
    inputSchema: {
      path: z.string().describe('项目根目录'),
      check_registry: z
        .boolean()
        .optional()
        .describe('是否向 registry 核实包存在性，默认 false（离线可用）'),
      registry: z.string().optional().describe('registry 地址，默认 https://registry.npmjs.org'),
      request_timeout_ms: z.number().int().positive().optional().describe('单个请求超时，默认 8000'),
    },
  },
  async ({ path, check_registry, registry, request_timeout_ms }) => {
    try {
      const root = await requireDir(path);
      const r = await verifyDeps({
        root,
        ...(check_registry === true ? { checkRegistry: true } : {}),
        ...(registry ? { registry } : {}),
        ...(request_timeout_ms ? { requestTimeoutMs: request_timeout_ms } : {}),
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

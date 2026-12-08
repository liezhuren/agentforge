> 经过实际项目的评估和验证后，agentforge靠子agent负责单个模块达到隔离上下文的思路得不偿失，当前多agent的优势应该只有并发加快效率。故此项目作废防止误导看到这个项目的访客，提取出来的是用于检测agent成果的MCP。保留这个仓库来纪念一下付出了蛮多心血的项目。
>
> liezhuren的AgentForge死于2026.12.8
>
> —— liezhuren

---

# 锚点检测 MCP · Anchor Verification MCP

> 一个只回答一句话的 MCP 服务器：**这东西到底能不能跑。**
>
> 不评价代码好不好看，不猜需求有没有做完，不做代码审查。
> 它只给你可以被别人复跑的事实：真的编译过、真的跑过测试、真的起过服务。

给编码 agent 用的。当 AI 说「我改好了」的时候，你可以让它自己去核一遍。

---

## 它解决什么问题

AI 写代码最贵的失败不是「写得烂」，是**它会说自己写好了**。
而下面这些情况，光看代码是看不出来的：

- 改完之后类型根本过不去（但对话里说「已完成」）
- 测试命令退出码 0，但**一个用例都没跑到**（文件没匹配上、被全部跳过）
- 服务进程启动了，但**加载完模块就退出**（退出码还是 0，看起来一切正常）
- 代码能编译、测试也能过，但那个端口上跑的其实是**早就开着的另一个服务**

这些的共同点是：**它们都会让"通过"变成假象**。
所以这个 MCP 的每个工具都在回答「有没有证据」，而不是「看起来对不对」。

## 七个工具

| 工具 | 回答 | 关键行为 |
|---|---|---|
| `verify_build` | 真的编译过吗 | TypeScript 诊断拆成 `文件:行:列 + 诊断码`，而不是丢一段日志 |
| `verify_tests` | 测试真的跑过吗 | 解析各框架用例计数；**专门识别「退出码 0 但零用例」** |
| `verify_runtime` | 服务真的起来并响应了吗 | 起进程 → 轮询探针 → **无论成败都杀掉进程树** |
| `verify_baseline` | 判定标准被改松了吗 | 比对基准文件 hash；防「删掉 typecheck 脚本让检查消失」 |
| `verify_imports` | 相对导入真的能找到文件吗 | 纯静态扫描；注释掉的导入不会误报 |
| `verify_exports` | import 的符号真的存在吗 | 内置模块运行时精确核对（fail）；三方包文本扫描（warn） |
| `verify_deps` | 声明的依赖真的存在吗 | 命名规则 / 本地安装 / 可选 registry 核实 / 疑似 typo |

支持识别的测试框架：`node:test` / `vitest` / `jest` / `mocha` / `pytest` / `cargo test`。

### 七个工具各自防的「成功假象」

| 现象 | 真实情况 | 谁抓 |
|---|---|---|
| 服务跑起来了 | `const n: number = name` 是 TS2322，类型在运行期被剥离所以不报错 | `verify_build` |
| `npm test` 退出码 0 | 零个用例被执行（脚本指向 `exit(0)`） | `verify_tests` |
| 进程退出码 0 | 从未监听端口（入口只导出工厂，不 `listen()`） | `verify_runtime` |
| 所有检查都 SKIPPED | `package.json` 的 `typecheck` 脚本被删了 | `verify_baseline` |
| 代码读起来完全合理 | `from './app.ts'` 指的是一个不存在的文件 | `verify_imports` |
| `import { readJson } from 'node:fs'` | 这个导出根本不存在，第一次调用才炸 | `verify_exports` |
| `"loadsh": "^4.17.21"` | 少一个 `o`——typo-squatting 正是靠这个骗人 | `verify_deps` |

---

## 先看它是不是真的能用（30 秒）

仓库里带了一个 hello world 演示。它走的是**和 AI 客户端完全相同的路径**：
起 MCP 服务器 → 握手 → 列工具 → 逐个调用 → 读回结构化结果。

```bash
npm install
npm run demo
```

输出：

```
【1】hello —— 一个正常的 hello world
  ✅ verify_build      期望 pass  实际 pass
  ✅ verify_tests      期望 pass  实际 pass
  ✅ verify_runtime    期望 pass  实际 pass

【2】hello-fake —— 看起来正常，其实三个都是假的
  ✅ verify_build      期望 fail  实际 fail
  ✅ verify_tests      期望 fail  实际 fail
  ✅ verify_runtime    期望 fail  实际 fail
```

`examples/hello-fake/` 是刻意构造的：它**看起来**是个正常小项目（有 tests/ 目录、
有 typecheck 脚本、有三条 npm 脚本），但三个检查全都是假的：

| 坑 | 表面现象 | 真实情况 |
|---|---|---|
| 类型错误 | 服务照样能跑起来，不报任何错 | `const n: number = name` 是 TS2322；类型在运行期被剥离，所以**只跑服务永远发现不了** |
| 零测试 | `npm test` 退出码 **0** | test 脚本指向一个立刻 `exit(0)` 的空文件，一条断言都没执行 |
| 入口不自启 | 进程退出码 **0**（0 = 成功） | 只导出了 `createApp`，顶层从不 `listen()`，从未监听任何端口 |

这三个坑的共同点：**它们都表现为「成功」**。只看退出码、只看有没有报错、只看文件在不在，
全都发现不了。这就是这个 MCP 存在的理由。

演示总共 21 项断言，还覆盖了另外四个工具的失败形态：

- `verify_imports`：编造一个 `./does-not-exist.ts`，并放一条**注释掉的**假导入 ——
  只报真的那条，注释里的不误报
- `verify_baseline`：先 `record` 基线，再用「删掉 typecheck 脚本」的副本去 `check` —— 抓出基准被改动
- `verify_exports`：`import { readJson } from 'node:fs'` —— 只报这个不存在的，
  存在的 `writeFileSync` 与 `import type` 都不误报
- `verify_deps`：`loadsh`（疑似 typo）+ `Left-Pad`（非法包名）—— 三条一次全抓到

---

## 安装与接入

需要 **Node.js ≥ 24**（用原生类型剥离直接跑 TypeScript，不需要构建步骤）。

```bash
git clone https://github.com/liezhuren/agentforge
cd agentforge
npm install          # 只有一个依赖：官方 MCP SDK
npm test             # 自检（会真的起一个 HTTP 服务再杀掉）
```

> ⚠️ 目录名是历史遗留：这个仓库原来是一个多智能体编程系统，现在只保留它的
> 确定性校验部分。仓库名没改，是为了不破坏已有链接。

### 接入 DSH

在 profile 的 `cordis.patch.yml` 里加一条：

```yaml
- id: mcp-anchor
  name: "@deepseek-ai/dsh-mcp-client"
  config:
    serverName: anchor
    transport: stdio
    command: 'C:\Program Files\nodejs\node.exe'
    args: ['<仓库绝对路径>/src/server.ts']
```

工具会以 `mcp__anchor__verify_build` 这样的名字出现。DSH 支持热插拔配置，**改完不用重启**。

### 接入其他客户端（Claude Code / Cursor / Codex）

任何支持 stdio MCP 的客户端都可以，命令是：

```
node <仓库绝对路径>/src/server.ts
```

---

## 结果长什么样

返回的是一份结构化结果，人可以直接读，机器可以直接用：

```
✅ build: PASS — "typecheck" 执行成功（来自 package.json 有 typecheck 脚本）

执行的命令：npm run typecheck
退出码：0　耗时：1173ms

⚠️ 这个结果**不能**证明：
  - 编译通过不代表运行时行为正确（类型正确 ≠ 逻辑正确）
  - 编译通过不代表需求已实现（只证明语法与类型自洽）
  - 编译通过不代表测试通过
```

失败时是这样：

```
❌ build: FAIL — "typecheck" 检出 2 个问题

执行的命令：npm run typecheck
退出码：1

发现：
  - [fail] TS2322 src/a.ts:3
    Type 'string' is not assignable to type 'number'.
  - [fail] TS1005 src/b.ts:10
    ';' expected.
```

---

## 三条设计原则

### 1. 三态，不是两态：`pass` / `fail` / **`skipped`**

**跑不起来 ≠ 通过。**

项目没声明测试命令、没声明健康检查地址、命令依赖没装 —— 这些都属于「没得查」，
一律返回 `skipped`，并附上 `ok: false` 与 `skippedBecause`（缺什么、怎么补）。

这是整个设计里最重要的一条。把「不知道」静默变成「没问题」是所有假绿灯的源头。

### 2. 不猜

- 不猜端口（猜错会探到别人的服务，给出假通过）
- 不猜健康检查路径
- 不猜用哪个命令编译

**做什么必须由项目自己声明**（package.json 脚本 / `agentforge.healthUrl`），
或者由调用方显式传入。没有声明就诚实地说「没得查」。

### 3. 每个结果都声明「它不能证明什么」

`doesNotProve` 是必填字段，不是装饰。

因为「编译通过了」极易被读成「需求做完了」，而这个推理根本不成立 ——
编译只证明语法与类型自洽。调用方是 AI 的时候，这个区别尤其重要：
给它一个 `pass`，它会把「某个检查过了」当成「事情成了」。

---

## 已知边界

- **只读**：不修改被检查的项目。唯一写盘的地方是系统临时目录里的输出捕获文件。
- **会执行项目自己的脚本**：`verify_*` 跑的是 `package.json` 里的命令。
  也就是说它信任你说的那些命令 —— 别拿它去检查来路不明的仓库。
- **`verify_runtime` 需要显式地址**：没有 `healthUrl` 就跳过，不猜端口。
- **`verify_runtime` 会真的起进程**：默认 25 秒就绪超时，超时/失败都会杀掉整个进程树。
- **测试计数靠解析**：认不出的框架会给出 `counts-unparsed` 警告（按项目自己的退出码判定通过，
  但明确标注「无法排除零用例通过」）。

## 后续

七个检查覆盖了「能不能跑」的主要方面。还没做的、以及刻意没做的：

- **契约一致性**：需要项目自己声明一份 OpenAPI / JSON Schema 契约。
  普通项目没有这东西，所以没做 —— 加一个「必须配契约才能用」的检查是过度设计。
- **依赖版本冲突**：目前只查「包名存在吗」，不查「这个版本能装上吗」（peer 冲突、平台限制）。
  那需要真的跑一次 `npm install --dry-run`，成本和不确定性都高得多。
- **`verify_exports` 的三方包部分是文本扫描**：用了 `export *` 的包一律跳过（宁可漏报，
  也不要在正常项目上制造假失败）。要做准需要 TypeScript 编译器 API，那是另一个量级的工作。

## 来源

`src/anchors/` 里的检查逻辑来自原先的 AgentForge —— 一个多智能体编程系统，
经 13 轮真实运行验证过的那部分。

那套系统的编排层被证明会把「谁来做」和「做没做对」混成一条链路，
但它里面的确定性校验一直没有骗过人 —— 所以只保留这一部分，改造成独立工具。
七个检查里最核心的三条（编译、测试、运行时）就是从那里来的：
「退出码 0 但零用例」「进程退出码 0 但没监听」「编译过了但其实过不去」
这三种假绿灯，都是在那个项目里被真实踩到的。

### 原项目的两份记录

那 13 轮里攒下的东西公开了两份：

| 文档 | 是什么 | 怎么读 |
|---|---|---|
| [17 条教训](docs/lessons.md) | 从真实运行里蒸馏出的规律 | **最值得看**。讲的是在验证回路里和 LLM 打交道的规律，基本与架构无关 |
| [踩坑记录](docs/pitfalls.md) | 2000 行的实现修正记录 | 环境陷阱与工程教训值得学；「再修一个缺陷就能好」的推论要打折 |

**`docs/lessons.md` 里最容易反复踩的几条：**

- **6.1** 约定没传达，失败却长得像「模型能力不足」——这条在那个项目里出现了五次
- **6.2** Mock 通过 ≠ 真实通过
- **6.4** 假绿灯的两种形态
- **6.9** 一个「看起来在检查」的清单，如果没被检查，它就只是措辞
- **6.11** 静默无效比明确拒绝更糟
- **6.16** 一个维度的比例低，先分清是「测不出」还是「真的没做到」

**`docs/pitfalls.md` 里和架构无关、换任何项目都成立的：**
Windows 上 `spawn('npm')` 直接 ENOENT 会让检查**静默**变成 SKIPPED、
UTF-8 BOM 让 `JSON.parse` 失败、注释里的端点骗过字符串匹配、
`SKIPPED` 在聚合层等价于 `PASS` —— 每一环单独看都对，合起来放行了未验证的交付。

⚠️ 两份文件都**写于架构被判定为错误之前**，所以里面所有「只要再修一个缺陷，
成功率就会上去」的推论都该打折看 —— 它们出现了很多次，从来没有兑现。
两份文件开头都有完整的阅读说明。

# flicoAgent

[English](README.md) | 中文

flicoAgent 是一个基于 NestJS 的应用框架内核，提供项目配置、页面与静态资源服务、业务模块自动发现，以及可选的 LLM、Agent、Skill、MCP、RAG 和会话记忆能力。前端采用 Vue 3、Vite 与 Element Plus。

本仓库包含框架源码和示例页面。框架也支持被业务工程作为 npm 包依赖；业务工程需按下文约定提供配置、页面和模块构建产物。

## 功能概览

- NestJS HTTP 服务，默认监听 `8080`（支持 `port` / `PORT` 环境变量与优雅停机）
- 基于 `_ENV` 或 `__ENV` 加载环境配置
- 自动加载业务工程 `dist/modules/**/*.module.js`、`dist/skills/**/*.skill.js` 和 `dist/agents/**/*.agent.js`
- Vue 3 + Vite 多页面构建及 Nunjucks 页面模板
- 可配置的 OpenAI 兼容 LLM（支持多模态输入、推理参数、任务级智能模型路由与预算降级、主备模型 Fallback 与熔断）、三层四维隔离缓存（模型响应 / 语义 / Embedding 缓存）、单次任务成本上限、Agent 结构化输出（`outputSchema`）、Embedding、MCP 协议与反向 MCP Server、RAG/Wiki、Guardrail/PII 脱敏、跨会话长期记忆（User Profile）、OpenTelemetry GenAI 可观测性与 Prometheus 指标
- 内置文件、MySQL、Redis 与 Qdrant 持久化存储实现，支持 Cron 定时任务与 HMAC 验签 Webhook 触发 Agent
- `flico-agent-eval` 离线回归评测，支持 LLM-as-a-Judge 语义打分、并发跑批、多方案 A/B 对比、基线回归 Diff 与 CI 退出码

## 从 GitHub 克隆并运行

需要 Node.js 22.22.3（仓库的 `.nvmrc` 指定版本）和 npm 10。

```bash
git clone https://github.com/flicoH/flicoAgent agent
cd agent
nvm install  # 使用 nvm 时执行，读取 .nvmrc
nvm use      # 已使用指定 Node.js 版本时可跳过两条 nvm 命令
npm ci
npm run build
node -e "require('./index').frontendBuild('production')"
node -e "require('./index').serverStart()"
```

`npm run build` 将后端编译到 `dist/`。前端构建生成 `app/public/dist/entry.dashboard.tpl` 和 `app/public/dist/prod/` 下的静态资源。这些文件需要在克隆后本地生成。

打开 [示例 Dashboard](http://localhost:8080/view/dashboard)，或在另一个终端执行：

```bash
curl --fail --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  http://localhost:8080/view/dashboard
```

返回 `200` 表示 Nest 已成功渲染页面模板。此检查无需数据库或模型密钥。Dashboard 的业务数据和功能仍依赖项目配置、业务数据及 API 验签。

### 前端开发模式

先执行 `npm run build`，再从仓库根目录分别在两个终端运行：

```bash
# 终端 1：Vite 开发服务，生成引用开发资源的模板
node -e "require('./index').frontendBuild('local')"

# 终端 2：Nest 服务
node -e "require('./index').serverStart()"
```

仍通过 `http://localhost:8080/view/dashboard` 打开页面，Vite 从 `http://127.0.0.1:9002` 提供开发资源。结束开发后，重新执行生产前端构建即可生成引用生产资源的模板。

## 作为业务工程依赖

如果此版本已发布到 npm，在业务工程中安装：

```bash
npm install @flicoh/agent
```

准备业务目录结构。框架在业务工程的 `process.cwd()` 下查找配置、静态页面、构建产物及数据目录：

```text
business-app/
├── config/
│   ├── config.default.js
│   ├── config.local.js       # 本地密钥；不要提交
│   ├── config.beta.js        # 可选
│   └── config.prod.js        # 可选
├── app/
│   ├── public/               # 页面模板与静态文件
│   └── pages/                # 业务 Vue/Vite 页面（可选）
├── src/
│   ├── modules/              # 业务 Nest 模块（可选）
│   ├── skills/               # Skill 定义（可选）
│   └── agents/               # Agent 定义（可选）
└── dist/                     # 业务代码的编译产物
    ├── modules/**/*.module.js
    ├── skills/**/*.skill.js
    └── agents/**/*.agent.js
```

从业务工程根目录启动。如果工程有 TypeScript 业务模块、Skill 或 Agent，先将其编译到上述 `dist/` 路径：

```bash
node -e "require('@flicoh/agent').serverStart()"
```

框架会扫描 `dist/modules/` 中的 Nest 模块，并扫描 Skill 与 Agent 定义；未提供这些目录时对应扩展能力为空。业务 Nest 模块需导出带有 Nest 模块元数据的模块类；Skill 和 Agent 文件需按其定义接口使用 `default export` 导出。Agent 可引用相对其编译后文件位置的 Prompt 模块。

若业务工程要构建前端资源，且其 Vite 配置可以使用本包提供的配置：

```bash
node -e "require('@flicoh/agent').frontendBuild('local')"       # 开发服务器
node -e "require('@flicoh/agent').frontendBuild('production')"  # 生产构建
```

## 配置

复制或创建 `config/config.default.js`。框架默认配置位于包内 `config/config.default.js`；业务工程可在自己的 `config/` 中覆盖。配置加载优先级由低到高为：框架默认配置、业务 `config.default.js`、当前环境配置、`serverStart(options)` 启动参数。`ai` 与 `agentConfig` 对象支持深度合并，其他顶层项按后层覆盖。TypeScript 工程可从 `@flicoh/agent` 或 `@flicoh/agent/nest` 导入 `BootstrapOptions`、`AiOptions`、`RagOptions`、`RagMode`、`VectorStore`、`ConfigService` 等配置与扩展契约。

环境选择：

| 环境变量 | 读取的业务配置 | 默认值 |
| --- | --- | --- |
| `_ENV` | `local` → `config.local.js`，`beta` → `config.beta.js`，`production` → `config.prod.js` | `local` |
| `__ENV` | 同上，仅在 `_ENV` 未设置时生效 | `local` |

环境配置文件位于运行目录的 `config/` 下，文件缺失时跳过该层。仓库里的 `config.bate.js` 为旧文件名，预发覆盖需使用 `config.beta.js`。

示例 `config/config.default.js`：

```js
module.exports = {
  name: 'my-business-app',
  // 可选：页面路由等业务配置
  apiSignVerify: {
    // 仅列出确认允许免验签的 API 路径
    whiteList: [],
  },
};
```

示例 `config/config.local.js`（不要把真实密钥提交到 Git）：

```js
module.exports = {
  ai: {
    llm: {
      default: 'qwen',
      models: {
        qwen: {
          provider: 'openai-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-plus',
          apiKey: process.env.DASHSCOPE_API_KEY,
        },
      },
    },
    embedding: {
      default: 'qwen-embedding',
      models: {
        'qwen-embedding': {
          provider: 'dashscope-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'text-embedding-v3',
          apiKey: process.env.DASHSCOPE_API_KEY,
        },
      },
    },
    // 使用相对业务工程根目录的可写数据目录
    store: {
      trace: 'data/trace',
      memory: 'data/memory',
      vector: 'data/vector.json',
    },
  },
};
```

LLM/Embedding 密钥仅在实际调用相应能力时必需。Embedding provider 支持 `dashscope-compatible` 和 `openai-compatible`；LLM 内置 provider 为 `openai-compatible`，并支持在全局 `ai.llm`、单模型及 `AgentDefinition` 三层配置 `temperature`、`maxTokens`、`topP`、`timeoutMs`、`fallbacks` 与 `circuitBreaker`（详见 [LLM 推理参数、主备 Fallback 与熔断](docs/agent-operations.md#llm-推理参数主备-fallback-与熔断)）。`ai.mcp` 默认关闭；如需使用 MCP，请配置服务器并启用。业务配置还可通过 `require('@flicoh/agent').serverStart({ name: 'my-app' })` 传入启动选项。

## 页面与接口

- Nest HTTP 服务监听 `8080`。
- 页面控制器通过 `/view/:page` 查找业务工程 `app/public/dist/entry.:page.tpl` 模板。
- 静态资源从业务工程 `app/public/` 提供。
- 内置项目 API 路径包括 `/api/project`、`/api/project/list` 和 `/api/project/model_list`。
- 项目及业务 API 沿用 `s_sign` 与 `s_t`。`apiSignVerify.whiteList` 可配置业务 API 免签路径。
- AI API 使用独立授权，接口契约见 [OpenAPI](docs/openapi.json)。运行管理、知识库、审批、委派和 CI 接入见 [Agent 运维能力接入](docs/agent-operations.md)。

页面模板和业务路由的具体数据依赖业务工程配置及产物；单独克隆本框架不会自带业务项目数据或数据库内容。

### 接入 AI API

浏览器继续使用现有签名头。业务工程配置 `ai.access.authorize(request)`，由回调验证真实登录会话，并返回 `{ scope, agents?, skills?, ragRead?, ingest? }`。`scope` 由服务端生成，用于隔离会话与 Trace。可用 `agents` 限制可运行的 Agent，用 `skills` 限制可直调的 Skill。回调返回 `null` 时请求被拒绝。

服务间调用在服务端配置 `ai.access.keys.<keyId>`，值为 `{ secret, scope?, agents?, skills?, ragRead?, ingest? }`。客户端发送以下请求头。

| 请求头 | 值 |
| --- | --- |
| `x-agent-key-id` | 调用方 key ID |
| `x-agent-nonce` | 每个请求唯一的随机值，例如 UUID |
| `s_t` | 13 位 Unix 毫秒时间戳 |
| `s_sign` | 下述消息的 HMAC-SHA256 十六进制值 |

待签名消息由 key ID、大写 HTTP 方法、请求路径及原始查询串、`s_t`、nonce、原始请求体的 SHA-256 十六进制值依次以换行连接。空正文按空字节串计算摘要。签名允许 5 分钟时钟偏差，nonce 在单个进程内防重放。多实例部署可在网关统一校验 nonce。

历史 HTTP 会话和 Trace 缺少授权归属，需要由业务按明确的归属迁移。Trace 存储记录增加 `scope`。会话存储键为 `scope-` 加 `JSON.stringify([scope, threadId])` 的 SHA-256 十六进制值。

### SSE 和存储

- Agent 流发送 `start`、`step`、`delta`，成功时以 `done` 收尾。收到 `delta_reset` 时清空当前回答的临时文本，继续保留步骤。Chat 流发送 `delta` 与 `done`（主备切备中途失败时同样发送 `delta_reset`）。响应开始后的失败以 `error` 事件返回，连接空闲时会发送心跳。
- Skill 与 Tool 的 `inputSchema` 在执行前校验。`ai.tools.serviceInvoke` 以服务名为键，以开放的方法名数组为值。例如 `{ ProjectService: ['getProjectDetail'] }`。
- `ai.store.trace` 支持 `file`（默认）、`mysql`、`redis` 或 `use` 工厂，`ai.store.memory` 支持 `file`（默认）、`mysql`、`postgres`/`pgsql`、`redis` 或 `use` 工厂（MySQL/PG 还支持传独立 `connection` 与业务主库分离），`ai.store.vector` 支持 `file`、`mysql`、`qdrant` 或 `use` 工厂；`ai.access.nonceStore` 支持 `memory`（默认）、`mysql`、`redis` 跨实例防重放。详细接入见 [多实例生产存储与分布式防重放](docs/agent-operations.md#多实例生产存储与分布式防重放)。
- 知识库提供文档列表、删除索引、重建、检索预览、Wiki 主题页读取和切片定位。原文可来自文件目录或 MySQL，向量索引支持文件、MySQL 和 Qdrant。检索支持原文 RAG、LLM Wiki 和混合模式（`ai.rag.mode`）。连接配置和引用定位见 [RAG 知识库](docs/agent-operations.md#rag-知识库)。

## npm 脚本

| 命令 | 说明 |
| --- | --- |
| `npm run build` | 编译 Nest/TypeScript 代码至 `dist/` |
| `npm run build:watch` | 监听模式编译 |
| `npm run eval -- --help` | 查看离线评测命令（先执行 `npm run build`） |
| `npm test` | 运行 Mocha 测试（测试脚本使用 `__ENV=local`） |
| `npm run lint` | 对 JS/Vue 文件执行 ESLint |

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `app/main.ts`、`app/app.module.ts` | Nest 启动与模块装配 |
| `app/modules/` | 内置项目、页面与回退路由模块 |
| `app/ai/` | AI Runtime、LLM、Embedding、RAG、MCP、Skill、Agent 与存储接口 |
| `app/pages/` | 框架 Vue 页面与组件 |
| `app/public/` | 框架公共资源及模板 |
| `app/vite/` | Vite 多页面构建配置 |
| `config/` | 框架默认配置及环境配置 |
| `model/` | 模型入口 |
| `test/` | Nest 和 AI 单元/集成测试 |
| |

### Token 用量

Agent 同步结果、SSE 的 `done` 和 Trace 记录均可返回 `usage`，包含 `inputTokens`、`outputTokens`、`totalTokens`。每轮模型调用只记录一次，即使该轮请求多个工具。Trace 的规划步骤可查看单轮用量，`usage: null` 表示该轮未上报。自定义 Provider 可通过 `LlmChatResult.usage` 上报用量。

用 `GET /api/ai/trace/{runId}/usage` 查询单次运行的消耗，返回 `{ success: true, data: { runId, usage } }`。合计只包含模型实际报告的用量。没有已上报数据时，查询接口返回 `usage: null`，包括加入统计之前的运行。

### Agent 循环模式

在业务工程的 `app/agents/*.agent.ts` 中通过 `AgentDefinition.mode` 选择运行模式。省略 `mode` 时默认使用 `react`。

```ts
import type { AgentDefinition } from '@flicoh/agent';

export default {
  name: 'report-reviewer',
  mode: 'reflection',
  maxReflectionRevisions: 1,
  skills: [],
  tools: [],
} satisfies AgentDefinition;
```

| `mode` | 执行流程 |
| --- | --- |
| `react` | 逐轮选择工具、观察结果，直到模型给出最终答案 |
| `plan-and-execute` | 生成有序的 JSON 步骤列表。依次执行每一步，最后汇总步骤结果 |
| `reflection` | 先生成草稿，再审阅。需要修改时按反馈修订，然后重新审阅 |

`maxReflectionRevisions` 默认是 `1`，设为 `0` 时只审阅一次。若审阅未通过且已达到修订上限，返回最后一份草稿，审阅步骤记录 `REFLECTION_LIMIT`。Plan-and-Execute 在本次运行中按初次生成的步骤执行。独立的规划、审阅和汇总阶段没有工具执行权限。

所有模型阶段均计入 `ai.runtime.maxIterations`，有委派时还计入运行树共享模型预算。Reflection 若要完成一次修订并再次审阅，至少需要四次模型调用，工具调用可能增加所需轮次。子 Agent 使用自己的 `mode`。同步和 SSE 接口仍按 Agent 名称发起运行，可以使用 `GET /api/ai/agent/graph?mode=reflection` 查看指定模式的拓扑。

### 结构化输出（`outputSchema`）

在 `AgentDefinition` 中声明 `outputSchema`（JSON Schema）与可选 `maxOutputRetries`（默认 `2`）后，框架会在提示词中自动注入结构约束、使用 `ajv` 严格校验最终输出 JSON，并在格式不合法时自动触发有限次纠错重试。校验通过后，同步接口、SSE `done` 与 Trace 会同时返回规范化的 JSON 字符串 `output` 与可直接消费的 `structuredOutput`；超出重试上限时在终态步骤记录 `INVALID_STRUCTURED_OUTPUT`。完整示例见 [Agent 结构化输出](docs/agent-operations.md#agent-结构化输出outputschema)。

### 并行工具调用与内置通用工具包

- **同轮受控并发**：单轮多 `tool_calls`（含多子 Agent 委派）默认以 `toolConcurrency: 4` 并发执行（支持全局 `ai.runtime.toolConcurrency` 与 Agent 级覆盖），在审批点自动设立并发屏障并严格按原始顺序回写结果与步骤。
- **统一超时与截断**：所有 Skill/Tool/MCP 调用默认受 `ai.tools.timeoutMs`（30s，超时返回 `TOOL_TIMEOUT`）与 `ai.tools.maxOutputChars`（16,000 字符，超限截断并标注 `truncated: true`）保护，支持能力级覆盖。
- **内置工具包**：除 `retrieve` 与 `service-invoke` 外，新增受控 HTTP（`http-request`，域名/方法白名单 + 防 SSRF + 重定向复检）、只读 SQL（`sql-query`，单语句只读校验 + 表级 ACL + 行数上限）与零 `eval` 数学公式计算器（`calculator`）。详见 [并行工具调用、超时截断与内置通用工具包](docs/agent-operations.md#并行工具调用超时截断与内置通用工具包)。

### 记忆预算裁剪、自动摘要压缩与线程管理

- **Token 预算与摘要压缩**：在 `ai.store.memory`（或 `ai.memory`）中配置 `maxContextTokens` 与 `summarization: { enabled: true }` 后，框架会在构造上下文时按中英文混合 Token 预算裁剪，并在超长会话时自动将早期对话增量压缩为持久化 `summary`（下轮自动前置注入系统摘要，失败时优雅降级），保留早期约束不丢失。
- **线程管理 API**：提供 `GET /api/ai/threads`、`GET /api/ai/threads/:threadId`、`PATCH /api/ai/threads/:threadId`、`POST /api/ai/threads/:threadId/clear` 与 `DELETE /api/ai/threads/:threadId`，全部按 `scope` 与 `access.agents` 严格隔离并支持 File / MySQL / PostgreSQL（`postgres`/`pgsql`）/ Redis 存储驱动（PostgreSQL 建表脚本见 [docs/ai-store-postgres.sql](docs/ai-store-postgres.sql)）。详见 [Token 预算裁剪、历史摘要压缩与线程管理](docs/agent-operations.md#token-预算裁剪历史摘要压缩与线程管理)。

### RAG 结构感知切分、Reranker 与元数据 ACL 过滤

- **Markdown 结构切分与 Frontmatter**：支持 `ai.rag.chunk.strategy: 'markdown'` 按标题/段落切分并保护代码块与表格完整，自动记录 `meta.headingPath` 并提取文档 YAML Frontmatter 元数据（同时透传至 Wiki 章节）。
- **可插拔 Reranker**：支持配置 `ai.rag.rerank`（内置零依赖中英文 `lexical` 重排、兼容 Cohere/Jina/TEI/DashScope 的 `http` `/rerank` 重排或 `use` 自定义实现），支持粗排扩召回、`minScore` 阈值与故障优雅降级。
- **前置 TopK 元数据 ACL 过滤**：支持全局 `ai.rag.acl.enforceScope`、调用方 `AgentRunAccess.ragFilter`、`AgentDefinition.ragFilter` 与 `POST /api/ai/rag/preview` 的 `filter` 按逻辑 AND 交集叠加，File / MySQL / Qdrant 三驱动均在 TopK 前过滤，彻底防止跨租户越权召回。详见 [RAG 结构感知切分、Reranker 与元数据 ACL 过滤](docs/agent-operations.md#rag-结构感知切分reranker-与元数据-acl-过滤)。

### RAG 多格式解析、增量入库与智能打标体系

- **零依赖多格式解析**：内置纯 Node.js 解析器，直接支持 `.pdf`（FlateDecode + ToUnicode CMap + `/Info`）、`.docx`（标题/段落/表格转 Markdown + `core.xml`）、`.xlsx`（多 Sheet 转 Markdown 表格 + 共享字符串）、`.csv`/`.tsv`、`.html`/`.htm` 以及 `.md`/`.txt`/`.json`；内置 ZIP 炸弹与路径穿越防护，并支持通过 `ai.rag.parsers` 挂载自定义解析器（如 OCR）。
- **单文档增量入库与异步重建**：新增 `POST /api/ai/rag/documents`（支持文本与 Base64 二进制上传、单文档原子替换与可选落盘）及 `POST /api/ai/rag/rebuild/async` + `GET /api/ai/rag/rebuild/jobs/:jobId`（`202` 异步重建与阶段/百分比进度查询）。
- **规则打标器 + LLM 入库自动打标签**：支持在 `ai.rag.tagging` 中配置确定性 `rules`（按路径前缀/格式/关键词/正则/标题/元数据在文档或切片级打标）与 `llm`（入库阶段自动提取文档级/分批切片级标签，支持 `taxonomy` 词表与严格模式、异常自动降级），并在 `meta.tagSources` 精确追踪标签来源（`frontmatter`/`parser`/`rule`/`llm`/`manual`）。
- **API 与 AI Studio 在线打标**：提供 `PATCH /api/ai/rag/documents/tags`、`PATCH /api/ai/rag/chunks/tags`（原地改标免重算向量）、`POST /api/ai/rag/tags/auto`（在线规则/LLM 打标 + `dryRun` 试跑预览）、`GET /api/ai/rag/chunks`、`GET /api/ai/rag/tags` 与 `GET /api/ai/rag/tagging/rules`；AI Studio `/view/ai-studio/rag` 已内置多格式上传弹窗、异步重建进度条、文档/切片在线打标抽屉与「标签与打标规则」管理页。

### 完整 MCP 协议与反向 MCP Server

- **完整客户端协议**：`McpClient` 在 `tools/list`、`tools/call` 基础上完整支持 `resources/list`、`resources/templates/list`、`resources/read`、`prompts/list`、`prompts/get`、`ping`、`onNotification` 与 cursor 分页；内置 `mcp-resource` 与 `mcp-prompt` 工具供 Agent 在编排中直接消费外部资源与提示词。
- **自动重连与会话恢复**：`ai.mcp.servers[].reconnect` 支持 stdio 子进程意外退出后的指数退避自动拉起与请求前并发去重恢复，以及 Streamable HTTP 遇到 `404` 会话过期时的自动重新握手与单次重试；支持 `optional: true` 启动容错降级。
- **客户端观测与运维 API**：新增 `GET /api/ai/mcp/servers`、`POST /api/ai/mcp/servers/:name/ping`、`POST /api/ai/mcp/servers/:name/reconnect`、`GET /api/ai/mcp/resources`、`POST /api/ai/mcp/resources/read`、`GET /api/ai/mcp/prompts`、`POST /api/ai/mcp/prompts/get`。
- **反向 MCP Server（HTTP + Stdio）**：开启 `ai.mcp.server.enabled: true` 后，框架自动将业务 Skill、Agent（排除 `delegationOnly` 与未授权项）、RAG/Wiki 资源、Trace 资源与提示词暴露为标准 MCP `2025-03-26` 服务端：
  - **Streamable HTTP**：`POST /api/ai/mcp` 与 `DELETE /api/ai/mcp`，支持绑定 `scope` 的 `mcp-session-id`、HMAC 签名、业务 Session 以及面向标准 MCP 客户端的 `ai.mcp.server.tokens`（`Authorization: Bearer <token>` / `x-mcp-token`）；
  - **Stdio CLI**：内置 `npx flico-mcp-server [--scope <scope>] [--agents <a,b>] [--skills <s1,s2>] [--rag-read] [--no-client-mcp]`，启动日志自动重定向至 `stderr`，可直接被 Cursor / Claude Desktop / `McpClient` 拉起。

### 输出护栏、PII 脱敏、自动算费与租户配额限流

- **全链路护栏与 PII 自动脱敏**：支持在 `ai.guardrail` 中配置 `output`、`toolOutput`、`toolInput` 阶段拦截/打码，以及 `pii` 自动脱敏（手机号、身份证、邮箱、Luhn 校验银行卡、API Key/Bearer/私钥与自定义规则）；开启输出护栏/脱敏时 SSE 流式自动缓冲防泄漏。
- **模型单价自动算费**：配置 `ai.llm.models.<name>.pricing` 后按实际命中的模型自动折算每步费用（兼容主备模型切换），并在 `RunResult.cost`、`Trace`、`/trace/:runId/usage` 与 `/chat` 返回。
- **租户限流与日预算配额**：通过 `ai.quota`（支持 `default`/`scopes`/`keys`/`agents` 与 Memory/Redis 计数后端）按 QPS/RPM 与日 Token/费用预算拦截超限请求（HTTP `429` + `Retry-After`），并提供 `GET /api/ai/quota` 查询余量。详见 [输出护栏、PII 脱敏、模型算费与租户配额限流](docs/agent-operations.md#输出护栏pii-脱敏模型算费与租户配额限流)。

### 模型智能路由、三层隔离缓存与单次任务成本上限

> **可选能力（默认关闭）**：智能路由、三层缓存与单次任务成本上限均为按需启用能力，不配置时可完全不使用：
> - **不使用智能路由**：省略 `ai.llm.routing`（或显式配置 `routing: { strategy: 'ordered', budget: { enabled: false } }`），框架严格按原有 `ai.llm.default -> fallbacks` 顺序调用模型，不执行任务自动分类与预算降级；
> - **不使用缓存**：省略 `ai.cache`（或显式配置 `cache: { enabled: false }`），也可仅关闭其中某层（如 `semantic: { enabled: false }`），单次请求还可通过 `noCache: true` 跳过缓存；
> - **不使用单次任务成本上限**：省略 `ai.runtime.maxCostPerTask` / `maxTokensPerTask`（以及配额、Agent 定义和请求中的 `maxCost` / `maxTokens`），不做单次任务费用拦截。

- **任务级智能路由（`ai.llm.routing.strategy: 'smart'`）**：自动识别或显式指定 `taskType`，结合模型 `capabilities`、`contextWindow` 与 `pricing` 选模，并支持通过 `ai.llm.routing.tasks` 显式覆盖：

  | 任务类型 (`taskType`) | 默认路由策略 |
  |---|---|
  | 简单问答 (`simple_qa`) | 低成本兼容模型（`tier: 'economy'` / 最低预估费用） |
  | 复杂推理 (`complex_reasoning`) | 高能力推理模型（`capabilities.reasoning` / `tier: 'reasoning'`） |
  | 图片分析 (`image_analysis`) | 多模态模型（`capabilities.multimodal: true`） |
  | 知识库摘要 (`kb_summary`) | 低成本长上下文模型（`capabilities.longContext: true` 或大 `contextWindow` 中最低成本） |
  | 数据提取 (`data_extraction`) | 结构化输出能力较强的模型（`capabilities.structuredOutput`） |
  | 预算接近上限 (`ai.llm.routing.budget`) | 按使用率阈值触发 `downgrade` / `warn` / `downgrade_and_warn` / `block`，降级时保留多模态/工具兼容约束 |

- **三层强隔离缓存（`ai.cache`）**：支持 **模型响应缓存 (`response`)**、**语义缓存 (`semantic`)** 与 **Embedding 缓存 (`embedding`)**，后端支持内存 LRU 与 Redis；全部三层强制按 **租户 (`scope`) × 权限指纹（角色/部门/白名单/`ragFilter`）× 模型版本 (`version || model`) × 知识库版本（文档入库/删除/重建/打标自动刷新）** 四维隔离，并提供 `GET /api/ai/cache/stats` 与 `POST /api/ai/cache/invalidate` 管理员接口。
- **单次任务成本上限**：支持在 `ai.runtime.maxCostPerTask` / `maxTokensPerTask`、`ai.quota`、`defineAgent()` 与请求参数 `maxCost` / `maxTokens` 中分层声明（取最严格值，请求仅可收紧不可放宽）；每轮调用前校验预算并动态裁剪 `maxTokens`，跨多轮迭代、审批恢复与委派子运行树共享累计消耗，超限时立即拦截并返回 HTTP `429`（`TASK_COST_LIMIT_EXCEEDED`）。

```js
// config/config.local.js 完整配置示例（也可用于 config.default.js / serverStart({ ai }) / AppModule.register({ ai })）
module.exports = {
  ai: {
    // 1. 模型池、能力声明、单价、版本与智能路由
    llm: {
      default: 'standard',
      fallbacks: ['cheap', 'reasoning', 'vision', 'longctx_cheap', 'structured'],

      routing: {
        strategy: 'smart',                       // 'ordered' | 'cost' | 'latency' | 'balanced' | 'smart'
        autoClassify: true,                      // 自动识别任务类型（默认 smart 策略下为 true）
        // pool: ['cheap', 'standard', 'reasoning', 'vision', 'longctx_cheap', 'structured'], // 可选：限制候选池

        // 可选：按任务类型显式覆盖优先模型（不填则按能力+成本自动匹配）
        tasks: {
          simple_qa: { models: ['cheap'], strategy: 'cost' },
          complex_reasoning: { models: ['reasoning'] },
          image_analysis: { models: ['vision'] },
          kb_summary: { models: ['longctx_cheap'], minContextWindow: 64000 },
          data_extraction: { models: ['structured'] },
        },

        // 可选：自动分类阈值调优
        simpleMaxTokens: 300,
        complexMinTokens: 1200,
        kbSummaryMinTokens: 600,
        longContextMinWindow: 32768,

        // 预算接近上限策略（联动日配额与单次任务成本上限）
        budget: {
          enabled: true,
          warningThresholdRatio: 0.8,            // 预算使用率 >= 80% 触发
          action: 'downgrade_and_warn',          // 'downgrade' | 'warn' | 'downgrade_and_warn' | 'block'
          downgradeModels: ['cheap'],            // 可选：降级目标模型（缺省自动选最低成本兼容模型）
          allowDowngradeOnExplicitModel: false,  // 调用方显式指定 model 时是否强制降级
        },
      },

      models: {
        cheap: {
          provider: 'openai-compatible',
          baseURL: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          version: '2025-05',                    // 模型版本（用于缓存隔离，缺省回退至 model）
          apiKey: process.env.DEEPSEEK_API_KEY,
          contextWindow: 64000,
          pricing: { inputPerMillion: 0.27, outputPerMillion: 1.1, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, tier: 'economy' },
        },
        reasoning: {
          provider: 'openai-compatible',
          baseURL: 'https://api.deepseek.com/v1',
          model: 'deepseek-reasoner',
          version: '2025-05',
          apiKey: process.env.DEEPSEEK_API_KEY,
          contextWindow: 64000,
          pricing: { inputPerMillion: 0.55, outputPerMillion: 2.19, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, reasoning: 'high', tier: 'reasoning' },
        },
        vision: {
          provider: 'openai-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-vl-max',
          version: '2025-04',
          apiKey: process.env.DASHSCOPE_API_KEY,
          contextWindow: 32000,
          pricing: { inputPerMillion: 1.6, outputPerMillion: 4.0, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: true, tier: 'standard' },
        },
        longctx_cheap: {
          provider: 'openai-compatible',
          baseURL: 'https://api.moonshot.cn/v1',
          model: 'kimi-k2.6',
          version: '2025-06',
          apiKey: process.env.MOONSHOT_API_KEY,
          contextWindow: 128000,
          pricing: { inputPerMillion: 0.3, outputPerMillion: 0.6, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, longContext: true, tier: 'economy' },
        },
        structured: {
          provider: 'openai-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-plus',
          version: '2025-04',
          apiKey: process.env.DASHSCOPE_API_KEY,
          contextWindow: 64000,
          pricing: { inputPerMillion: 0.8, outputPerMillion: 2.0, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, structuredOutput: 'high', tier: 'standard' },
        },
        standard: {
          provider: 'openai-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-plus',
          version: '2025-04',
          apiKey: process.env.DASHSCOPE_API_KEY,
          contextWindow: 64000,
          pricing: { inputPerMillion: 0.8, outputPerMillion: 2.0, currency: 'USD' },
          capabilities: { toolCalling: true, multimodal: false, tier: 'standard' },
        },
      },
    },

    // 2. Embedding 模型配置（声明 version 可与 Embedding 缓存联动隔离）
    embedding: {
      default: 'text-embedding-v3',
      models: {
        'text-embedding-v3': {
          provider: 'dashscope-compatible',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'text-embedding-v3',
          version: 'v3',
          apiKey: process.env.DASHSCOPE_API_KEY,
        },
      },
    },

    // 3. 三层缓存配置（自动按 租户 × 权限 × 模型版本 × 知识库版本 隔离）
    cache: {
      enabled: true,
      store: {
        driver: 'memory',                        // 单机 'memory'（LRU+TTL）；多副本可改为 'redis' 并传入 client
        // driver: 'redis',
        // prefix: 'flico',
        // client: redisClient,
      },
      response: {
        enabled: true,
        ttlMs: 300_000,                          // 5 分钟
        maxEntries: 1000,
        maxTemperature: 0.2,                     // 仅缓存低温度确定性请求
        cacheToolCalls: false,                   // 默认不缓存包含 tool_calls 的规划响应
      },
      semantic: {
        enabled: true,
        ttlMs: 300_000,
        maxEntries: 1000,
        maxEntriesPerPartition: 200,             // 单隔离分区最大条目数
        similarityThreshold: 0.92,               // 余弦相似度命中阈值
        maxTemperature: 0.2,
        // embeddingModel: 'text-embedding-v3',  // 缺省复用 ai.embedding.default
        fallbackLocalEmbedding: true,            // 未配置外部 Embedding 时自动回退本地 N-gram 向量
      },
      embedding: {
        enabled: true,
        ttlMs: 3_600_000,                        // 1 小时
        maxEntries: 10000,
      },
    },

    // 4. 单次任务成本上限（全局默认）
    runtime: {
      maxIterations: 5,
      maxCostPerTask: 0.5,                       // 单次运行/对话最大费用（货币与模型 pricing 一致）
      maxTokensPerTask: 50000,                   // 可选：单次任务最大 Token 上限
      taskBudgetWarningRatio: 0.8,               // 达到 80% 时触发降级或预警
      taskBudgetNearLimitAction: 'downgrade_and_warn',
    },

    // 5. 租户 / 密钥 / Agent 级日配额与单次任务上限覆盖（可选）
    quota: {
      enabled: true,
      budgetMode: 'hard',                        // 'soft' | 'hard'
      default: {
        dailyCost: 20,
        dailyTokens: 1_000_000,
        maxCostPerTask: 0.5,
      },
      scopes: {
        'tenant-vip': { dailyCost: 200, maxCostPerTask: 2.0 },
      },
      agents: {
        'deep-analyst': { maxCostPerTask: 1.5 },
      },
    },
  },
};
```

### 内置前端 Agent Studio 工作台（`/view/ai-studio`）

- 复用现有 Vue 3 + Vite 8 + Element Plus + Pinia + ECharts + Vue Flow 技术栈，执行 `frontendBuild('production')`（或 `frontendBuild('local')`）后即可访问 `/view/ai-studio`。
- [运行可靠性、模型路由与调试](docs/runtime-quality.md) 支持模型并发上限、按成本和延迟选模、执行回放、断点定位、在线规则评测与用户评分。
- 提供七个模块，包含 [可视化工作流](docs/visual-workflows.md)（拖拽编排、断点调试、版本发布与回滚）、**Playground**（线程管理、SSE 流式对话、多模态图片/文档附件上传、步骤时间线、防 XSS `[cite:...]` 引用溯源、内联审批与跨会话用户长期记忆 User Profile 抽屉）、**Runs / Graph / Approval**（待审批队列、运行历史、ECharts 状态图拓扑与委派调用树）、**RAG / Wiki**（带 Metadata ACL 的检索调试、索引重建与 LLM Wiki 浏览）、**Analytics**（Token/耗时/状态分布图表、配额进度条、E13 OpenTelemetry GenAI Spans/分位延迟/Prometheus 指标与脱敏运行时配置）、**Triggers**（E14 Cron 定时任务、Webhook HMAC 回调管理与执行审计）以及 **Access**（双模式多用户与多租户配置台：模式 A API Key 管理/轮换 + 模式 B 业务账号/角色/部门绑定 + 租户配额策略 + 权限模拟器）。详见 [内置前端 Agent Studio 工作台](docs/agent-operations.md#内置前端-agent-studio-工作台viewai-studio)。

### 多租户与多用户注册（双模式）

框架以 `scope` 作为租户隔离标识，支持三种注册与接入方式（修改实时生效，无需重启）：

1. **Agent Studio 工作台可视化注册（`/view/ai-studio/access`）**：
   - 在 **「租户（Scope）配额策略」** 新增租户 `scope`、总配额（QPS/RPM/日 Token/日费用）与强制 RAG ACL；
   - **模式 A（API Key）**：在 **「模式 A · API Key 管理」** 签发绑定到该 `scope` 的 `keyId`（一次性展示明文 `secret`，支持轮换与 AES-256-GCM 加密落盘）；
   - **模式 B（业务账号/角色/部门）**：在 **「模式 B · 业务账号 / 角色绑定」** 将 `user` / `role` / `department` 绑定到目标 `scope` 并配置权限与配额（按 `department → role → user` 合并）。
   - 本地未配置任何静态鉴权时，保持左下角鉴权模式为 **Session / 默认本地签名** 即可引导创建首个 `admin` 管理员 Key，创建后自动收紧为强制鉴权。
2. **管理员 HTTP API 程序化注册**（需 `admin: true` 凭据，适合业务系统开通/审批流自动调用）：
   - `POST /api/ai/access/scopes`（注册/更新租户策略）
   - `POST /api/ai/access/keys` / `POST /api/ai/access/keys/:keyId/rotate`（签发/轮换模式 A Key）
   - `POST /api/ai/access/bindings`（绑定模式 B 业务用户/角色/部门）
   - `POST /api/ai/access/preview`（模拟计算最终生效权限与配额）
3. **配置文件静态注册与业务身份对接**（`config/config.*.js`）：
   ```js
   module.exports = {
     ai: {
       access: {
         // 动态策略存储：支持 'file'（默认 data/access-policies.json）、'memory'、'mysql'、'redis' 或 use 工厂
         store: { driver: 'file' },
         // 可选：动态 API Key 落盘 AES-256-GCM 加密主密钥（也可通过环境变量 FLICO_ACCESS_ENCRYPTION_KEY 提供）
         encryptionKey: process.env.FLICO_ACCESS_ENCRYPTION_KEY,
         // 模式 A：静态管理员/租户 Key（管理台只读展示）
         keys: {
           admin: { secret: process.env.AI_ADMIN_SECRET, scope: 'platform', admin: true },
         },
         // 模式 B：对接现有业务系统登录态，框架自动匹配动态 user/role/department 绑定与双层配额
         resolveIdentity: async (req) => {
           const user = await verifyBusinessSession(req);
           if (!user) return null;
           return { userId: user.id, roles: user.roles, department: user.dept, scope: user.tenantId, admin: user.isAdmin };
         },
       },
     },
   };
   ```

详细说明见 [双模式多用户与多租户动态配置](docs/agent-operations.md#双模式多用户与多租户动态配置apiaiaccess)。

### 多 Agent 委派

在 Agent 声明中设置 `delegates` 后，可以通过保留工具 `agent-delegate` 调用列出的子 Agent。父执行步骤提供 `childRunId`，子 Trace 提供 `parentRunId`、`rootRunId` 和 `delegationDepth`。配置及离线测试步骤见 [Agent 委派接入示例](docs/agent-delegation.md)。

### OpenTelemetry（GenAI 规范）可观测性与聚合统计

- **GenAI Span 与 W3C Trace 串联**：在 `ai.observability` 中开启可观测性后，框架自动为每次 Agent 运行（`invoke_agent`）、模型规划（`chat`）、工具/技能执行（`execute_tool`）、RAG 检索（`retrieve`）、委派调用（`delegate_agent`）、护栏拦截、审批与模型切换生成符合 OpenTelemetry GenAI Semantic Conventions 的 Span；多 Agent 委派自动继承同一 `traceId` 并串联 `parentSpanId`。默认 `captureContent: false` 不采集正文，保护业务隐私。
- **OTLP/HTTP JSON 导出**：配置 `ai.observability.otlp.endpoint`（与可选 `headers`、`batchSize`、`flushIntervalMs`）即可零依赖批量推送标准 OTLP/HTTP JSON，直接对接 Langfuse、Arize Phoenix、Jaeger、Grafana Tempo 或 OpenTelemetry Collector；亦支持通过 `exporter` 接入自定义导出器。
- **实时聚合指标与 Prometheus 端点**：提供 `GET /api/ai/observability/metrics`（按 `scope` 隔离的运行状态、Token、估算费用、错误率与 p50/p95/p99 耗时）、`GET /api/ai/observability/prometheus`（标准 Prometheus 文本指标）、`GET /api/ai/observability/spans` 与 `POST /api/ai/observability/flush`（需 `admin`/`ingest` 权限）。

### 定时任务（Cron）与 Webhook 事件自动触发

- **Cron 定时调度**：在 `ai.triggers.cron` 中静态声明或通过管理 API 动态创建标准 5 段 Cron 表达式（支持 `*/n`、`a-b`、`a,b` 及 `@hourly`/`@daily`/`@weekly`/`@every_minute`），内置同分钟去重、最大并发防重叠（`maxConcurrentRuns`）与优雅停机定时器清理。
- **Webhook 外部事件接入**：配置 `ai.triggers.webhooks` 后通过 `POST /api/ai/triggers/webhooks/:id` 接入外部告警/工单/Git 事件，支持独立 HMAC-SHA256 验签（`x-webhook-signature` / `x-hub-signature-256` + `timingSafeEqual`）、防重放时间窗、`allowedEvents` 事件白名单、`{{payload.*}}` 模板插值与 `threadIdPath` 自动关联会话。
- **触发器运维 API**：提供 `GET /api/ai/triggers`（脱敏隐藏 `secret`）、`POST/DELETE /api/ai/triggers/cron`、`POST /api/ai/triggers/cron/:id/fire`、`POST/DELETE /api/ai/triggers/webhooks` 与 `GET /api/ai/triggers/executions` 执行审计查询。

### 多模态输入与跨会话长期记忆（User Profile）

- **多模态消息与附件解析**：`POST /api/ai/chat`、`/api/ai/chat/stream` 与 `/api/ai/agent/run*` 的用户输入除纯文本外，原生支持 `LlmContentPart[]`（`text`、`image_url`、`file`）以及 `{ text?, content?, attachments? }` 对象格式；自动拦截 `javascript:`/`file:` 等危险协议，自动复用内置多格式解析器提取 Base64 文档附件正文（PDF/DOCX/XLSX/CSV/HTML/MD/TXT），文本与附件正文均走护栏与 PII 脱敏，Checkpoint 持久化时自动压缩附件为紧凑占位摘要。
- **跨会话长期记忆（User Profile）**：开启 `ai.memory.longTerm.enabled: true` 后，框架按 `scope + userId` 强隔离持久化用户画像（内置 `file` / `memory` / `mysql` / `postgres`（`pgsql`） / `redis` 驱动，建表 DDL 见 [docs/ai-store-mysql.sql](docs/ai-store-mysql.sql) 与 [docs/ai-store-postgres.sql](docs/ai-store-postgres.sql)），支持运行前检索 Top-K 偏好/约束/画像注入系统提示词，以及运行完成后异步提取（`hybrid` 模式：优先 LLM 提取并支持启发式规则降级）、自动去重合并与 PII 脱敏落盘。
- **用户画像管理 API**：提供 `GET /api/ai/memory/profile`、`POST /api/ai/memory/profile/facts`、`DELETE /api/ai/memory/profile/facts/:factId`、`DELETE /api/ai/memory/profile` 与管理员接口 `GET /api/ai/memory/profiles`。
- **短期与长期记忆存储配置示例**（`config/config.*.js`，两类记忆可独立选型，MySQL/PostgreSQL 也可通过 `connection` 传入独立 Knex 实例与业务主库分离）：
  ```js
  module.exports = {
    // 使用 PostgreSQL 时在业务项目安装 `pg` 并执行 docs/ai-store-postgres.sql（MySQL 执行 docs/ai-store-mysql.sql）
    db: { client: 'pg', connection: process.env.PG_URL },
    ai: {
      store: {
        // 短期记忆（会话 Checkpoint）：driver 支持 'file'（默认 data/memory）| 'mysql' | 'postgres' | 'pgsql' | 'redis'，或用 use 自定义
        memory: {
          driver: 'pgsql',
          namespace: 'my_app',
          lockTimeoutSeconds: 10,
          // connection: pgKnex, // 可选：全局 db 为 MySQL 时可单独指定 PG 连接
          maxTurns: 20,
          maxContextTokens: 8000,
          summarization: { enabled: true, triggerTokens: 6000, keepRecentMessages: 6 },
        },
      },
      memory: {
        // 长期记忆（跨会话用户画像，默认 enabled: false；需调用方具备 userId）
        longTerm: {
          enabled: true,
          mode: 'hybrid', // 'hybrid' | 'llm' | 'heuristic'
          topK: 5,
          maxFactsPerUser: 50,
          // store.driver 支持 'file'（默认 data/user-memory）| 'memory' | 'mysql' | 'postgres' | 'pgsql' | 'redis'，或用 use 自定义
          store: { driver: 'pgsql', namespace: 'my_app' },
        },
      },
    },
  };
  ```

### 离线评测

在业务工程安装包含该命令的 `@flicoh/agent` 版本，启动测试服务，并通过环境变量提供 `AGENT_EVAL_KEY_ID` 和 `AGENT_EVAL_SECRET`。

```sh
# 基础离线回归评测
npx flico-agent-eval --suite ./eval/cases.json --url http://localhost:8080 --out ./eval-report.json

# 并发跑批 + LLM-as-a-Judge 语义评分 + 基线回归 Diff（有回归时返回退出码 10）
npx flico-agent-eval --suite ./eval/cases.json --url http://localhost:8080 \
  --concurrency 4 --judge-via-server \
  --baseline ./eval-baseline.json --fail-on-regression --out ./eval-report.json

# 多 Agent / 多模型 A/B 对比评测
npx flico-agent-eval --suite ./eval/cases.json --url http://localhost:8080 \
  --compare v1=assistant-a,v2=assistant-b --concurrency 4 --judge-via-server
```

CLI 支持确定性断言（工具调用、RAG 引用、权限拦截、多轮记忆、正则匹配与延迟上限）与 `assert.llmJudge` 语义打分（忠实度/相关性/正确性/简洁度/安全性，支持复用服务端 `/api/ai/chat` 或通过 `--judge-url`/`--judge-model`/`--judge-api-key` 指定独立裁判模型），并支持并发跑批（单用例多轮仍严格串行）、多方案 A/B 对比和基线回归 Diff。CI 可根据退出码判断结果。服务端配置、用例和报告字段见 [CI 离线评测](docs/agent-operations.md#ci-离线评测)。

## 故障排查

- **提示缺少模型 API Key**：确认当前环境配置文件存在、环境名正确，并且 `apiKey` 已读取到有效环境变量。
- **业务模块或 Skill/Agent 未加载**：确认在业务工程根目录启动，并确认构建产物位于 `dist/modules/`、`dist/skills/`、`dist/agents/` 对应目录且文件名符合约定。
- **页面模板或静态文件 404**：检查业务工程 `app/public/` 目录及构建输出；模板路径需匹配 `dist/entry.:page.tpl`。
- **端口占用**：可通过环境变量 `PORT`、配置文件 `port` 或 `serverStart({ port })` 切换端口（默认 `8080`）。

## 开发规范

各功能部分的需求、实现计划和任务清单保存在 `sdd/`。开始对应部分的实现前，请先阅读该部分文档。

## License

本项目 `package.json` 声明的许可证为 ISC。发布或使用前请确认其与源文件版权声明及项目实际授权一致。

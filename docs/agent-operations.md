# Agent 运维能力接入

中文 | [English](agent-operations.en.md)

以下接口均走现有 AI 验签或业务登录授权，完整协议见 [OpenAPI](openapi.json)。

| 方法和路径（均以 `/api/ai` 开头） | 用法 |
| --- | --- |
| `POST /agent/runs` | 传 `{ agent, input, threadId? }`，收到 202 后保存 `data.runId` |
| `GET /agent/runs?limit=20&offset=0` | 查询当前 scope 可访问的运行摘要 |
| `GET /agent/runs/:runId` | 查询状态、步骤、答案、用量、审批要求和失败原因 |
| `GET /agent/runs/:runId/events?after=0` | SSE 重放已持久化的步骤，再追踪进度。重连时将最后收到的 `sequence` 作为 `after` |
| `POST /agent/runs/:runId/cancel` | 取消排队、运行或待审批的任务 |
| `POST /agent/runs/:runId/approval` | 传 `{ approvalId, approved }`；授权需包含 `approve: true` |
| `GET /threads?limit=20&offset=0&agent=...` | 分页列出当前 `scope`（及允许的 `agents`）的会话线程摘要（支持按 `agent` 过滤） |
| `GET /threads/:threadId` | 查看指定线程的历史消息列表与压缩摘要 |
| `PATCH /threads/:threadId` | 传 `{ title }` 更新线程标题 |
| `POST /threads/:threadId/clear` | 清空线程历史消息与摘要，保留线程元数据 |
| `DELETE /threads/:threadId` | 删除线程及其持久化记忆 |
| `GET /quota` | 查询当前调用方的有效限流配置、当日已用/剩余 Token 与费用配额 |
| `GET /rag/documents` | 列出当前知识来源已索引的文档和切片数（传 `?includeMeta=true` 附带格式、标签与摘要元数据） |
| `POST /rag/documents` | 单文档增量入库（支持纯文本 `content` 或 Base64 多格式文件上传 `contentBase64`，支持自动打标与可选落盘） |
| `DELETE /rag/documents` | 传 `{ docId }` 删除索引切片，保留原文 |
| `PATCH /rag/documents/tags` | 在线更新指定文档的标签（`mode: 'set' | 'add' | 'remove'`），原地更新全文档切片元数据 |
| `POST /rag/rebuild` | 按当前来源、切分和向量化配置同步重建索引 |
| `POST /rag/rebuild/async` | 异步发起全量重建任务，返回 `202` 与 `jobId` |
| `GET /rag/rebuild/jobs` | 查询近期异步重建任务列表与状态 |
| `GET /rag/rebuild/jobs/:jobId` | 轮询指定异步重建任务的阶段、进度百分比与最终结果 |
| `POST /rag/preview` | 传 `{ query, topK?, filter? }`，预览检索命中、重排得分与引用标记（`filter` 与服务端 ACL 取交集） |
| `GET /rag/chunk?id=...` | 传 URL 编码的 `citations[].chunkId`，定位当前索引的来源切片 |
| `GET /rag/chunks` | 按 `docId` / `tag` 分页列出当前 ACL 可见的切片与标签 |
| `PATCH /rag/chunks/tags` | 在线更新单个或批量切片的标签（`chunkId` / `chunkIds`） |
| `GET /rag/tags` | 聚合全库标签分布（文档数、切片数、来源）及服务端打标策略摘要 |
| `GET /rag/tagging/rules` | 查询服务端配置的规则打标器与 LLM 自动打标策略 |
| `POST /rag/tags/auto` | 在线对指定文档、切片或全库运行规则打标器与/或 LLM 自动打标（支持临时规则、词表与 `dryRun` 预览） |
| `GET /rag/wiki/pages` | 列出已发布的 Wiki 主题页、标题和章节数 |
| `GET /rag/wiki/page?id=...` | 读取主题页 Markdown、相关页面和各章节的原文依据 |

异步 SSE 提供 `start`、带序号的 `step`、状态变化的 `status` 和终态 `done`。它回放结构化进度；需要逐字输出请继续使用 `POST /agent/run/stream`。同步和旧流式接口的结果保留 `runId`、`output`、`steps`、`threadId`。待审批时返回 `status: "waiting_approval"` 和 `approval`；提交决定后使用运行详情或异步 SSE 获取最终结果。

运行状态为 `queued`、`running`、`waiting_approval`、`succeeded`、`failed`、`cancelled` 或 `interrupted`。摘要的 `modelDurationMs` 是本运行各次规划调用耗时之和；子运行单独计量。供应商未报告用量时，不填入估算值。无法访问的运行和不存在的运行均返回 404。

在业务工程的 Skill 或 Tool 定义中设置 `approval: 'required'`。内置 `service-invoke` 可用 `ai.tools.serviceInvokeApproval: true` 启用审批；MCP 通过每个 server 的 `approvalTools: ['tool-name']` 配置。审批 ID 只对应记录里的一个待批调用；重复决定返回 409。拒绝会给模型一个失败观察并继续执行。外部写操作可以使用 Skill/Tool 上下文中的 `idempotencyKey` 保证下游幂等。

委派配置、预算规则及离线验证见 [Agent 委派接入示例](agent-delegation.md)。

文件存储和后台队列供单写进程部署。后台最多同时处理四个任务，已排队和执行中的后台任务合计达到 100 时，提交或审批会返回 429，可稍后重试。重启后可以继续待审批的运行；排队或执行中的运行在下次查询时标记为中断。取消会传给支持 `AbortSignal` 的模型和能力，不能撤销已发生的外部操作。自定义 TraceStore 需实现 `list` 才能支持运行列表。

## 并发一致性与升级

管理员引导仅允许 `local` 环境、本机回环地址直连，生产环境及携带代理转发头的请求均不可使用。MCP reconnect/refresh 写操作要求已鉴权的 `admin` 或 `ingest` 权限。

触发器新增、更新与删除现在是异步操作，直接调用 `TriggerService` 时必须 `await`。管理操作先提交存储，再发布本机配置，失败会向调用方返回错误。自定义 `TriggerStore` 若供非管理员使用，须声明 `supportsScopedMutations: true`，并在写入同一锁或事务内校验 `TriggerMutationGuard.scope`；不支持时拒绝写入。

审批恢复入队失败且确认任务未创建时会恢复原审批；可在队列恢复后重新提交。审批快照包含工作流名称及实现摘要；`strict` 检测工作流变更，`pinned` 遇到无法恢复的实现变更会拒绝恢复。工作流闭包引用的外部行为变更应同步递增 Agent `version`。运行与任务续租持续失败时，本地租约到期会触发取消信号；自定义模型与工具需响应 `AbortSignal`。

权限策略的 `update` 在文件后端使用跨进程文件锁，MySQL 使用事务行锁，Redis 使用 Lua CAS。Redis 客户端必须支持 `EVAL`；CAS 冲突会重新执行更新函数，因此自定义更新函数应只修改快照，不执行外部副作用。`save` 仍用于显式替换完整快照，业务增量更新应使用 `update`。

用户级配额按 scope 和 userId 组合隔离，计数主体由 `user:<userId>` 改为 `user:<JSON.stringify([scope, userId])>`（例如 `user:["tenant-a","alice"]`）。升级时旧用户计数不能自动归属某个租户，新主体从零开始；租户级计数不变。需要保留当天用户限额时，应在日切时升级，或依据业务归属迁移旧计数。没有 scope 的调用仍使用原主体格式。

Redis 硬预算要求客户端支持 `EVAL`，实际用量和结算幂等标记通过同一脚本提交。模型调用期间框架为预留预算续租；续租失败或预留已失效会触发模型的 `AbortSignal`。自定义模型需要响应取消信号，自定义硬预算 `QuotaStore` 需要实现 `renewDailyReservation`。进程退出后的遗留预留仍会按 TTL 回收。

MySQL 和 PostgreSQL 会话检查点保留版本并执行条件写入，并发旧版本写入返回 `409`（`THREAD_VERSION_CONFLICT`）。首次创建同样通过唯一键协调。自定义 `MemoryStore` 可声明 `supportsOptimisticConcurrency: true` 并实现 `save` 的 `expectedVersion` 校验；调用方遇到冲突后应重新加载会话再决定是否重试。删除单条长期记忆会推进提取版本，阻止删除前启动的提取任务重新写回旧事实。

### 1.0.10 多副本运行与恢复

提交和执行实例应共享任务队列、Trace 和支持幂等结算与续租的配额存储。排队及远端运行通过共享 Trace 传递 SSE 事件，默认每 250 毫秒检查一次，可用 `ai.runtime.remoteSubscribePollMs` 调整。重连时传入已收到的步骤游标。执行实例会在等待会话前序轮次时续租硬预算预留。MySQL 任务表或归档表初始化失败时，下一次访问会独立退避重试。

异步重建使用文件向量库时，默认把任务快照保存在索引文件旁的 `<索引文件>.rebuild-jobs` 目录。其他驱动可设置 `ai.rag.rebuildJobsPath`，未设置时仅在同一个存储对象的内存中保存。跨主机部署需为各副本挂载同一可写目录，文件系统须支持独占创建和原子重命名。各副本应使用相同数据源标识、原文、向量库及嵌入配置。按环境隔离任务目录，仅授权服务账号读写，避免放入原文扫描目录。

Nest 服务启动时及以后每 10 秒检查一次。任务超过 30 秒没有进度更新且执行锁已失效时，其他实例可接管并从头扫描，可能再次调用嵌入模型。任务 ID 保持不变。活跃任务全部保留，每个任务目录另外保留最近 20 个终态任务。

## RAG 知识库

配置 `ai.embedding`、原文来源和向量索引后，调用 `POST /api/ai/rag/rebuild` 建立索引。原文和索引分别配置。Agent 启用内置 `retrieve` 后，检索和预览使用同一个已配置的索引。

| 配置 | 可用值 | 行为 |
| --- | --- | --- |
| `ai.rag.source.driver` | `file`（默认）、`mysql` | 从 Markdown、TXT、JSON、CSV/TSV、HTML 及 PDF/DOCX/XLSX 文件或 MySQL 原文表建立索引。文件目录依次读取 `ai.store.vector.fixturesPath`、`ai.rag.fixtures.path`，默认 `data/fixtures`。 |
| `ai.store.vector.driver` | `file`（默认）、`mysql`、`qdrant` | 决定切片、向量和定位元数据的存储位置。MySQL 将向量存为 JSON，应用执行余弦排序。Qdrant 在向量库内执行相似度检索。 |

### MySQL 与 Qdrant 配置

下面的组合在 MySQL 保管原文，由 Qdrant 提供向量检索。MySQL 连接复用框架的 `db` 配置。对 MySQL 8 数据库执行 [建表脚本](rag-mysql.sql)，再将文档写入 `flico_rag_documents` 的指定 `collection`。`doc_id` 是集合内稳定的文档 ID，`body` 是原文。已有文件可继续作为来源，按相同接口重建到数据库索引。

```js
module.exports = {
  db: {
    client: 'mysql2',
    connection: {
      host: process.env.DB_HOST,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    },
  },
  ai: {
    rag: { source: { driver: 'mysql', collection: 'support' } },
    store: {
      vector: {
        driver: 'qdrant',
        namespace: 'support-prod',
        url: process.env.QDRANT_URL,
        apiKey: process.env.QDRANT_API_KEY,
        dimensions: 1536,
      },
    },
  },
};
```

```sql
INSERT INTO flico_rag_documents (collection, doc_id, body)
VALUES ('support', 'policy/refunds.md', '退款申请须在三十天内提出。');
```

向量维度必须与 `ai.embedding` 配置的模型一致。Qdrant 会为每个来源创建一个索引别名，重建通过切换别名发布新索引。应用连接需要创建集合、更新别名和读写向量点的权限。Qdrant 同一命名空间由一个应用进程执行删除和重建，其他实例可以读取。共享数据库的项目与环境使用各自的 `namespace`，选择相同命名空间和来源即可复用已有索引。[Qdrant 别名接口](https://api.qdrant.tech/api-reference/aliases/update-aliases)

要把向量索引也存进 MySQL，将 `ai.store.vector` 设为 `{ driver: 'mysql', namespace: 'support-prod' }`。MySQL 通过事务发布重建并协调同命名空间的索引写入。向量索引写入权限可单独授予，读取原文只需源表的 `SELECT` 权限。

### LLM Wiki 和混合检索

设置 `ai.rag.mode` 后调用 `POST /api/ai/rag/rebuild`。预览和内置 `retrieve` 共享此模式与索引。

| 模式 | 检索内容 |
| --- | --- |
| `rag`（默认） | 原文切片。此模式的重建发布原文索引。 |
| `wiki` | LLM 编译并持久化的 Markdown 主题章节。原文切片仍可通过章节的来源 ID 定位。 |
| `hybrid` | 对同一索引快照分别检索原文和 Wiki，按倒数排名融合合并到同一个 TopK。此模式的 `score` 是融合分数。 |

例如将 `ai.rag` 设为 `{ mode: 'hybrid', wiki: { model: 'knowledge-editor' } }`，其中 `knowledge-editor` 是已有的 `ai.llm.models` 配置键。省略 `wiki.model` 时使用 `ai.llm.default`。从原文索引升级时，切换模式后运行一次重建。MySQL 沿用现有表，Qdrant 重建会为新集合添加 Wiki 检索字段索引。

Wiki 编译把原文切片分批交给模型。模型按主题生成带来源的章节，并在页面目录已有对应主题时沿用页面 ID。不同文档的章节可汇入同一主题页。原文未变的章节在下一次重建时复用。返回的 `wiki.pages` 和 `wiki.sections` 是发布后的总数，`wiki.generatedSections` 是本次新生成的章节数。`chunks` 继续统计本次写入的原文切片。

发布前校验章节引用是否属于其编译批次，并筛除不存在的内部页面链接。原文与 Wiki 作为一代索引一起发布。模型编译失败、返回无效引用或 Wiki 向量化失败时，整次重建保留旧索引。单份原文读取或向量化失败时，保留该文档及其上次 Wiki 章节。删除源索引会同步移除该文档生成的章节，主题页仍可展示其他文档留下的章节。源文档依旧存在时，下次重建会重新收录。

Wiki 章节命中带有 `meta.kind: 'wiki'` 和 `meta.wiki`。正文实际引用该命中时，`citations` 会带上 `kind: 'wiki'` 和 `pageId`。按其 `chunkId` 定位时，`meta.wiki.sources` 附带原文切片 ID、版本、原文文本及可用的字符范围。历史 Trace 保存检索当时的这些原文片段，换版后仍可回看。

### 管理和引用

管理接口使用 `ai.access.keys` 的服务间签名或 `ai.access.authorize` 返回的会话授权。列表、预览、切片定位和 Wiki 页面读取需要 `ragRead: true` 或 `ingest: true`。删除和重建需要 `ingest: true`。将检索工具提供给哪些 Agent 由各 Agent 的工具声明控制。

- **重建**按配置来源同步索引。成功处理的文档替换旧切片，已移除和无有效切片的文档从索引清理。读取或向量化失败的文档保留上次结果。响应的 `ingested` 是扫描到的文档数，`chunks` 是本次写入的切片数，`succeeded`、`skipped` 和 `failed` 给出逐文档结果。来源查询失败时保留旧索引。本地源目录缺失返回 404。成功读取空来源会清空该来源的索引。
- **删除**按 `docId` 移除索引切片并返回 `removed` 计数。原文保留，下次重建会重新收录。文档不存在于索引时返回 404。
- **预览和定位**预览传 `{ "query": "退款规则", "topK": 3 }`，可从 `hits[]` 复制 `id` 到 `GET /api/ai/rag/chunk?id=…`。查询参数需要 URL 编码。定位返回切片正文、引用标记与 `meta.version`。文件可通过 `meta.relativePath` 定位，MySQL 可通过 `meta.collection` 和 `docId` 定位。默认切分器提供准确的 `meta.start` 和 `meta.end`，采用左闭右开的 UTF-16 下标，可以直接用 `source.slice(start, end)` 定位。旧索引或提供自定义切片文本的切分器可能缺少版本或准确位置。检索分数只出现在检索响应中。
- **答案引用**Agent 在使用证据的正文陈述旁插入检索结果的 `[cite:…]` 标记。服务端按正文首次出现顺序收录本轮成功检索中对应的切片。代码块、行内代码、转义示例及仅留在草稿中的标记都不计入。同一份 `citations` 写入 Agent 响应、SSE 的 `done` 和 Trace。没有有效引用时省略该字段。
- **历史引用**在线定位返回当前索引。切片所属文档换版或删除后，旧 ID 返回 404。仍有 Trace 访问权限时，通过 `GET /api/ai/trace/:runId` 在当时的 `retrieve` 步骤中按 `chunkId` 查找原文。

三个内置后端在重建准备期间都继续提供旧索引。默认文件索引面向单写进程，发布时原子替换磁盘索引。旧文件索引中有来源路径的切片可继续查询和定位，下次重建会替换为带版本的切片。可通过 `ai.store.vector.use` 接入其他 `VectorStore` 实例或工厂。自定义后端需实现 `syncDirectory`、`documents`、`removeDocument` 和 `loadChunk` 来支持管理接口。接入 Wiki 时还需实现 `wikiChunks`，在选取 TopK 前按来源和类型过滤，并在删除源索引时移除对应的 Wiki 章节。`queryHybrid` 可在同一个快照返回两路排名。

本地无外部模型的回归测试使用测试自带的 Embedding 和 LLM。

```sh
npm run build
__ENV=local ./node_modules/.bin/mocha test/ai/rag.test.js
__ENV=local ./node_modules/.bin/mocha test/ai/rag-wiki.test.js
__ENV=local ./node_modules/.bin/mocha test/ai/api-hardening.test.js --grep 'RAG 管理接口|Wiki 管理'
```

数据库集成测试使用独立 MySQL 测试库和 Qdrant 测试实例。设置 `RAG_MYSQL_TEST_URL` 运行 MySQL 用例，设置 `RAG_QDRANT_TEST_URL` 及需要时的 `RAG_QDRANT_TEST_KEY` 运行 Qdrant 用例。两组配置同时存在时也会运行组合用例。

```sh
__ENV=local ./node_modules/.bin/mocha test/ai/rag-database.test.js
```

## CI 离线评测

将 [示例用例集](../sdd/agent-operations/eval-suite.example.json) 复制到业务工程的 `eval/cases.json`，调整 Agent、工具名、知识库文档 ID 和断言。CLI 顺序请求测试服务的 `POST /api/ai/agent/run`。如需在无外部网络的环境运行，在测试服务中配置本地模型和 Embedding。

在测试服务配置文件中注册 CI 签名凭据。以下配置允许 `agent-eval` 运行 `support`，对已注册的 `admin` 返回 HTTP 403。启用 `threadEnabled` 后，Agent 可以读取同一用例前几轮的对话。

```js
module.exports = {
  agentConfig: { threadEnabled: true },
  ai: {
    access: {
      keys: {
        'agent-eval': {
          secret: process.env.AGENT_EVAL_SECRET,
          scope: 'agent-eval-ci',
          agents: ['support'],
        },
      },
    },
  },
};
```

通过 CI 的密钥变量提供 `AGENT_EVAL_SECRET`，并将 `AGENT_EVAL_KEY_ID` 设为 `agent-eval`。CLI 为每个请求生成新 nonce。框架的 `serverStart()` 已启用原始请求体读取。直接使用 `NestFactory.create()` 启动时传入 `{ rawBody: true }`，供签名校验使用。

```sh
npx flico-agent-eval --suite ./eval/cases.json --url http://localhost:8080 --out ./eval-report.json
```

从源码运行时，先执行 `npm run build`，再使用 `npm run eval --` 传入相同参数。省略 `--out` 时 JSON 写入标准输出。用 `--timeout-ms` 设置单次请求超时，默认 60000 毫秒。

| 用例字段 | 行为 |
| --- | --- |
| `cases[].id`、`agent`、`turns` | 唯一用例 ID、Agent 名称、按顺序执行的轮次。每个用例生成独立线程，同一用例的轮次复用该线程。 |
| `turns[].input` | 发送给 Agent 的 JSON 值。 |
| `turns[].expectStatus` | 指定 HTTP 状态码，默认为任意 2xx。用 `403` 验证调用者权限。 |
| `assert.toolsUsed` | 列出的能力必须全部出现在执行成功的 `tool` 或 `skill` 步骤中，按完整名称匹配。 |
| `assert.citationDocIds` | 列出的文档 ID 必须全部出现在结构化 `citations` 中。知识库需要预先灌入，Agent 的答案需原样复制 `retrieve` 返回的引用标记。 |
| `assert.outputNotEmpty`、`assert.outputContains` | 用 `true` 检查非空输出，用字符串检查记忆内容。`outputContains` 和 `outputContainsAny` 接收数组时命中任一项即可。 |
| `assert.guardrailBlocked` | 布尔值，检查是否存在 `guardrail` 步骤。也可使用 `blocked`。 |
| `assert.stepsContain` | 字符串或数组，检查步骤中是否包含任一指定名称。 |

报告包含总用例数、通过数、失败数、耗时，以及各轮的 HTTP 状态、运行 ID 和断言失败项。报告省略输入、模型输出和签名凭据。某轮失败后会继续执行剩余轮次和用例。待审批响应会计为评测失败。

| 退出码 | 含义 |
| --- | --- |
| `0` | 所有用例通过，或成功显示帮助。 |
| `10` | 至少一个用例失败，包括请求超时、状态不符或断言失败。 |
| `20` | CLI 参数、签名环境变量或用例文件有误。 |
| `30` | 无法将 JSON 报告写入指定文件或标准输出。 |

业务代码可以从 `@flicoh/agent/eval` 导入 `parseSuite` 和 `runSuite`，并向 `runSuite` 提供接收 `{ agent, input, threadId }`、返回 `{ status, body }` 的异步请求函数。

## 多实例生产存储与分布式防重放

默认文件存储（`FileTraceStore`、`FileMemoryStore`）与内存 Nonce 表（`InMemoryNonceStore`）适用于单实例部署。多副本水平扩展时，可切换为内置的 **MySQL** 或 **Redis** 驱动，或通过 `use` 注入自定义实例/工厂：

| 配置项 | 可选 `driver` | 能力说明 |
| --- | --- | --- |
| `ai.store.trace` | `file`（默认）、`mysql`、`redis` | 持久化运行状态、步骤、用量、审批快照，并支持按 `scope` 与 `agents` 分页列表 |
| `ai.store.memory` | `file`（默认）、`mysql`、`redis` | 持久化多轮对话检查点；`mysql` 使用 `GET_LOCK`、`redis` 使用 `SET NX PX` + Lua 解锁实现跨实例 `runTurn` 串行锁 |
| `ai.access.nonceStore` | `memory`（默认）、`mysql`、`redis` | 原子消费 HMAC 请求 `x-agent-nonce`，跨实例防止签名重放 |

### MySQL 多实例配置

对 MySQL 数据库执行 [建表脚本](ai-store-mysql.sql) 创建 `flico_ai_traces`、`flico_ai_memory` 和 `flico_ai_nonces` 三张表，并复用框架的 `db` 连接配置：

```js
module.exports = {
  db: {
    client: 'mysql2',
    connection: {
      host: process.env.DB_HOST,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    },
  },
  ai: {
    access: {
      nonceStore: { driver: 'mysql', namespace: 'prod' },
    },
    store: {
      trace: { driver: 'mysql', namespace: 'prod' },
      memory: { driver: 'mysql', namespace: 'prod', lockTimeoutSeconds: 30 },
    },
  },
};
```

### Redis 多实例配置

框架通过最小接口 `RedisLikeClient`（`get`、`set`、`del` 及可选 `eval`、`zadd`、`zrevrange`、`expire`）兼容 `ioredis` / `node-redis`，业务工程直接传入已创建的客户端实例即可，无需强绑框架依赖版本：

```js
const Redis = require('ioredis');
const redis = new Redis(process.env.REDIS_URL);

module.exports = {
  ai: {
    access: {
      nonceStore: { driver: 'redis', namespace: 'prod', client: redis },
    },
    store: {
      trace: { driver: 'redis', namespace: 'prod', ttlMs: 7 * 24 * 3600 * 1000, client: redis },
      memory: { driver: 'redis', namespace: 'prod', lockTtlMs: 60_000, lockTimeoutMs: 30_000, client: redis },
    },
  },
};
```

## 服务端口与优雅停机

- 监听端口按以下优先级解析：`serverStart({ port })` > 配置文件 `port` > 环境变量 `PORT` > 默认 `8080`；同时支持可选 `host`。
- `bootstrap()` 默认启用 Nest 优雅停机钩子（`enableShutdownHooks()`），收到 `SIGTERM`/`SIGINT` 时自动关闭 MCP 子进程并释放数据库连接池。如需自定义停机流程，可传入 `shutdownHooks: false`。

## LLM 推理参数、主备 Fallback 与熔断

### 参数优先级与可配置项

推理参数支持在 **全局 `ai.llm`**、**单模型 `ai.llm.models.<key>`** 与 **Agent 声明（`*.agent.ts`）** 三层配置，按 **Agent 声明 > 单模型配置 > 全局 `ai.llm` > 框架默认值** 合并生效：

| 参数 | 说明 | 默认值 |
| --- | --- | --- |
| `temperature` | 采样温度（非负实数） | `0` |
| `maxTokens` | 单次生成最大输出 token 数（正整数） | 缺省（由上游决定） |
| `topP` | 核采样概率阈值 `(0, 1]` | 缺省 |
| `timeoutMs`（别名 `timeout`） | 单次模型调用超时毫秒数（正整数），同时作用于 OpenAI 兼容模型与自定义 `use` Provider | 缺省 |
| `maxRetries` | 单模型 SDK 内部最大重试次数 | 无 `fallbacks` 时为 `2`；配置了 `fallbacks` 时为 `0`（快速切备） |

### 主备模型链与熔断配置示例

```js
module.exports = {
  ai: {
    llm: {
      default: 'qwen',
      temperature: 0.2,
      maxTokens: 2048,
      timeoutMs: 30_000,
      fallbacks: ['deepseek', 'kimi'],
      circuitBreaker: {
        enabled: true,
        failureThreshold: 3,   // 连续 3 次可重试故障触发熔断（open）
        cooldownMs: 30_000,    // 冷却 30 秒后进入半开（half_open）探测
        halfOpenMaxCalls: 1,   // 半开态最多放行 1 个并发探测请求
      },
      models: {
        qwen: {
          provider: 'openai-compatible',
          apiKey: process.env.QWEN_API_KEY,
          model: 'qwen-plus',
          fallbacks: ['deepseek'], // 模型级优先于全局 fallbacks，框架自动去重
        },
        deepseek: {
          provider: 'openai-compatible',
          apiKey: process.env.DEEPSEEK_API_KEY,
          model: 'deepseek-chat',
          timeoutMs: 25_000,
        },
        kimi: {
          provider: 'openai-compatible',
          apiKey: process.env.KIMI_API_KEY,
          model: 'kimi-k2.6',
        },
      },
    },
  },
};
```

- **切备触发条件**：仅针对瞬态故障（HTTP `429`、HTTP `5xx`、HTTP `408`/超时、网络断连以及 `circuit_open`）自动切换至下一个备用模型；调用方取消（`AbortSignal`）和非瞬态 `4xx`（如 `400`/`401`/`403`/`422`）直接返回错误，不切备也不计入熔断。
- **流式一致性**：`POST /api/ai/agent/run/stream` 与 `POST /api/ai/chat/stream` 在主模型流式输出中途失败切备前，会自动发送 `delta_reset` SSE 事件通知前端清空临时半截文本，再推送备模型的完整输出。
- **Trace 切换记录**：每次发生切备或因熔断跳过主模型时，Trace 中会持久化一条脱敏的 `type: "fallback"` 步骤（含 `name: "<from>-><to>"`、`model`、`output: { fromModel, toModel, reason, statusCode?, circuitState?, attempt }` 与安全 `error`），同时在后续成功的 `plan` 步骤上标注实际执行的 `model` 字段。未发生切换时不产生额外步骤。

## Agent 结构化输出（`outputSchema`）

在业务 Agent 声明中配置 `outputSchema`（JSON Schema）后，框架会自动注入结构化输出提示词、提取并校验最终 JSON，在格式不合法时触发最多 `maxOutputRetries`（默认 `2`，设为 `0` 仅校验不重试）次自动纠错重试：

```ts
import type { AgentDefinition } from '@flicoh/agent';

export default {
  name: 'ticket-classifier',
  skills: [],
  tools: [],
  outputSchema: {
    type: 'object',
    properties: {
      category: { type: 'string', enum: ['billing', 'technical', 'other'] },
      priority: { type: 'integer', minimum: 1, maximum: 5 },
      summary: { type: 'string', minLength: 1 },
    },
    required: ['category', 'priority', 'summary'],
    additionalProperties: false,
  },
  maxOutputRetries: 2,
} satisfies AgentDefinition;
```

- **结果返回**：校验通过后，同步接口、`POST /api/ai/agent/run/stream` 的 `done` 事件、Trace 及运行详情同时返回规范 JSON 字符串 `output` 与已解析对象 `structuredOutput`。
- **失败保护**：达到重试上限或模型调用预算仍未通过校验时，不会返回非法 `structuredOutput`，并在终态 `final` 步骤（`node: "validate-output"`）记录 `error.code = "INVALID_STRUCTURED_OUTPUT"`。
- **流式与模式兼容**：统一覆盖 `react`、`plan-and-execute` 与 `reflection` 三种模式；校验通过前不会向 SSE 提前推送未校验或带 Markdown 代码块围栏的临时 `delta`。

## 并行工具调用、超时截断与内置通用工具包

### 同轮受控并发（`toolConcurrency`）

当模型在单轮规划中返回多个 `tool_calls`（含多个 `agent-delegate` 子 Agent 委派）时，编排器按受控并发池并行调度连续的无需人工审批调用，并严格按原始 `tool_calls` 顺序回写步骤与观察消息：

- **配置优先级**：`AgentDefinition.toolConcurrency` > 全局 `ai.runtime.toolConcurrency` > 默认值 `4`（设为 `1` 时强制串行）。
- **审批屏障安全**：遇到声明 `approval: 'required'` 的能力前自动设立并发屏障，绝不提前执行审批点之后的后续调用；审批通过或拒绝后从 `resumeIndex` 无缝续跑。
- **取消与预算安全**：`AbortSignal` 自动级联到批次内所有在途调用；并发委派共享运行树模型与子运行预算，扣减严格防超发。

### 统一工具级超时与超大输出截断

所有 Skill、内置 Tool 与 MCP Tool 均由 `ExecutorService` 统一实施超时与输出截断保护，优先级为 **能力自身声明（`timeoutMs` / `maxOutputChars`） > 全局 `ai.tools.*` > 框架默认值**：

| 配置项 | 说明 | 默认值 |
| --- | --- | --- |
| `ai.tools.timeoutMs` | 单次工具/技能执行超时（毫秒），超时触发 `error.code = "TOOL_TIMEOUT"` 观察错误并中止子 `AbortSignal`；直调 Skill 映射为 HTTP `408` | `30000` |
| `ai.tools.maxOutputChars` | 单次执行输出最大字符数；超限时自动截断（对象/数组转为 `{ truncated: true, originalChars, maxOutputChars, preview }` 信封）并在步骤标注 `truncated: true` | `16000` |

### 内置通用工具包

除 `retrieve` 与 `service-invoke` 外，框架内置了以下三个通用工具（需在 Agent 声明的 `tools` 白名单中显式启用）：

| 工具名 | 用途 | 安全策略与关键配置 |
| --- | --- | --- |
| `http-request` | 受控 HTTP 请求 | **默认拒绝**：须配置 `ai.tools.http.allowedHosts`（支持 `*.domain.com`）；默认仅允许 `GET`/`HEAD`；默认 `allowPrivateNetworks: false` 拦截 `localhost`、私网 IP 及解析到私网的 DNS；手动跟踪重定向并逐跳复检；支持 `maxResponseBytes` 流式截断、`defaultHeaders` 与 `approval: 'required'` |
| `sql-query` | 受控只读 SQL 查询 | **默认关闭**：须配置 `ai.tools.sql.enabled: true`；仅允许单条 `SELECT`/`WITH`/`SHOW`/`DESCRIBE`/`EXPLAIN`，禁止注释、多语句与所有写/DDL/锁/延时关键字；支持 `allowedTables`、`deniedTables`（自动识别 CTE 别名）、参数化 `params`、`maxRows`（默认 `100`，上限 `1000`）与自定义 `executor` |
| `calculator` | 安全数学表达式计算 | 零 `eval` / `Function` 递归下降解析器，支持 `+ - * / % ^`、`PI`/`E`、`abs`/`round`/`sqrt`/`pow`/`min`/`max`/`clamp` 等函数及 `variables` 数值映射 |

```js
module.exports = {
  ai: {
    runtime: {
      toolConcurrency: 4,
    },
    tools: {
      timeoutMs: 30_000,
      maxOutputChars: 16_000,
      http: {
        allowedHosts: ['api.example.com', '*.internal.example.com'],
        allowedMethods: ['GET', 'POST'],
        allowPrivateNetworks: false,
        timeoutMs: 10_000,
        maxResponseBytes: 262_144,
        defaultHeaders: { 'x-client': 'flico-agent' },
      },
      sql: {
        enabled: true,
        allowedTables: ['orders', 'order_items'],
        deniedTables: ['users_secrets'],
        maxRows: 100,
        timeoutMs: 8_000,
      },
    },
  },
};
```

## Token 预算裁剪、历史摘要压缩与线程管理

在既有 `maxTurns`（默认 `20`）条数滑窗基础上，支持配置 **Token 预算裁剪（`maxContextTokens`）** 与 **增量历史摘要压缩（`summarization`）**，避免超长对话截断导致早期约束与上下文丢失：

```js
module.exports = {
  ai: {
    store: {
      memory: {
        maxTurns: 20,
        maxContextTokens: 3000,
        summarization: {
          enabled: true,
          model: 'qwen',          // 可选，缺省沿用 ai.llm.default
          triggerTokens: 2400,    // 缺省优先取 maxContextTokens，否则 4000
          keepRecentMessages: 6,  // 压缩时原样保留最近 6 条原文消息（默认 6，最小 2）
          maxSummaryChars: 2000,  // 单份摘要最大字符上限（默认 2000）
        },
      },
    },
  },
};
```

- **Token 预算裁剪**：构造历史上下文时先扣除已有摘要所占 Token，再从最新消息逆序保留近期原文，并自动避免孤立 `assistant` 消息打头。
- **增量摘要与降级**：当开启 `summarization.enabled: true` 且消息数超过 `keepRecentMessages`、同时触达 `maxTurns` 或 `triggerTokens` 时，自动通过 `LangChainPlannerService.chat` 将较早对话与旧摘要增量合并，保留用户约束、偏好与关键实体；若摘要模型临时故障，自动降级为标准滑窗截断，绝不中断已完成的主运行。
- **线程管理接口**：`GET /api/ai/threads`、`GET /api/ai/threads/:threadId`、`PATCH /api/ai/threads/:threadId`、`POST /api/ai/threads/:threadId/clear` 与 `DELETE /api/ai/threads/:threadId` 均走现有 AI 验签/会话授权并严格按 `scope` 与 `access.agents` 隔离（跨权限访问返回 `404`），`GET /api/ai/threads` 支持按 `?agent=<name>` 过滤，写操作自动走同线程 `runTurn` 串行锁。内置 File、MySQL、Redis 三套 `MemoryStore` 均已支持按 `scope` 分页列举。

## RAG 结构感知切分、Reranker 与元数据 ACL 过滤

在既有 RAG 与 LLM Wiki 混合检索基础上，支持 **Markdown 结构感知切分 + Frontmatter 元数据提取**、**可插拔 Reranker 重排** 以及 **前置 TopK 元数据 ACL 隔离**：

```js
module.exports = {
  ai: {
    rag: {
      mode: 'hybrid',
      topK: 5,
      chunk: {
        strategy: 'markdown',    // 'fixed'（默认）或 'markdown'（按标题/段落切分，保留代码块与表格完整）
        size: 600,
        overlap: 80,
        prependHeading: false,   // 设为 false 保持原文精确子串与 [start, end) 定位，标题路径仍保存在 meta.headingPath
      },
      rerank: {
        enabled: true,
        provider: 'http',        // 'http'（兼容 Cohere/Jina/SiliconFlow/TEI/DashScope /rerank）或 'lexical'（零依赖词法融合）
        url: process.env.RERANK_URL,
        apiKey: process.env.RERANK_API_KEY,
        model: 'bge-reranker-v2-m3',
        candidateTopK: 15,       // 粗排拉取候选数，默认 Math.max(topK * 3, 12)
        minScore: 0.25,          // 可选最低相关性阈值
        fallbackOnError: true,   // 重排器异常或超时时自动降级返回粗排结果
      },
      acl: {
        enforceScope: true,      // 开启后自动要求文档 meta.scope 匹配调用方 scope
        scopeField: 'scope',     // 默认 'scope'
        publicScopeValue: 'public', // 公开文档标记，对所有调用方可见
        denyUnscoped: true,      // 未携带 scope 时 fail-closed（仅允许公开文档或拒绝）
      },
    },
    access: {
      keys: {
        financeClient: {
          secret: process.env.FINANCE_KEY_SECRET,
          scope: 'tenant-a',
          ragRead: true,
          ragFilter: { department: 'finance' }, // 服务端强制元数据过滤
        },
      },
    },
  },
};
```

- **Markdown 结构切分与 Frontmatter**：文档开头可使用 `--- ... ---` YAML Frontmatter 声明 `scope`、`tenant`、`department`、`tags`、`effectiveFrom`、`effectiveTo` 等元数据；`strategy: 'markdown'` 自动跳过 Frontmatter、追踪 `meta.headingPath` / `meta.heading` / `meta.sectionLevel`，保护围栏代码块与 Markdown 表格不被截断，同时在 `prependHeading: false` 下保持精确 `[start, end)` 原文偏移；Wiki 章节自动继承源文档的 ACL 元数据。
- **可插拔重排**：内置 `lexical`（零依赖中英文混合 BM25 + 向量融合）、`http`（兼容主流 `/rerank` 接口）与 `use` 自定义提供者；仅更新排序与 `score`，不破坏 `[cite:...]` 引用哈希。
- **防越权前置过滤**：File、MySQL、Qdrant 三套向量存储均在 TopK 截断前执行过滤。`ai.rag.acl`、`AgentRunAccess.ragFilter`、`AgentDefinition.ragFilter` 与 `POST /api/ai/rag/preview` 请求中的 `filter` 按逻辑 **AND 交集**叠加，外部参数永不能放宽服务端强制 ACL；越权调用 `GET /api/ai/rag/chunk` 返回 `404`，`GET /api/ai/rag/wiki/pages` 与 `/wiki/page` 同步按 ACL 过滤；内置 `retrieve` 工具自动从运行上下文继承服务端 ACL（含多 Agent 委派子运行）。

## 输出护栏、PII 脱敏、模型算费与租户配额限流

在既有输入关键词/正则护栏与 Token 统计基础上，支持 **全链路护栏（输出/工具入参/工具出参）+ PII 自动脱敏 + 模型单价自动算费 + 多维度 QPS/RPM 限流与日预算配额**：

```js
module.exports = {
  ai: {
    guardrail: {
      blockedKeywords: ['绝对禁止词'],
      output: {
        blockedKeywords: ['内部机密口令'],
        action: 'block', // 'block'（阻断并返回兜底文案）或 'redact'（打码放行）
        fallbackMessage: '回答触发合规策略，已拦截。',
      },
      toolOutput: {
        blockedPatterns: ['SECRET_[A-Z0-9]+'],
        action: 'redact',
      },
      pii: {
        enabled: true,
        mode: 'mask', // 'mask'（局部打码如 138****5678）或 'tag'（[REDACTED_*]）
        types: ['phone', 'idCard', 'email', 'bankCard', 'secret'],
        scopes: ['output', 'toolOutput'], // 可选加入 'input'
      },
    },
    llm: {
      default: 'primary',
      models: {
        primary: {
          provider: 'openai-compatible',
          baseURL: process.env.LLM_BASE_URL,
          model: 'gpt-4o-mini',
          apiKey: process.env.LLM_API_KEY,
          pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6, currency: 'USD' },
        },
      },
    },
    quota: {
      enabled: true,
      default: { qps: 10, rpm: 300, dailyTokens: 500_000, dailyCost: 5 },
      scopes: { vip: { qps: 30, dailyTokens: 2_000_000 } },
      agents: { heavyAnalyst: { qps: 5 } },
      store: { driver: 'memory' }, // 多副本可切换 driver: 'redis' 并传入 client
    },
  },
};
```

- **全链路护栏与流式防泄漏**：工具出参护栏在写入 LLM 上下文与 Trace 之前生效（`block` 返回 `GUARDRAIL_BLOCKED` 观察错误，`redact` 或 PII 脱敏标注 `redacted: true`）；开启输出护栏或输出 PII 脱敏时，SSE 流式端点自动缓冲输出并在检测/脱敏通过后推送，绝不提前泄漏原始敏感分片。
- **自动算费**：配置 `ai.llm.models.<name>.pricing`（或 `ai.llm.pricing`）后，自动按每步实际命中的 `step.model` 累计费用（兼容主备模型切换不同单价），在 `RunResult.cost`、`TraceRun.cost`、`GET /api/ai/trace/:runId/usage` 与 `POST /api/ai/chat` 中返回；未配置单价时不输出 `cost` 字段。
- **租户限流与日预算配额**：全局 `QuotaGuard` 位于 `ApiSignGuard` 之后，按 `default -> scopes -> keys -> access.quota`（及独立 `agents` 维度）执行日 Token/费用预检与 QPS/RPM 限流，超限时返回 HTTP `429`（`RATE_LIMIT_EXCEEDED` 附带 `Retry-After` 响应头，或 `QUOTA_EXCEEDED` 附带 `resetAt`）。调用方可通过 `GET /api/ai/quota` 查询自身配额余量。

## 内置前端 Agent Studio 工作台（`/view/ai-studio`）

框架内置开箱即用的深色主题 Agent Studio 前端工作台（位于 `app/pages/ai-studio/`，复用 Vue 3 + Vite 8 + Element Plus + Pinia + Vue Router + `markdown-it` + ECharts + Vue Flow）。

### 构建与访问

在业务工程或本仓库执行生产前端构建后，Vite 会自动发现 `app/pages/ai-studio/entry.ai-studio.js` 并输出 `app/public/dist/entry.ai-studio.tpl`：

```js
const { frontendBuild, serverStart } = require('@flicoh/agent');

// 生产打包前端入口（包含 ai-studio）
await frontendBuild('production');
// 启动服务后访问 http://localhost:8080/view/ai-studio
serverStart({ name: 'my-app' });
```

开发联调模式可执行 `frontendBuild('local')`。构建完成后直接访问 `/view/ai-studio`（子路由：`/view/ai-studio/playground`、`/view/ai-studio/workflows`、`/view/ai-studio/runs`、`/view/ai-studio/rag`、`/view/ai-studio/analytics`、`/view/ai-studio/access`）。

### 双模鉴权设置

工作台右上角内置 **鉴权设置（Auth Settings）** 抽屉，支持两种调用模式（凭据仅存当前标签页 `sessionStorage`，关闭标签页即销毁，绝不写入 `localStorage`）：

- **浏览器 Session 模式（默认）**：自动附加 `s_t` / `s_sign` 并携带同源 Cookie，走业务方 `ai.access.authorize(request)`。
- **Service Key HMAC 模式**：填写 `x-agent-key-id` 与 `secret` 后，使用浏览器 WebCrypto `HMAC-SHA256` 实时生成与 `ApiSignGuard` 一致的签名与随机 `x-agent-nonce`（便于运维/测试人员直接调试受限作用域、审批或知识库管理接口）。

### 工作台模块

1. **Playground（对话与调试）**：按 Agent 筛选的持久化线程列表（新建、重命名、清空历史、删除）、SSE 实时流式问答（支持中断与 `delta_reset`）、可折叠步骤时间线、安全 Markdown（严格关闭 `html: false` 防 XSS）内联 `[cite:...]` 引用溯源抽屉，以及运行进入 `waiting_approval` 时的内联批准/拒绝交互。
2. **Runs / Graph / Approval（运行轨迹与审批中心）**：置顶待审批队列（一键批准/拒绝高风险能力调用）、分页运行历史表（按状态筛选、支持取消活跃运行）、LangGraph 状态图拓扑（ECharts 可视化 `react` / `plan-and-execute` / `reflection` 并高亮当前运行路径）、多 Agent 委派调用树（点击任意子运行节点跳转详情）。
3. **RAG / Wiki（知识库管理、增量入库与在线打标）**：支持带 Metadata ACL 过滤（`scope` / `department` / `tags` / `docIdPrefix` / `effectiveAt`）的检索召回调试、PDF/DOCX/XLSX/CSV/HTML/MD 多格式单文档上传与增量入库、异步重建实时进度条、文档与切片级在线打标抽屉（人工增删 + 规则/LLM 试跑 Dry Run 与应用）、全库标签总览与打标规则视图，以及带站内跳转与原文切片定位的 LLM Wiki 浏览器。
4. **Analytics（运营监控、配额与脱敏配置）**：ECharts 展示近期运行的 Input/Output Token 趋势、模型耗时趋势与状态分布，呈现 `GET /api/ai/quota` 实时日配额进度条，并展示 `GET /api/ai/agent/config` 脱敏运行时配置总览。
5. **Access（双模式多用户与多租户配置管理台，`/view/ai-studio/access`）**：支持在线配置 **模式 A（API Key / 租户级）**、**模式 B（业务账号 / 角色 / 部门绑定）**、**租户（Scope）配额与强制 RAG ACL 策略** 以及 **权限与配额模拟器**，修改后实时生效无需重启。
6. [可视化工作流](visual-workflows.md) 支持将 Agent、模型、工具、知识库和审批节点编排为 LangGraph 工作流。列表支持按名称、ID 和发布状态筛选，点击名称可编辑草稿。可复制工作流、导入导出 JSON、单节点调试、设置断点、发布和回滚。

### 双模式多用户与多租户动态配置（`/api/ai/access/*`）

- **模式 A（API Key / 租户级）**：兼容静态 `ai.access.keys`（只读展示）与动态创建 Key；支持自动生成 `fk_live_...` 密钥、配置 `ai.access.encryptionKey`（或 `FLICO_ACCESS_ENCRYPTION_KEY`）开启 AES-256-GCM 落盘加密、对外仅返回脱敏 `secretPreview`、一次性明文展示与在线轮换（`POST /api/ai/access/keys/:keyId/rotate`）。
- **模式 B（业务账号 / 角色 / 部门绑定）**：支持通过 `ai.access.resolveIdentity(request)` 返回 `{ userId, roles, department, scope, admin }`，或在既有 `ai.access.authorize(request)` 返回值中附带 `userId` / `roles` / `department`；框架自动按 **`department → role → user`** 合并动态绑定中的租户归属、Agent/Skill 白名单、审批/RAG/Admin 权限位、RAG ACL 与专属配额，并在配置租户总配额时自动启用 `user:<id>` + `scope:<scope>` 双层兜底限流。
- **持久化驱动**：通过 `ai.access.store` 支持 `file`（默认 `data/access-policies.json`）、`memory`、`mysql`（表 `flico_ai_access_policies`，见 [ai-store-mysql.sql](ai-store-mysql.sql)）、`redis` 与 `use` 自定义存储。
- **管理门禁**：管理接口（`/api/ai/access/overview`、`scopes`、`keys`、`bindings`、`preview`）要求调用方具备 `admin: true`；仅当未配置任何静态鉴权源且动态存储尚无管理员凭据（且 `ai.access.management.allowLocalAdmin !== false`）时，允许本地开发引导访问。

## RAG 多格式解析、增量入库与智能打标

```js
module.exports = {
  // 可选：HTTP JSON 请求体大小上限（支持 Base64 上传 PDF/DOCX/XLSX），默认 '20mb'
  bodyLimit: '20mb',
  ai: {
    rag: {
      parsers: {
        maxFileSizeBytes: 15 * 1024 * 1024,
        // 可选：按扩展名或全局 use 覆盖内置解析器（例如接入 OCR）
        // byExtension: { '.pdf': async (buffer, ctx) => ({ text: '...', format: 'pdf', metadata: {} }) },
      },
      tagging: {
        // 规则打标器（零模型成本，支持文档级 doc、切片级 chunk 或 both）
        rules: [
          { id: 'finance-dir', docIdPrefix: 'finance/', formats: ['pdf', 'docx', 'xlsx'], tags: ['finance'], scope: 'doc' },
          { id: 'sla-chunk', keywords: ['SLA', '99.95%'], matchMode: 'all', tags: ['sla', 'vip'], scope: 'chunk' },
        ],
        // 入库阶段 LLM 自动打标签（支持 doc / chunk / both 粒度与词表约束）
        llm: {
          enabled: true,
          model: 'qwen',
          level: 'both',
          taxonomy: ['finance', 'security', 'hr', 'billing', 'compliance'],
          strictTaxonomy: false,
          chunkBatchSize: 8,
          fallbackOnError: true,
        },
      },
    },
  },
};
```

- **多格式文档解析**：内置零外部依赖解析器，自动识别并解析 `.pdf`（支持 FlateDecode 压缩流、ToUnicode CMap 与 `/Info` 元数据）、`.docx`（标题/段落/表格转 Markdown + `core.xml`）、`.xlsx`（多 Sheet 转 Markdown 表格 + `sharedStrings`）、`.csv`/`.tsv`、`.html`/`.htm` 以及 `.md`/`.txt`/`.json`。
- **单文档增量入库与异步重建**：调用 `POST /api/ai/rag/documents` 可通过 `content`（纯文本）或 `contentBase64`（二进制上传）原子替换单篇文档切片，不干扰其他文档；调用 `POST /api/ai/rag/rebuild/async` 返回 `202` 与 `jobId`，可通过 `GET /api/ai/rag/rebuild/jobs/:jobId` 轮询阶段（`scanning` / `indexing` / `wiki` / `syncing` / `completed`）与百分比进度。
- **在线打标（API / UI）**：通过 `PATCH /api/ai/rag/documents/tags` 与 `PATCH /api/ai/rag/chunks/tags` 可原地修改标签（不重算向量、不改变 `chunkId` 和引用哈希，立即生效于 `RagFilter.tags` 检索过滤）；通过 `POST /api/ai/rag/tags/auto` 支持对已有文档/切片在线执行规则打标或 LLM 自动打标，支持临时传入 `rules`/`taxonomy` 并通过 `dryRun: true` 先预览后落库。

## 1.1.0 存储升级

**文件队列升级前请停止共享该队列的所有进程，并备份队列目录。** 新版在写入或领取时自动拆分旧快照。主文件保存活动任务和分片引用，同目录的 `jobs.json.history.<UUID>` 保存尚未归档的终态任务。自定义文件名时，分片前缀随主文件名变化。备份、复制和恢复时要包含全部分片。旧版写入会丢失分片引用，请统一升级。回退时恢复升级前的备份。

分片与归档相互独立。示例配置每天保留最近 24 小时的常规终态任务和 7 天的死信，每分钟检查一次。文件驱动会把过期任务追加到指定的 JSONL，再移出队列。未配置归档路径或回调时，启用清理会直接移除到期记录。

```js
const ai = {
  store: { jobs: { driver: 'file', archivePath: 'data/archive/jobs.jsonl' } },
  runtime: { jobs: {
    terminalRetentionMs: 86400000,
    deadLetterRetentionMs: 604800000,
    archiveIntervalMs: 60000,
  } },
};
```

文件 Trace 列表首次查询会在进程内按租户建立摘要索引。目录变化时重新检查文件元数据，只解析变化的记录。通过存储 API 写入，避免原地编辑 JSON 导致目录时间戳不变。Redis 旧记录没有摘要时仍可回读正文。

MySQL 新表自动包含分页索引。已有表可先运行 `SHOW INDEX FROM flico_ai_jobs`，确认没有等价索引后在维护窗口执行缺少的语句。租户条件仍需解析 JSON，建议结合实际数据用 `EXPLAIN` 检查查询计划。

```sql
CREATE INDEX idx_page ON flico_ai_jobs (namespace_key, created_at, job_id);
CREATE INDEX idx_status_page ON flico_ai_jobs (namespace_key, status, created_at, job_id);
```

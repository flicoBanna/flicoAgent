import type { AccessPolicyStore } from '../ai/access/access-policy.interface';
import type { NonceStoreOptions } from '../ai/access/nonce-store';
import type { AgentRunAccess, BusinessIdentity, EmbeddingProvider, LlmProvider } from '../ai/contracts';
import type { GuardrailConfig } from '../ai/guardrail/guardrail.interface';
import type { McpConfig } from '../ai/mcp/mcp.types';
import type { LongTermMemoryOptions } from '../ai/memory/long-term-memory.interface';
import type { ObservabilityOptions } from '../ai/observability/observability.interface';
import type { RagOptions } from '../ai/rag/rag.interface';
import type { RedisLikeClient } from '../ai/store/reference/redis-store';
import type { MemoryStore, TraceStore, VectorStore } from '../ai/store/store.interface';
import type { TriggersOptions, TriggerStoreOptions } from '../ai/trigger/trigger.interface';
import type { JobStore } from '../ai/runtime/jobs/job-store';
import type { ToolLedgerStore } from '../ai/tool/tool-ledger';
import type { RuntimeLifecycleHooks } from '../ai/runtime/hooks/runtime-hooks';
import type { AgentGraphExtension } from '../ai/runtime/langgraph/agent.graph';
import type { DbLockPoolOptions, DbLockStrategy } from '../ai/store/internal/db-lock';
import type { ConfigService } from './config.service';

export interface LlmGenerationOptions {
  /** 采样温度，默认 0 */
  temperature?: number;
  /** 单次生成最大输出 token 数 */
  maxTokens?: number;
  /** 核采样概率阈值 (0, 1] */
  topP?: number;
  /** 单次模型请求超时时间（毫秒） */
  timeoutMs?: number;
  /** timeoutMs 的别名 */
  timeout?: number;
  /** 单模型 SDK 内部最大重试次数；无 fallbacks 时默认 2，有 fallbacks 时默认 0 */
  maxRetries?: number;
}

export interface LlmCircuitBreakerOptions {
  /** 是否启用模型级熔断器 */
  enabled?: boolean;
  /** 触发熔断的连续可重试失败次数阈值，默认 3 */
  failureThreshold?: number;
  /** 熔断打开后的冷却时间（毫秒），默认 30000 */
  cooldownMs?: number;
  /** 半开状态允许并发探测的请求数，默认 1 */
  halfOpenMaxCalls?: number;
}

export interface LlmModelPricing {
  /** 每百万输入 Token 单价（优先于 inputPer1k） */
  inputPerMillion?: number;
  /** 每百万输出 Token 单价（优先于 outputPer1k） */
  outputPerMillion?: number;
  /** 每千输入 Token 单价别名 */
  inputPer1k?: number;
  /** 每千输出 Token 单价别名 */
  outputPer1k?: number;
  /** 货币单位，默认 'USD'（如 'CNY' / 'USD'） */
  currency?: string;
}

export type ModelCapabilityLevel = boolean | 'low' | 'medium' | 'high';

export type ModelCostTier = 'economy' | 'standard' | 'premium' | 'reasoning';

export interface LlmModelCapabilities {
  /** 模型是否支持原生 tool calling（false 时切备自动降级为文本 JSON 工具协议并转换历史 tool 消息） */
  toolCalling?: boolean;
  /** 模型是否支持多模态输入（false 时自动将 image_url/file 降级为文本占位说明） */
  multimodal?: boolean;
  /** 推理能力等级（用于复杂推理任务智能路由） */
  reasoning?: ModelCapabilityLevel;
  /** 结构化输出能力等级（用于数据提取/JSON Schema 任务智能路由） */
  structuredOutput?: ModelCapabilityLevel;
  /** 是否支持长上下文（用于知识库摘要等长文档任务路由；也可依据 contextWindow 自动推断） */
  longContext?: boolean;
  /** 成本/能力分层标识 */
  tier?: ModelCostTier;
}

export interface LlmModelOptions extends LlmGenerationOptions {
  /** 每个进程的在途调用上限，满载时直接切备，默认不限。 */
  maxConcurrent?: number;
  provider?: string;
  baseURL?: string;
  model?: string;
  /** 模型版本标识（用于缓存隔离与版本追溯，缺省回退至 model 或注册名） */
  version?: string;
  apiKey?: string;
  /** 模型级备用模型注册名链（按顺序切备） */
  fallbacks?: string[];
  /** 流式调用时是否向 OpenAI-compatible 网关请求 usage 统计（默认 true） */
  streamUsage?: boolean;
  /** 模型单价配置（用于自动折算运行费用） */
  pricing?: LlmModelPricing;
  /** 模型上下文窗口上限（token），供运行期动态上下文预算与切备重算使用 */
  contextWindow?: number;
  /** 模型能力声明（用于智能路由与 fallback 切备时自动降级 tool calling / 多模态） */
  capabilities?: LlmModelCapabilities;
  use?: LlmProvider | (new (config: LlmModelOptions) => LlmProvider);
}

export type RoutingStrategy = 'ordered' | 'cost' | 'latency' | 'balanced' | 'smart';

export type RoutingTaskType =
  | 'simple_qa'
  | 'complex_reasoning'
  | 'image_analysis'
  | 'kb_summary'
  | 'data_extraction'
  | 'general';

export type BudgetNearLimitAction = 'downgrade' | 'warn' | 'downgrade_and_warn' | 'block';

export interface LlmTaskRouteOptions {
  /** 该任务类型优先候选模型注册名链 */
  models?: string[];
  /** 该任务类型使用的排序策略（未指定时采用任务默认策略） */
  strategy?: RoutingStrategy;
  /** 偏好的模型分层 */
  preferTier?: ModelCostTier;
  /** 最低上下文窗口要求（如知识库摘要任务） */
  minContextWindow?: number;
}

export interface LlmBudgetRoutingOptions {
  /** 是否启用预算接近上限的自动降级或预警，默认配置了本节点或启用 smart 路由时为 true */
  enabled?: boolean;
  /** 触发预算接近上限策略的使用率阈值 (0, 1]，默认 0.8（80%） */
  warningThresholdRatio?: number;
  /** 预算接近上限时的业务处理策略：降级、仅提示、降级并提示或直接拦截，默认 'downgrade_and_warn' */
  action?: BudgetNearLimitAction;
  /** 降级时优先切换的低成本模型列表（缺省自动从可用模型池按最低成本挑选兼容模型） */
  downgradeModels?: string[];
  /** 调用方显式指定 model 时，预算接近上限是否仍允许强制降级，默认 false（仍会输出提示） */
  allowDowngradeOnExplicitModel?: boolean;
  /** 自定义提示语模板 */
  warningMessage?: string;
}

export interface LlmRoutingOptions {
  strategy?: RoutingStrategy;
  byPurpose?: Record<string, RoutingStrategy>;
  expectedOutputTokens?: number;
  /** 是否在未显式传入 taskType 时自动识别任务类型，默认在 smart 策略或配置了 tasks 时为 true */
  autoClassify?: boolean;
  /** 智能路由候选模型池（缺省优先使用 tasks 声明与全部兼容模型，并附加原主备链兜底） */
  pool?: string[];
  /** 仅在当前主备链内重排而不扩展到全模型池，默认 false（smart 策略下可扩展到模型池） */
  restrictToFallbacks?: boolean;
  /** 按任务类型定制路由策略与候选模型 */
  tasks?: Partial<Record<RoutingTaskType, LlmTaskRouteOptions>>;
  /** 简单问答最大估算输入 Token 阈值，默认 300 */
  simpleMaxTokens?: number;
  /** 复杂推理最小估算输入 Token 阈值，默认 1200 */
  complexMinTokens?: number;
  /** 知识库摘要触发长上下文判断的最小输入 Token 阈值，默认 600 */
  kbSummaryMinTokens?: number;
  /** 判定模型为长上下文模型的最小 contextWindow 阈值，默认 32768 */
  longContextMinWindow?: number;
  /** 预算接近上限时的降级与提示策略 */
  budget?: LlmBudgetRoutingOptions;
}

export interface LlmOptions extends LlmGenerationOptions {
  routing?: LlmRoutingOptions;
  default?: string;
  /** 全局默认备用模型注册名链 */
  fallbacks?: string[];
  /** 模型级熔断器配置 */
  circuitBreaker?: LlmCircuitBreakerOptions;
  /** 按模型注册名或底层模型名映射的单价表 */
  pricing?: Record<string, LlmModelPricing>;
  models?: Record<string, LlmModelOptions>;
}

export interface EmbeddingModelOptions {
  provider?: string;
  baseURL?: string;
  model?: string;
  /** Embedding 模型版本标识（用于 Embedding 缓存隔离，缺省回退至 model 或注册名） */
  version?: string;
  apiKey?: string;
  batchSize?: number;
  maxRetries?: number;
  use?: EmbeddingProvider | (new (config: EmbeddingModelOptions) => EmbeddingProvider);
}

export interface EmbeddingOptions extends EmbeddingModelOptions {
  default?: string;
  models?: Record<string, EmbeddingModelOptions>;
}

export type CacheStoreDriver = 'memory' | 'redis';

export interface CacheLayerOptions {
  /** 是否启用当前缓存层 */
  enabled?: boolean;
  /** 缓存过期时长（毫秒），默认 300000（5 分钟） */
  ttlMs?: number;
  /** 内存模式下最大缓存条目数（LRU 淘汰），默认 1000 */
  maxEntries?: number;
}

export interface ResponseCacheOptions extends CacheLayerOptions {
  /** 允许写入响应缓存的最高采样温度，默认 0.2（避免高随机性请求误命中） */
  maxTemperature?: number;
  /** 是否允许缓存包含 tool_calls 的规划响应，默认 false */
  cacheToolCalls?: boolean;
}

export interface SemanticCacheOptions extends CacheLayerOptions {
  /** 语义相似度命中阈值 [0, 1]，默认 0.92 */
  similarityThreshold?: number;
  /** 允许写入语义缓存的最高采样温度，默认 0.2 */
  maxTemperature?: number;
  /** 单隔离分区最大保留的语义条目数，默认 200 */
  maxEntriesPerPartition?: number;
  /** 可选自定义向量化模型注册名（缺省复用 ai.embedding 默认模型） */
  embeddingModel?: string;
  /** 可选自定义 EmbeddingProvider（便于测试或定制向量化逻辑） */
  embedder?: EmbeddingProvider;
  /** 当未配置外部 ai.embedding 时，是否回退至确定性本地词袋/N-gram 向量，默认 true */
  fallbackLocalEmbedding?: boolean;
}

export interface EmbeddingCacheOptions extends CacheLayerOptions {
  /** 默认 3600000（1 小时） */
  ttlMs?: number;
  /** 默认 10000 */
  maxEntries?: number;
}

export interface AiCacheStoreOptions {
  driver?: CacheStoreDriver;
  prefix?: string;
  client?: RedisLikeClient;
}

export interface AiCacheOptions {
  /** 总开关（若任一子缓存层显式 enabled: true 且总开关未设 false，则自动启用） */
  enabled?: boolean;
  /** 默认知识库版本号（可被 RetrieverService 实时计算版本或单次调用覆写） */
  kbVersion?: string;
  /** 缓存底层存储后端（memory / redis） */
  store?: AiCacheStoreOptions;
  /** 模型响应精确缓存配置 */
  response?: ResponseCacheOptions;
  /** 语义相似缓存配置 */
  semantic?: SemanticCacheOptions;
  /** Embedding 向量缓存配置 */
  embedding?: EmbeddingCacheOptions;
}

export type VectorStoreDriver = 'file' | 'mysql' | 'qdrant';
export type TraceStoreDriver = 'file' | 'mysql' | 'redis';
export type MemoryStoreDriver = 'file' | 'mysql' | 'postgres' | 'pgsql' | 'postgresql' | 'redis';
export type JobStoreDriver = 'memory' | 'file' | 'mysql' | 'redis';
export type ToolLedgerStoreDriver = 'memory' | 'file' | 'mysql' | 'redis';

export interface JobStoreOptions {
  driver?: JobStoreDriver;
  path?: string;
  archivePath?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  terminalRetentionMs?: number;
  deadLetterRetentionMs?: number;
  lockTtlMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutSeconds?: number;
  client?: RedisLikeClient;
  use?: JobStore | ((config: ConfigService) => JobStore | Promise<JobStore>);
}

export interface ToolLedgerStoreOptions {
  driver?: ToolLedgerStoreDriver;
  path?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  lockTtlMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutSeconds?: number;
  client?: RedisLikeClient;
  use?: ToolLedgerStore | ((config: ConfigService) => ToolLedgerStore | Promise<ToolLedgerStore>);
}

export interface TraceStoreOptions {
  driver?: TraceStoreDriver;
  path?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  lockTtlMs?: number;
  lockRenewIntervalMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutSeconds?: number;
  /** 可选独立锁连接池/Knex 实例 */
  lockConnection?: unknown;
  client?: RedisLikeClient;
  use?: TraceStore | ((config: ConfigService) => TraceStore | Promise<TraceStore>);
}

export interface VectorStoreOptions {
  driver?: VectorStoreDriver;
  path?: string;
  fixturesPath?: string;
  namespace?: string;
  url?: string;
  apiKey?: string;
  dimensions?: number;
  use?: VectorStore | ((config: ConfigService) => VectorStore | Promise<VectorStore>);
}

export interface MemorySummarizationOptions {
  /** 是否启用超长会话自动摘要压缩，默认 false */
  enabled?: boolean;
  /** 摘要压缩使用的模型注册名（对应 ai.llm.models 中的 key），缺省沿用 ai.llm.default */
  model?: string;
  /** 触发摘要压缩的估算 Token 阈值；未配置时优先取 maxContextTokens，否则默认 4000 */
  triggerTokens?: number;
  /** 压缩时原样保留的最新消息条数，默认 6（最小 2） */
  keepRecentMessages?: number;
  /** 单份历史摘要最大字符数，默认 2000 */
  maxSummaryChars?: number;
}

export interface MemoryStoreOptions {
  driver?: MemoryStoreDriver;
  path?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  lockTtlMs?: number;
  /** Redis 线程锁自动续租周期（毫秒），默认约为 lockTtlMs / 3 */
  lockRenewIntervalMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutSeconds?: number;
  /** 锁策略：advisory | session_advisory | lease | optimistic */
  lockStrategy?: DbLockStrategy;
  /** 可选独立锁连接池/Knex 实例（与业务 connection 隔离，防止连接池耗尽） */
  lockConnection?: unknown;
  client?: RedisLikeClient;
  /** 可选独立 Knex 数据库连接（用于 MySQL/PostgreSQL 与业务主库分离场景） */
  connection?: unknown;
  maxTurns?: number;
  /** 历史上下文最大估算 Token 预算（正整数，配置后自动按预算裁剪近期消息） */
  maxContextTokens?: number;
  /** 历史对话自动摘要压缩配置 */
  summarization?: MemorySummarizationOptions;
  /** 跨会话长期记忆（User Profile）配置 */
  longTerm?: LongTermMemoryOptions;
  threadEnabled?: boolean;
  use?: MemoryStore | ((config: ConfigService) => MemoryStore | Promise<MemoryStore>);
}

export interface AiStoreOptions {
  trace?: string | TraceStoreOptions;
  vector?: string | VectorStoreOptions;
  memory?: string | MemoryStoreOptions;
  jobs?: string | JobStoreOptions;
  toolLedger?: string | ToolLedgerStoreOptions;
  triggers?: string | TriggerStoreOptions;
  /** 为 MySQL / PostgreSQL 存储分配独立的分布式锁连接池（避免持锁连接耗尽业务池） */
  lockPool?: boolean | DbLockPoolOptions;
}

export type AccessPolicyStoreDriver = 'file' | 'memory' | 'mysql' | 'redis';

export interface AccessPolicyStoreOptions {
  /** 动态访问策略存储后端：'file'（默认）、'memory'、'mysql'、'redis' */
  driver?: AccessPolicyStoreDriver;
  /** file 驱动落盘路径，默认 'data/access-policies.json' */
  path?: string;
  /** mysql / redis 命名空间隔离键，默认 'default' */
  namespace?: string;
  /** redis 键前缀，默认 'flico' */
  prefix?: string;
  /** redis 客户端实例 */
  client?: RedisLikeClient;
  /** 业务自定义 AccessPolicyStore 实例或工厂 */
  use?: AccessPolicyStore | ((config: ConfigService) => AccessPolicyStore | Promise<AccessPolicyStore>);
}

export interface AccessManagementOptions {
  /** 是否启用 /api/ai/access/* 动态管理接口，默认 true */
  enabled?: boolean;
  /** 未配置任何静态鉴权且尚无动态管理员时，是否允许本地开发模式通过 Legacy Session 签名访问管理接口，默认 true */
  allowLocalAdmin?: boolean;
}

export interface AgentAccessOptions {
  authorize?: (request: any) => AgentRunAccess | null | Promise<AgentRunAccess | null>;
  /** 模式 B 业务身份解析回调：返回当前登录用户的 userId / roles / department / scope，由框架自动匹配动态绑定与配额 */
  resolveIdentity?: (request: any) => BusinessIdentity | null | Promise<BusinessIdentity | null>;
  keys?: Record<string, AgentRunAccess & { secret: string }>;
  nonceStore?: NonceStoreOptions;
  /** 动态租户/API Key/业务账号绑定持久化存储配置 */
  store?: string | AccessPolicyStoreOptions;
  /** 动态 API Key Secret 落盘加密主密钥（AES-256-GCM，缺省尝试读取 FLICO_ACCESS_ENCRYPTION_KEY） */
  encryptionKey?: string;
  /** 管理接口开关与本地引导选项 */
  management?: AccessManagementOptions;
}

export interface HttpToolOptions {
  /** 是否需要人工审批 */
  approval?: 'required';
  /** 允许访问的域名白名单（未配置或为空时默认拒绝所有请求；支持精确域名与 *.example.com 通配） */
  allowedHosts?: string[];
  /** 允许的 HTTP 方法，默认 ['GET', 'HEAD'] */
  allowedMethods?: string[];
  /** 是否允许访问私网/回环地址（默认 false，开启防 SSRF） */
  allowPrivateNetworks?: boolean;
  /** 单次请求超时时间（毫秒），默认 10000 */
  timeoutMs?: number;
  /** 单次响应最大读取字节数，默认 262144 (256KB) */
  maxResponseBytes?: number;
  /** 允许模型传入的自定义请求头白名单（小写匹配，默认禁止 host/cookie/authorization 等敏感头） */
  allowedHeaders?: string[];
  /** 服务端默认附加请求头（模型不可覆盖） */
  defaultHeaders?: Record<string, string>;
  /** 最大重定向跳数，默认 3（每跳均重新校验协议、Host 白名单与私网策略） */
  maxRedirects?: number;
}

export interface SqlToolOptions {
  /** 是否显式启用只读 SQL 查询工具，默认 false */
  enabled?: boolean;
  /** 是否需要人工审批 */
  approval?: 'required';
  /** 允许查询的表名白名单（配置后仅允许访问列出的物理表） */
  allowedTables?: string[];
  /** 禁止查询的敏感表名黑名单 */
  deniedTables?: string[];
  /** 单次最多返回行数，默认 100，上限 1000 */
  maxRows?: number;
  /** 单次查询超时时间（毫秒），默认 10000 */
  timeoutMs?: number;
  /** 可选自定义只读查询执行器（未指定时默认复用容器内的 DatabaseProvider.knex） */
  executor?: (sql: string, params: unknown[], signal?: AbortSignal) => Promise<unknown[]>;
}

export interface AiToolsOptions {
  serviceInvoke?: Record<string, string[]>;
  serviceInvokeApproval?: boolean;
  /** 全局默认单次工具/技能执行超时时间（毫秒），默认 30000 */
  timeoutMs?: number;
  /** 全局默认单次工具/技能输出最大字符数，默认 16000 */
  maxOutputChars?: number;
  /** 内置 http-request 工具配置 */
  http?: HttpToolOptions;
  /** 内置 sql-query 工具配置 */
  sql?: SqlToolOptions;
  /** 工具调用幂等账本存储配置 */
  ledger?: string | ToolLedgerStoreOptions;
}

export interface AiRuntimeJobsOptions {
  maxConcurrentRuns?: number;
  maxQueuedRuns?: number;
  pollIntervalMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  retryOnFailure?: boolean;
  /** 终态任务保留期限（毫秒），超期后自动归档清理 */
  terminalRetentionMs?: number;
  /** 死信任务保留期限（毫秒），缺省沿用 terminalRetentionMs */
  deadLetterRetentionMs?: number;
  /** 后台定期归档检查间隔（毫秒），配置了 terminalRetentionMs 时默认 60000 */
  archiveIntervalMs?: number;
}

export interface AiRuntimeContextBudgetOptions {
  enabled?: boolean;
  maxInputTokens?: number;
  maxContextTokens?: number;
  outputReserveTokens?: number;
  maxToolResultTokens?: number;
}

export interface AiRuntimeSseOptions {
  maxBufferedEvents?: number;
  maxBufferedBytes?: number;
  drainTimeoutMs?: number;
  retryMs?: number;
}

export interface AiRuntimeOptions {
  maxIterations?: number;
  /** 同轮多 tool_calls 的受控并发上限，默认 4（设为 1 时退化为严格串行） */
  toolConcurrency?: number;
  /** 异步/运行态任务的分布式租约时长（毫秒），默认 30000；执行副本定期续租，超期才判定孤儿中断 */
  runLeaseTtlMs?: number;
  /** 跨副本 SSE 订阅增量同步轮询间隔（毫秒），默认 250 */
  remoteSubscribePollMs?: number;
  /** 持久化后台任务队列调度与死信策略 */
  jobs?: AiRuntimeJobsOptions;
  /** 每次模型调用前的统一上下文预算配置 */
  contextBudget?: AiRuntimeContextBudgetOptions;
  /** 审批恢复时的定义版本兼容策略（pinned | strict | latest，默认 pinned） */
  approvalResumePolicy?: 'pinned' | 'strict' | 'latest';
  /** SSE 背压与慢客户端清理配置 */
  sse?: AiRuntimeSseOptions;
  /** 运行时生命周期扩展钩子 */
  hooks?: RuntimeLifecycleHooks[];
  /** 可插拔 LangGraph 编排扩展映射（键为 AgentDefinition.workflow） */
  graphExtensions?: Record<string, AgentGraphExtension>;
  /** 全局默认单次任务最大费用上限（超限时立即拦截并终止继续调用模型） */
  maxCostPerTask?: number;
  /** maxCostPerTask 的别名 */
  maxCostPerRun?: number;
  /** 全局默认单次任务最大 Token 上限 */
  maxTokensPerTask?: number;
  /** maxTokensPerTask 的别名 */
  maxTokensPerRun?: number;
  /** 单次任务预算接近上限的预警阈值比例 (0, 1]，默认沿用 ai.llm.routing.budget.warningThresholdRatio 或 0.8 */
  taskBudgetWarningRatio?: number;
  /** 单次任务预算接近上限的处理策略 */
  taskBudgetNearLimitAction?: BudgetNearLimitAction;
  delegation?: {
    maxModelCalls?: number;
    maxDepth?: number;
    maxChildRuns?: number;
  };
}

export interface AgentConfigOptions {
  threadEnabled?: boolean;
  [key: string]: unknown;
}

export interface ApiSignVerifyOptions {
  whiteList?: string[];
}

export type QuotaBudgetMode = 'soft' | 'hard';

export interface QuotaLimits {
  /** 每秒允许最大请求数 (QPS) */
  qps?: number;
  /** 每分钟允许最大请求数 (RPM) */
  rpm?: number;
  /** 每日（UTC 自然日）最大 Token 预算 */
  dailyTokens?: number;
  /** 每日（UTC 自然日）最大费用预算 */
  dailyCost?: number;
  /** 单次任务（Run / Chat）最大费用上限 */
  maxCostPerTask?: number;
  /** maxCostPerTask 的别名 */
  maxCostPerRun?: number;
  /** 单次任务（Run / Chat）最大 Token 上限 */
  maxTokensPerTask?: number;
  /** maxTokensPerTask 的别名 */
  maxTokensPerRun?: number;
  /** 日预算执行语义：'soft'（仅入口准入预检，默认）| 'hard'（原子预留 + 逐次模型调用校验 + 结束结算） */
  budgetMode?: QuotaBudgetMode;
}

export interface AiQuotaStoreOptions {
  /** 限流与配额计数存储后端：'memory'（默认）或 'redis' */
  driver?: 'memory' | 'redis';
  /** Redis 键前缀，默认 'flico' */
  prefix?: string;
  /** 可选 Redis 客户端（复用 ioredis / node-redis 兼容接口） */
  client?: RedisLikeClient;
}

export interface AiQuotaOptions {
  /** 是否启用限流与配额控制；配置了任意规则且未显式设 false 时自动启用 */
  enabled?: boolean;
  /** 全局默认日预算模式：'soft'（准入预检，默认）| 'hard'（原子预留与逐次模型调用硬约束） */
  budgetMode?: QuotaBudgetMode;
  /** hard 模式下单次调用缺省输出 Token 预留量（默认 256） */
  reserveTokensPerCall?: number;
  /** hard 模式下无单价模型时的默认单次费用预留 */
  reserveCostPerCall?: number;
  /** hard 模式下单笔预留记录的超时自动回收时长（毫秒，默认 300000） */
  reservationTtlMs?: number;
  /** 全局默认限流/配额规则 */
  default?: QuotaLimits;
  /** 按 scope 覆盖的限流/配额规则 */
  scopes?: Record<string, QuotaLimits>;
  /** 按 keyId 覆盖的限流/配额规则 */
  keys?: Record<string, QuotaLimits>;
  /** 按目标 Agent 名称覆盖的限流/配额规则 */
  agents?: Record<string, QuotaLimits>;
  /** 计数存储后端配置 */
  store?: AiQuotaStoreOptions;
}

export interface AiOptions {
  /** 按访问身份和运行隔离的反馈与评测目录。 */
  reviewPath?: string;
  llm?: LlmOptions;
  embedding?: EmbeddingOptions;
  cache?: AiCacheOptions;
  rag?: RagOptions;
  store?: AiStoreOptions;
  memory?: Pick<MemoryStoreOptions, 'path' | 'maxTurns' | 'maxContextTokens' | 'summarization' | 'longTerm' | 'threadEnabled'>;
  tools?: AiToolsOptions;
  mcp?: Partial<McpConfig>;
  guardrail?: GuardrailConfig;
  quota?: AiQuotaOptions;
  runtime?: AiRuntimeOptions;
  access?: AgentAccessOptions;
  observability?: ObservabilityOptions;
  triggers?: TriggersOptions;
  workflows?: { path?: string; tools?: string[] };
  agentConfig?: AgentConfigOptions;
}

export interface BootstrapOptions {
  name?: string;
  homePage?: string;
  port?: number;
  host?: string;
  shutdownHooks?: boolean;
  /** HTTP JSON 请求体大小上限（支持多格式 Base64 文档上传），默认 '20mb' */
  bodyLimit?: string;
  /** 可显式暴露给前端模板 window.options 的公开 UI 配置（禁止放任何密钥/凭据） */
  publicOptions?: Record<string, unknown>;
  db?: unknown;
  apiSignVerify?: ApiSignVerifyOptions;
  agentConfig?: AgentConfigOptions;
  ai?: AiOptions;
  [key: string]: unknown;
}

export const BOOTSTRAP_OPTIONS = Symbol('BOOTSTRAP_OPTIONS');

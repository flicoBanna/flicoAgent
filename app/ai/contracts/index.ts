import type {
  BudgetNearLimitAction,
  QuotaBudgetMode,
  QuotaLimits,
  RoutingStrategy,
  RoutingTaskType,
} from '../../config/bootstrap-options';
import type { LongTermMemoryConfigSummary } from '../memory/long-term-memory.interface';
import type { ObservabilityConfigSummary } from '../observability/observability.interface';
import type { ChunkStrategy, RagFilter, RagRerankProviderType } from '../rag/rag.interface';
import type { TriggerConfigSummary } from '../trigger/trigger.interface';

/**
 * 规划动作：调用能力 (InvokePlanAction)
 * 表示模型规划出在当前轮次需要执行某个已注册的 Skill 或 Tool
 */
export interface InvokePlanAction {
  /** 动作类型：'invoke' */
  type: 'invoke';
  /** 待调用的技能或工具注册名 */
  name: string;
  /** 传递给技能或工具 execute 方法的参数对象 */
  input: unknown;
}

/**
 * 规划动作：最终产出 (FinalPlanAction)
 * 表示模型认为已有信息足够回答用户提问，结束推理循环
 */
export interface FinalPlanAction {
  /** 动作类型：'final' */
  type: 'final';
  /** 最终回答文本 */
  output: string;
}

/**
 * 单轮规划动作联合类型（只能是“调用能力”或“得出最终结论”）
 */
export type PlanAction = InvokePlanAction | FinalPlanAction;

/**
 * 规划器单轮推理结果 (PlanResult)
 */
export interface PlanResult {
  /** 解析出的决策动作（invoke 或 final） */
  action: PlanAction;
  /** 模型返回的原始助手消息（包含 content 与 tool_calls），必须按原样写回多轮会话历史 */
  response: LlmAssistantMessage;
  /** 本次工具调用的唯一标识 ID（原生 tool_call.id 或 fallback 兜底生成），用于关联对应的 tool 观察结果 */
  toolCallId?: string;
}

/**
 * 模型调用用途分类
 */
export type ModelCallPurpose =
  | 'plan'
  | 'make_plan'
  | 'review'
  | 'synthesize'
  | 'output_repair'
  | 'chat'
  | 'summary'
  | 'memory_extraction'
  | 'rag_tagging'
  | 'auxiliary'
  | (string & {});

/**
 * 辅助模型调用计量记录（如会话摘要、长期记忆提取等非主循环推理步骤）
 */
export interface AuxiliaryModelCallRecord {
  purpose: ModelCallPurpose;
  model?: string;
  usage?: TokenUsage;
  cost?: CostEstimate;
  durationMs: number;
  timestamp: string;
}

/**
 * Agent / Prompt / 工具 Schema / 模型配置版本指纹
 */
export interface AgentDefinitionVersionInfo {
  agentVersion?: string;
  digest: string;
  promptDigest: string;
  toolSchemasDigest: string;
  modelConfigDigest: string;
  capturedAt?: string;
}

/**
 * 工具或技能 Schema 快照条目
 */
export interface ToolSchemaSnapshotEntry {
  kind: 'skill' | 'tool';
  description: string;
  inputSchema: unknown;
  approval?: 'required';
  sideEffect?: boolean;
  retryable?: boolean;
}

/**
 * 持久化于 TraceRun / RunContinuation 中的 Agent 定义完整版本快照
 */
export interface AgentDefinitionSnapshot extends AgentDefinitionVersionInfo {
  workflowDigest?: string;
  agentDefinition: Record<string, unknown>;
  toolSchemas: Record<string, ToolSchemaSnapshotEntry>;
  capturedAt: string;
}

/**
 * 审批恢复审计记录
 */
export interface ApprovalResumeAuditEntry {
  approvalId: string;
  approved: boolean;
  policy: string;
  pinnedDigest?: string;
  currentDigest?: string;
  drift?: Record<string, boolean>;
  resumedAt: string;
}

/**
 * 执行器单次执行结果 (ExecutionResult)
 */
export interface ExecutionResult {
  /** 命中的能力类别；若在执行前或执行中发生异常则为 'observe' 观察错误 */
  type: 'skill' | 'tool' | 'observe';
  /** 本次执行的能力名称 */
  name: string;
  /** 能力来源分类（如 'builtin' | 'mcp'） */
  source?: 'builtin' | 'mcp';
  /** 已创建的委派运行 ID。 */
  childRunId?: string;
  /** 本次调用的幂等键 */
  idempotencyKey?: string;
  /** 超时/中止后外部副作用结果是否处于未知状态 */
  outcomeUnknown?: boolean;
  /** 是否直接重放了幂等账本中的既有结果 */
  replayed?: boolean;
  /** 成功执行后的输出结果 */
  output?: unknown;
  /** 输出超出 maxOutputChars 上限时标注为 true */
  truncated?: boolean;
  /** 输出被安全护栏或 PII 脱敏引擎打码时标注为 true */
  redacted?: boolean;
  /** 结构化错误信息（不向循环外抛出异常，而是让下一轮模型感知并自愈） */
  error?: {
    code: string;
    message: string;
  };
}

/**
 * 运行追踪步骤类型枚举
 * - 'plan': 规划动作
 * - 'skill': 业务技能执行
 * - 'tool': 通用工具执行
 * - 'observe': 模型对执行结果的观察事实
 * - 'final': 最终输出步骤
 * - 'guardrail': 安全护栏拦截步骤
 * - 'approval': 人工审批决策步骤
 * - 'fallback': 主备模型切换或熔断跳过事件步骤
 */
export type StepType = 'plan' | 'skill' | 'tool' | 'observe' | 'final' | 'guardrail' | 'approval' | 'fallback';

/**
 * 触发模型切换（Fallback）的脱敏原因分类
 */
export type LlmFallbackReason =
  | 'rate_limit'
  | 'server_error'
  | 'timeout'
  | 'network_error'
  | 'overloaded'
  | 'circuit_open';

/**
 * 模型熔断器状态
 */
export type LlmCircuitState = 'closed' | 'open' | 'half_open';

/**
 * 模型切换事件载荷（脱敏，可直接持久化至 Trace）
 */
export interface LlmFallbackEvent {
  /** 失败或被熔断跳过的源模型注册名 */
  fromModel: string;
  /** 切换到的目标备用模型注册名 */
  toModel: string;
  /** 触发切换的原因分类 */
  reason: LlmFallbackReason;
  /** 结构化错误码（如 LLM_RATE_LIMITED / LLM_SERVER_ERROR / LLM_TIMEOUT / LLM_NETWORK_ERROR / LLM_CIRCUIT_OPEN） */
  code: string;
  /** 可选 HTTP 状态码（如 429 / 503） */
  statusCode?: number;
  /** 触发时源模型的熔断器状态 */
  circuitState?: LlmCircuitState;
  /** 当前候选链中的第几次尝试（从 1 开始） */
  attempt: number;
}

export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface RunFailure {
  code: string;
  message: string;
}

export interface PendingApproval {
  id: string;
  kind: 'skill' | 'tool';
  name: string;
  input: unknown;
}

/** 缓存层级标识 */
export type CacheLayerName = 'response' | 'semantic' | 'embedding';

/** 四维缓存隔离上下文（租户、权限、模型版本、知识库版本） */
export interface CacheIsolationContext {
  tenant: string;
  permissionHash: string;
  modelVersion: string;
  kbVersion: string;
  partitionKey: string;
}

/** 单次调用的缓存命中信息 */
export interface CacheHitInfo {
  hit: boolean;
  layer?: CacheLayerName;
  key?: string;
  similarity?: number;
  savedCost?: number;
  isolation: CacheIsolationContext;
}

/** 预算预警 / 降级通知载荷 */
export interface BudgetAlert {
  source: 'daily_quota' | 'task_cost' | 'task_tokens' | 'combined';
  status: 'near_limit' | 'exceeded';
  utilization: number;
  threshold: number;
  action: BudgetNearLimitAction;
  downgraded?: boolean;
  fromModel?: string;
  toModel?: string;
  spent?: number;
  limit?: number;
  currency?: string;
  message: string;
}

/** 智能模型路由决策摘要 */
export interface RoutingDecision {
  taskType: RoutingTaskType;
  taskTypeSource: 'explicit' | 'inferred';
  strategy: RoutingStrategy;
  selectedModel: string;
  candidates: string[];
  budgetStatus?: 'ok' | 'near_limit' | 'exceeded';
  budgetUtilization?: number;
  budgetAction?: BudgetNearLimitAction;
  downgraded?: boolean;
  downgradedFrom?: string;
  budgetWarning?: BudgetAlert;
  reasons: string[];
}

/** 单次任务成本预算快照（可跨审批暂停/恢复、故障恢复与委派运行树共享） */
export interface TaskCostBudgetSnapshot {
  maxCost?: number;
  maxTokens?: number;
  spentCost: number;
  spentTokens: number;
  currency?: string;
  warningRatio: number;
  nearLimitAction: BudgetNearLimitAction;
  warnings?: BudgetAlert[];
}

export interface CacheLayerStats {
  enabled: boolean;
  hits: number;
  misses: number;
  hitRate: number;
  entries: number;
  sets: number;
  evictions: number;
  invalidations: number;
  estimatedSavedCost: number;
  savedCalls: number;
}

export interface CacheStatsSnapshot {
  enabled: boolean;
  driver: 'memory' | 'redis';
  response: CacheLayerStats;
  semantic: CacheLayerStats;
  embedding: CacheLayerStats;
}

export interface RunSummary {
  runId: string;
  agent: string;
  threadId: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  usage?: TokenUsage;
  usageByPurpose?: Record<string, TokenUsage>;
  cost?: CostEstimate;
  modelDurationMs?: number;
  failure?: RunFailure;
  approval?: PendingApproval;
  definitionVersion?: AgentDefinitionVersionInfo;
  parentRunId?: string;
  rootRunId?: string;
}

export interface RunContinuation {
  iteration: number;
  maxIterations: number;
  messages: LlmMessage[];
  toolCalls: Array<{ id: string; stableCallId?: string; name: string; args: unknown }>;
  executionResults: ExecutionResult[];
  pendingIndex: number;
  pendingKind: 'skill' | 'tool';
  pendingCallId: string;
  taskPlan?: string[];
  taskIndex?: number;
  previousDraft?: string;
  reflectionRevisions?: number;
  checkpointUpdatedAt?: number;
  checkpointId?: string;
  threadEnabled?: boolean;
  userInputText?: string;
  /** 经过输入护栏/多模态归一化后的纯文本，供审批恢复后长期记忆提取与遥测复原 */
  userPlainText?: string;
  /** 暂停时的 Agent / Prompt / 工具 Schema / 模型配置版本快照 */
  definitionSnapshot?: AgentDefinitionSnapshot;
  /** 原运行发起方的配额与用户身份上下文，确保审批恢复后计费/预算/长期记忆归属不丢失 */
  quotaAccess?: {
    keyId?: string;
    userId?: string;
    accessQuota?: QuotaLimits;
  };
  /** 审批暂停前已建立的 OTel 追踪与用量基线，确保恢复后沿用同一 traceId 且不重复计数 */
  otel?: {
    traceId: string;
    rootSpanId: string;
    sampled: boolean;
    startedAtMs: number;
    reportedUsage?: TokenUsage;
  };
  budget?: {
    remainingModelCalls: number;
    maxDepth: number;
    remainingChildRuns: number;
    allowedAgents?: string[];
  };
  ancestry?: string[];
  ragFilter?: RagFilter | RagFilter[];
  taskCostBudget?: TaskCostBudgetSnapshot;
  taskType?: RoutingTaskType;
}

/** 运行图节点级检查点快照：用于故障/丢租约接管后从已完成节点之后精准恢复 */
export interface RunExecutionCheckpoint {
  nextNode: string;
  iteration: number;
  maxIterations: number;
  messages: LlmMessage[];
  toolCalls?: Array<{ id: string; stableCallId?: string; name: string; args: unknown }>;
  executionResults?: ExecutionResult[];
  resumeIndex?: number;
  taskPlan?: string[];
  taskIndex?: number;
  previousDraft?: string;
  reflectionRevisions?: number;
  finalAnswer?: string;
  structuredOutput?: unknown;
  outputRepairRetries?: number;
  outputValidationDone?: boolean;
  outputValidationError?: RunFailure;
  isMaxIterationError?: boolean;
  custom?: Record<string, unknown>;
  budget?: {
    remainingModelCalls: number;
    maxDepth: number;
    remainingChildRuns: number;
    allowedAgents?: string[];
  };
  ancestry?: string[];
  checkpointId?: string;
  checkpointUpdatedAt?: number;
  threadEnabled?: boolean;
  userInputText?: string;
  userPlainText?: string;
  quotaAccess?: {
    keyId?: string;
    userId?: string;
    accessQuota?: QuotaLimits;
  };
  ragFilter?: RagFilter | RagFilter[];
  taskCostBudget?: TaskCostBudgetSnapshot;
  taskType?: RoutingTaskType;
  otel?: {
    traceId: string;
    rootSpanId: string;
    sampled: boolean;
    startedAtMs: number;
    reportedUsage?: TokenUsage;
  };
  updatedAt: string;
}

/** 模型供应商报告的单轮用量，或同一次运行中已上报用量的合计。 */
export interface TokenUsage {
  /** 输入消息、历史上下文和工具定义等消耗的 token。 */
  inputTokens: number;
  /** 模型生成内容消耗的 token。 */
  outputTokens: number;
  /** 供应商报告的总 token，汇总时按轮累加。 */
  totalTokens: number;
}

/** 依据模型单价折算的费用明细。 */
export interface CostEstimate {
  /** 输入 token 折算费用 */
  inputCost: number;
  /** 输出 token 折算费用 */
  outputCost: number;
  /** 本次运行/调用折算总费用 */
  totalCost: number;
  /** 货币单位（如 'USD' / 'CNY'） */
  currency: string;
}

/** 当前调用方的限流与当日配额使用状态 */
export interface QuotaStatusResponse {
  enabled: boolean;
  budgetMode?: QuotaBudgetMode;
  subject: string;
  day: string;
  resetAt: string;
  limits: QuotaLimits;
  used: {
    tokens: number;
    cost: number;
    requests: number;
  };
  reserved?: {
    tokens: number;
    cost: number;
  };
  remaining: {
    tokens?: number;
    cost?: number;
  };
}

export interface Citation {
  ref: string;
  docId: string;
  chunkId: string;
  score: number;
  kind?: 'wiki';
  pageId?: string;
}

/**
 * 运行轨迹中的单个步骤实体 (Step)
 */
export interface Step {
  /** 最终回答使用的知识库引用。 */
  citations?: Citation[];
  /** 模型调用用量。null 表示本轮未上报，缺省表示步骤未记录模型调用。 */
  usage?: TokenUsage | null;
  /** 本步模型调用用途标记（plan / make_plan / review / synthesize / output_repair 等） */
  purpose?: ModelCallPurpose;
  /** 本轮模型规划调用耗时（毫秒） */
  modelDurationMs?: number;
  /** 本步骤实际执行成功的模型注册名（或 fallback 切换后的目标模型名） */
  model?: string;
  /** 本步骤的模型智能路由决策摘要 */
  routing?: RoutingDecision;
  /** 本步骤触发的预算接近上限提示/降级信息 */
  budgetWarning?: BudgetAlert;
  /** 本步骤缓存命中信息 */
  cache?: CacheHitInfo;
  /** 步骤类型 */
  type: StepType;
  /** 所在循环轮次（从 1 开始递增） */
  iteration: number;
  /** 能力名称（仅在 skill/tool/observe 相关步骤中存在） */
  name?: string;
  /** 工具来源分类（仅在 tool 步骤中存在，'builtin' | 'mcp'） */
  source?: 'builtin' | 'mcp';
  /** 已创建的委派运行 ID。 */
  childRunId?: string;
  /** 工具执行幂等键 */
  idempotencyKey?: string;
  /** 超时或中止后工具副作用结果是否未知 */
  outcomeUnknown?: boolean;
  /** 是否重放了幂等账本中的已有结果 */
  replayed?: boolean;
  /** 输入数据 */
  input?: unknown;
  /** 输出数据 */
  output?: unknown;
  /** 输出是否因超过 maxOutputChars 上限而被截断 */
  truncated?: boolean;
  /** 输出是否经过护栏或 PII 脱敏打码 */
  redacted?: boolean;
  /** 结构化错误信息 */
  error?: {
    code: string;
    message: string;
  };
  /** 对应的 tool_call_id，用于步骤与对话链路精准匹配 */
  toolCallId?: string;
  /** 步骤产生时的 ISO 时间戳 */
  timestamp: string;
}

/**
 * Agent 运行对外输出的稳定响应合同 (RunResult)
 * 【重要】：runId、output、steps、threadId 字段名称在合同中严格锁死，不得变更
 */
export interface RunResult {
  /** 运行状态 */
  status?: RunStatus;
  /** 安全脱敏后的失败原因 */
  failure?: RunFailure;
  /** 待人工审批的调用信息 */
  approval?: PendingApproval;
  /** 本运行各次规划调用耗时之和（毫秒） */
  modelDurationMs?: number;
  /** 本轮检索且最终回答引用的知识库切片。 */
  citations?: Citation[];
  /** 本次运行已记录的模型用量汇总 */
  usage?: TokenUsage;
  /** 按模型调用用途（plan / summary / memory_extraction 等）拆分的用量明细 */
  usageByPurpose?: Record<string, TokenUsage>;
  /** 依据已配置模型单价折算的费用明细 */
  cost?: CostEstimate;
  /** 本次运行单次任务成本预算摘要 */
  taskCostBudget?: TaskCostBudgetSnapshot;
  /** 本次运行最近一次路由决策摘要 */
  routing?: RoutingDecision;
  /** 运行期间产生的预算预警/降级通知列表 */
  budgetWarnings?: BudgetAlert[];
  /** 若本次运行命中了响应/语义缓存 */
  cache?: CacheHitInfo;
  /** 本次运行启动时锁定的 Agent 定义版本指纹 */
  definitionVersion?: AgentDefinitionVersionInfo;
  /** 本次运行的唯一 ID */
  runId: string;
  /** Agent 产出的最终文本结论 */
  output: string;
  /** 当 Agent 声明 outputSchema 且校验通过时，返回可直接消费的结构化 JSON 对象/值 */
  structuredOutput?: unknown;
  /** 完整的按发生时序排列的执行步骤列表 */
  steps: Step[];
  /** 所属多轮会话线程 ID */
  threadId: string;
}

/** 由业务鉴权层提供的运行访问范围。 */
export interface AgentRunAccess {
  scope?: string;
  /** 签名鉴权命中的调用方 keyId（用于按 keyId 维度的限流与配额隔离） */
  keyId?: string;
  /** 业务会话鉴权命中的用户 ID（模式 B，用于按 userId 维度的配额与追踪隔离） */
  userId?: string;
  /** 业务用户所属角色列表（模式 B，用于角色绑定匹配） */
  roles?: readonly string[];
  /** 业务用户所属部门（模式 B，用于部门绑定匹配） */
  department?: string;
  /** 是否具备访问控制与多租户配置管理权限（允许操作 /api/ai/access/*） */
  admin?: boolean;
  agents?: readonly string[];
  skills?: readonly string[];
  ragRead?: boolean;
  ingest?: boolean;
  approve?: boolean;
  /** 调用方强制 RAG 元数据/ACL 过滤条件（服务端强制叠加，不可被请求参数放宽） */
  ragFilter?: RagFilter;
  /** 调用方专属限流与日配额覆盖 */
  quota?: QuotaLimits;
}

/** 业务系统身份解析结果（模式 B：由 ai.access.resolveIdentity 返回） */
export interface BusinessIdentity {
  userId?: string;
  username?: string;
  displayName?: string;
  roles?: readonly string[];
  department?: string;
  scope?: string;
  admin?: boolean;
}

export type AccessSubjectType = 'user' | 'role' | 'department';

/** 租户（Scope）级动态治理策略 */
export interface ManagedScopePolicy {
  scope: string;
  displayName?: string;
  description?: string;
  enabled: boolean;
  defaultAgents?: string[];
  defaultSkills?: string[];
  ragFilter?: RagFilter;
  quota?: QuotaLimits;
  createdAt: string;
  updatedAt: string;
}

/** 模式 A：动态 API Key 存储记录（secret 可选 AES-256-GCM 加密落盘，对外永不直接返回明文） */
export interface ManagedApiKey {
  keyId: string;
  name?: string;
  description?: string;
  scope: string;
  secret: string;
  secretPreview: string;
  enabled: boolean;
  agents?: string[];
  skills?: string[];
  ragRead?: boolean;
  ingest?: boolean;
  approve?: boolean;
  admin?: boolean;
  ragFilter?: RagFilter;
  quota?: QuotaLimits;
  expiresAt?: string;
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** 对外脱敏后的 API Key 视图（包含静态只读与动态可管记录） */
export interface PublicApiKey {
  keyId: string;
  name?: string;
  description?: string;
  scope: string;
  source: 'static' | 'dynamic';
  secretPreview: string;
  encrypted?: boolean;
  enabled: boolean;
  agents?: string[];
  skills?: string[];
  ragRead?: boolean;
  ingest?: boolean;
  approve?: boolean;
  admin?: boolean;
  ragFilter?: RagFilter;
  quota?: QuotaLimits;
  expiresAt?: string;
  lastUsedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** 模式 B：业务账号 / 角色 / 部门与租户/权限/配额的动态绑定 */
export interface ManagedUserBinding {
  id: string;
  subjectType: AccessSubjectType;
  subjectId: string;
  displayName?: string;
  description?: string;
  scope?: string;
  enabled: boolean;
  agents?: string[];
  skills?: string[];
  ragRead?: boolean;
  ingest?: boolean;
  approve?: boolean;
  admin?: boolean;
  ragFilter?: RagFilter;
  quota?: QuotaLimits;
  createdAt: string;
  updatedAt: string;
}

/** 动态访问策略完整快照 */
export interface AccessPolicySnapshot {
  version: 1;
  updatedAt: string;
  scopes: Record<string, ManagedScopePolicy>;
  keys: Record<string, ManagedApiKey>;
  bindings: Record<string, ManagedUserBinding>;
}

/** 权限与配额模拟器返回结果 */
export interface AccessPreviewResult {
  allowed: boolean;
  reason?: string;
  mode: 'key' | 'user';
  access?: AgentRunAccess;
  effectiveQuota?: QuotaLimits;
  quotaSubject?: string;
  matchedScopePolicy?: ManagedScopePolicy;
  matchedBindings?: ManagedUserBinding[];
  sources: string[];
}

/** 持久化存储的完整运行链路。 */
export interface TraceRun extends RunResult {
  scope?: string;
  workerId?: string;
  /** 单调递增的领取所有权护栏令牌，用于阻止丢租约后的旧执行写入 */
  fencingToken?: number;
  lastJobId?: string;
  lastJobVersion?: number;
  /** 内部多副本活跃租约截止时间（ISO 字符串），对外 Trace/Run 详情自动剥离 */
  leaseExpiresAt?: string;
  /** 内部发起方配额归属上下文（供等待审批取消或运行中断时准确记账，对外自动剥离） */
  quotaContext?: {
    keyId?: string;
    userId?: string;
    accessQuota?: QuotaLimits;
  };
  /** 排队和等待线程期间保留，执行前按运行所有权原子转交。 */
  admissionReservation?: import('../governance/quota.interface').QuotaReservation;
  quotaSettlements?: Record<string, {
    reservation?: import('../governance/quota.interface').QuotaReservation;
    tokens: number;
    cost: number;
  }>;
  /** 内部已计入配额系统的累计用量基线（供暂停/恢复/取消/失败按增量精准记账，对外自动剥离） */
  quotaBilled?: {
    tokens: number;
    cost: number;
  };
  continuation?: RunContinuation;
  /** 内部节点级恢复检查点（对外自动剥离） */
  executionCheckpoint?: RunExecutionCheckpoint;
  /** 内部完整定义版本快照（对外自动剥离，保留 definitionVersion 与 resumeAudit 供审计） */
  definitionSnapshot?: AgentDefinitionSnapshot;
  /** 辅助模型调用账单明细（摘要、长期记忆提取等） */
  auxiliaryCalls?: AuxiliaryModelCallRecord[];
  /** 审批恢复版本校验与策略审计日志 */
  resumeAudit?: ApprovalResumeAuditEntry[];
  parentRunId?: string;
  rootRunId?: string;
  delegationDepth?: number;
  /** 执行本次运行的 Agent 名称 */
  agent: string;
  /** 调用方传入的初始入参 */
  input: unknown;
  /** 持久化记录乐观锁版本号，用于并发无长事务 CAS 更新校验 */
  version?: number;
  /** 记录创建时间（ISO 字符串） */
  createdAt: string;
  /** 最后更新时间（ISO 字符串） */
  updatedAt: string;
}

/**
 * 运行时旁路事件 (RuntimeEvent)
 * 用于在流式接口 (SSE) 中向客户端实时推送状态：
 * - start: 运行已启动并分配 runId
 * - delta: 字符或词级别的内容流式增量
 * - delta_reset: 清空当前轮临时文本增量（模型转为工具调用）
 * - step: 步骤完成事件（通知客户端当前处于哪个 plan/tool/final 阶段）
 * - status: 异步运行状态变更事件
 */
export type RuntimeEvent =
  | { type: 'start'; runId: string }
  | { type: 'delta'; content: string }
  | { type: 'delta_reset' }
  | { type: 'step'; step: Step; sequence?: number }
  | { type: 'warning'; warning: BudgetAlert }
  | { type: 'status'; status: RunStatus; approval?: PendingApproval; failure?: RunFailure };

/**
 * 大模型 Function Calling（工具调用）单项结构
 * 遵循 OpenAI-compatible 规范
 */
export interface LlmToolCall {
  /** 工具调用的唯一标识 ID，模型生成，如 'call_abc123' */
  id: string;
  /** 调用类型，固定为 'function' */
  type: 'function';
  /** 函数调用详细信息 */
  function: {
    /** 调用的目标函数/工具名称 */
    name: string;
    /** JSON 序列化后的实参字符串 */
    arguments: string;
  };
}

/**
 * 多模态文本内容块
 */
export interface LlmTextPart {
  type: 'text';
  text: string;
}

/**
 * 多模态图片内容块（支持 http(s) URL 或 data:image/*;base64,...）
 */
export interface LlmImageUrlPart {
  type: 'image_url';
  image_url: {
    url: string;
    detail?: 'auto' | 'low' | 'high';
  };
}

/**
 * 多模态文件附件内容块（支持 Base64 / URL / 已解析正文）
 */
export interface LlmFilePart {
  type: 'file';
  file: {
    filename?: string;
    mimeType: string;
    data?: string;
    url?: string;
    text?: string;
  };
}

/**
 * 单条多模态内容块联合类型
 */
export type LlmContentPart = LlmTextPart | LlmImageUrlPart | LlmFilePart;

/**
 * 用户消息内容（纯文本或多模态内容块数组）
 */
export type LlmUserContent = string | LlmContentPart[];

/**
 * 系统提示词消息 (system)
 */
export interface LlmSystemMessage {
  role: 'system';
  content: string;
}

/**
 * 用户消息 (user，支持纯文本或多模态图片/文件块)
 */
export interface LlmUserMessage {
  role: 'user';
  content: LlmUserContent;
}

/**
 * 普通文本或多模态输入消息（系统提示词 system 或 用户提问 user）
 */
export type LlmTextMessage = LlmSystemMessage | LlmUserMessage;

/**
 * 模型助手的原始回复消息 (assistant)
 *
 * 【ReAct 循环关键点】
 * 当模型决定调用工具时，其回复中包含 `tool_calls`。
 * 在后续 ReAct 轮次中，该 assistant 消息必须原封不动地放回消息历史，
 * 紧随其后必须是对应的 tool 消息，模型方能正确推演。
 */
export interface LlmAssistantMessage {
  /** 角色：'assistant' */
  role: 'assistant';
  /** 助手文本回复内容，进行工具调用时可能为 null */
  content: string | null;
  /** 模型产出的工具调用指令列表 */
  tool_calls?: LlmToolCall[];
}

/**
 * 工具执行结果消息 (tool)
 * 携带工具执行后的输出，并通过 tool_call_id 与上一条 assistant 消息中的对应 tool_call 严格关联
 */
export interface LlmToolMessage {
  /** 角色：'tool' */
  role: 'tool';
  /** 工具执行的序列化观察结果 */
  content: string;
  /** 对应的工具调用 ID */
  tool_call_id: string;
}

/**
 * 框架统一使用的对话消息联合类型
 */
export type LlmMessage = LlmTextMessage | LlmAssistantMessage | LlmToolMessage;

/**
 * 非流式模型调用的结构化返回结果
 */
export interface LlmChatResult {
  /** 本次调用实际命中的模型注册名（主备切备后为最终成功的模型名） */
  model?: string;
  /** 若本次调用经历过主备切备或熔断跳过，记录脱敏切备轨迹 */
  fallbacks?: LlmFallbackEvent[];
  /** 由模型供应商返回的实际 token 用量 */
  usage?: TokenUsage;
  /** 依据模型单价折算的费用明细 */
  cost?: CostEstimate;
  /** 模型智能路由决策摘要 */
  routing?: RoutingDecision;
  /** 预算接近上限提示/降级信息 */
  budgetWarning?: BudgetAlert;
  /** 响应/语义缓存命中信息 */
  cache?: CacheHitInfo;
  /** 简化、纯净的最终文本输出 */
  output: string;
  /** 原始 assistant 消息（含 tool_calls 等元数据），用于回放与多轮会话状态维护 */
  message?: LlmAssistantMessage;
}

/**
 * 单次模型调用时的可选参数覆盖项
 */
export interface LlmChatOptions {
  /** 指定使用的模型配置名称（对应 ai.llm.models 中的 key）；未指定时采用 ai.llm.default */
  model?: string;
  /** 透传给模型的工具/函数定义清单（OpenAI tools 格式） */
  tools?: unknown[];
  /** 是否启用流式输出：true 时返回 AsyncIterable<string>，false 时返回 Promise<LlmChatResult> */
  stream?: boolean;
  /** 用于取消上游模型请求的中止信号 */
  signal?: AbortSignal;
  /** 采样温度覆盖 */
  temperature?: number;
  /** 单次最大输出 token 数覆盖 */
  maxTokens?: number;
  /** 核采样概率阈值覆盖 */
  topP?: number;
  /** 单次调用超时时间（毫秒） */
  timeoutMs?: number;
}

/**
 * 大模型提供者统一接口契约 (LlmProvider)
 *
 * 【多厂商解耦设计】
 * 无论框架内置的 OpenAI-compatible 提供商，还是业务工程自定义实现的本地模型、私有网关或专有云模型，
 * 只要实现该接口，均可无缝接入 Agent 运行时与 Planner 服务。
 */
export interface LlmProvider {
  /**
   * 发起多轮对话请求
   *
   * @param messages 历史对话消息列表
   * @param options 调用选项（如模型名、工具清单、流式开关等）
   * @returns 非流式调用返回完整结果 Promise，流式调用返回异步文本分块迭代器
   */
  chat(
    messages: LlmMessage[],
    options?: LlmChatOptions,
  ): Promise<LlmChatResult> | AsyncIterable<string>;
}

/**
 * 文本向量化提供者契约 (EmbeddingProvider)
 *
 * 【统一向量化协议】
 * 支持批量输入文本，返回相同数量和顺序的高维向量。
 */
export interface EmbeddingProvider {
  /**
   * 将一组文本批量计算为向量
   *
   * @param texts 待向量化的文本数组
   * @returns 对应文本的高维向量浮点数数组列表 (number[][])
   */
  embed(texts: string[]): Promise<number[][]>;
}

export interface ThreadSummary {
  threadId: string;
  title?: string;
  agent?: string;
  messageCount: number;
  summarizedCount: number;
  hasSummary: boolean;
  estimatedTokens: number;
  createdAt?: number;
  updatedAt: number;
}

export interface ThreadDetail extends ThreadSummary {
  summary?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface AgentConfigResponse {
  threadEnabled: boolean;
  maxIterations: number;
  toolConcurrency?: number;
  memory: {
    maxTurns: number;
    maxContextTokens?: number;
    summarization?: {
      enabled: boolean;
      model?: string;
      triggerTokens: number;
      keepRecentMessages: number;
      maxSummaryChars: number;
    };
    longTerm?: LongTermMemoryConfigSummary;
  };
  tools?: {
    timeoutMs: number;
    maxOutputChars: number;
    http: {
      enabled: boolean;
      allowedHosts: string[];
      allowedMethods: string[];
      allowPrivateNetworks: boolean;
      timeoutMs: number;
      maxResponseBytes: number;
    };
    sql: {
      enabled: boolean;
      maxRows: number;
      timeoutMs: number;
      allowedTables?: string[];
    };
  };
  llm: {
    default: string | null;
    models: string[];
    fallbacks?: string[];
    pricingModels?: string[];
    routing?: {
      strategy: RoutingStrategy;
      byPurpose?: Record<string, RoutingStrategy>;
      tasks?: string[];
      budget?: {
        enabled: boolean;
        warningThresholdRatio: number;
        action: BudgetNearLimitAction;
        downgradeModels?: string[];
      };
    };
    circuitBreaker?: {
      enabled: boolean;
      failureThreshold: number;
      cooldownMs: number;
      halfOpenMaxCalls: number;
    };
  };
  cache?: {
    enabled: boolean;
    driver: 'memory' | 'redis';
    response: { enabled: boolean; ttlMs: number; maxEntries: number };
    semantic: { enabled: boolean; ttlMs: number; maxEntries: number; similarityThreshold: number };
    embedding: { enabled: boolean; ttlMs: number; maxEntries: number };
  };
  taskCostBudget?: {
    maxCostPerTask?: number;
    maxTokensPerTask?: number;
    warningRatio: number;
    nearLimitAction: BudgetNearLimitAction;
  };
  embedding: {
    default: string | null;
    models: string[];
  };
  rag: {
    mode: 'rag' | 'wiki' | 'hybrid';
    topK: number;
    chunk: {
      size: number;
      overlap: number;
      strategy?: ChunkStrategy;
      prependHeading?: boolean;
    };
    tool: {
      name: string;
      description: string;
    };
    wiki: {
      model: string | null;
    };
    source: {
      driver: 'file' | 'mysql';
      collection?: string;
    };
    vector: {
      driver: 'file' | 'mysql' | 'qdrant';
      namespace?: string;
      dimensions?: number;
    };
    rerank?: {
      enabled: boolean;
      provider: RagRerankProviderType | 'custom';
      model?: string;
      candidateTopK?: number;
      minScore?: number;
      fallbackOnError: boolean;
    };
    acl?: {
      enforceScope: boolean;
      scopeField: string;
      publicScopeValue?: string;
      denyUnscoped: boolean;
    };
    tagging?: {
      enabled: boolean;
      rulesCount: number;
      llmEnabled: boolean;
      llmModel?: string;
      llmLevel?: 'doc' | 'chunk' | 'both';
      taxonomyCount?: number;
      strictTaxonomy?: boolean;
      hasCustomTagger?: boolean;
    };
    parsers?: {
      maxFileSizeBytes: number;
      hasCustom: boolean;
      customExtensions?: string[];
    };
  };
  mcp: {
    enabled: boolean;
    servers: string[];
    server?: {
      enabled: boolean;
      name: string;
      version: string;
      endpoint: string;
      exposeSkills: boolean | string[];
      exposeAgents: boolean | string[];
      exposeTools: boolean | string[];
      exposeResources: boolean;
      exposePrompts: boolean;
      hasTokens: boolean;
    };
  };
  guardrail: {
    enabled: boolean;
    output?: {
      enabled: boolean;
      action: 'block' | 'redact';
    };
    toolOutput?: {
      enabled: boolean;
      action: 'block' | 'redact';
    };
    toolInput?: {
      enabled: boolean;
    };
    pii?: {
      enabled: boolean;
      mode: 'mask' | 'tag';
      types: string[];
      scopes: string[];
    };
  };
  quota?: {
    enabled: boolean;
    driver: 'memory' | 'redis';
    hasDefault: boolean;
    scopes: string[];
    keys: string[];
    agents: string[];
  };
  access?: {
    managementEnabled: boolean;
    storeDriver: string;
    hasStaticKeys: boolean;
    hasAuthorize: boolean;
    hasResolveIdentity: boolean;
    encryptionEnabled: boolean;
    dynamicCounts: {
      scopes: number;
      keys: number;
      bindings: number;
    };
  };
  observability?: ObservabilityConfigSummary;
  triggers?: TriggerConfigSummary;
}

export type PlanActionType = PlanAction['type'];
export type ExecuteError = NonNullable<ExecutionResult['error']>;
export type ExecuteResult = ExecutionResult;
export type AgentStreamEvent = RuntimeEvent;

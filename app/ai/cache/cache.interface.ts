import type {
  AgentRunAccess,
  CacheIsolationContext,
  CacheLayerName,
  CostEstimate,
  LlmAssistantMessage,
  LlmMessage,
  ModelCallPurpose,
  TokenUsage,
} from '../contracts';
import type { RagFilter } from '../rag/rag.interface';

export const AI_CACHE_STORE = Symbol('AI_CACHE_STORE');

/** 构造四维缓存隔离上下文的输入参数 */
export interface CacheIsolationInput {
  /** 租户标识（未配置时归入 '__global__'） */
  tenant?: string;
  /** 租户别名（与 AgentRunAccess.scope 对齐） */
  scope?: string;
  /** 调用方完整访问权限（自动归一化并计算权限指纹） */
  access?: AgentRunAccess;
  /** 可选显式权限标签/上下文（如自定义权限列表、额外 ragFilter、目标 Agent/工具集） */
  permissions?: {
    userId?: string;
    keyId?: string;
    roles?: readonly string[];
    department?: string;
    admin?: boolean;
    agents?: readonly string[];
    skills?: readonly string[];
    tools?: readonly string[];
    ragRead?: boolean;
    ingest?: boolean;
    approve?: boolean;
    ragFilter?: RagFilter | readonly (RagFilter | undefined | null)[];
    agent?: string;
    extra?: Record<string, unknown>;
  };
  /** 模型注册名或已解析的模型版本字符串 */
  modelKey?: string;
  /** 显式模型版本号（覆盖配置解析值） */
  modelVersion?: string;
  /** 知识库版本号（缺省为 'kb:none'） */
  kbVersion?: string;
}

/** 通用响应缓存条目载荷 */
export interface CachedModelResponse {
  output: string;
  message?: LlmAssistantMessage;
  model: string;
  usage?: TokenUsage;
  cost?: CostEstimate;
  createdAt: number;
}

/** 底层缓存条目元数据（用于按维度精确失效与淘汰） */
export interface CacheEntryEnvelope<T = unknown> {
  key: string;
  layer: CacheLayerName;
  isolation: CacheIsolationContext;
  semanticGroupKey?: string;
  queryText?: string;
  vector?: number[];
  value: T;
  createdAt: number;
  expiresAt: number;
  lastAccessedAt: number;
}

/** 缓存失效过滤条件（空条件表示清空全部） */
export interface CacheInvalidateFilter {
  layer?: CacheLayerName | 'all';
  tenant?: string;
  permissionHash?: string;
  modelVersion?: string;
  kbVersion?: string;
}

/** 缓存底层存储契约（支持内存 LRU 与 Redis 后端） */
export interface CacheBackendStore {
  readonly driver: 'memory' | 'redis';
  get<T>(layer: CacheLayerName, key: string, now?: number): Promise<CacheEntryEnvelope<T> | null>;
  set<T>(entry: CacheEntryEnvelope<T>, maxEntries: number, maxEntriesPerPartition?: number): Promise<{ evicted: number }>;
  listSemanticPartition<T>(partitionKey: string, semanticGroupKey: string, now?: number): Promise<CacheEntryEnvelope<T>[]>;
  invalidate(filter?: CacheInvalidateFilter): Promise<Record<CacheLayerName, number>>;
  count(layer: CacheLayerName, now?: number): Promise<number>;
  clear(): Promise<void>;
}

/** 响应/语义缓存查找入参 */
export interface ResponseCacheLookupInput {
  isolation: CacheIsolationContext;
  messages: LlmMessage[];
  purpose?: ModelCallPurpose;
  tools?: unknown[];
  outputSchema?: Record<string, unknown>;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  bypass?: boolean;
  /** 语义缓存允许开关（某些有工具上下文的规划调用可单独关闭语义匹配） */
  allowSemantic?: boolean;
  /** Embedding 缓存计算语义向量时使用的隔离上下文（若未指定则复用 isolation 并替换 modelVersion） */
  embeddingModelVersion?: string;
}

/** 响应/语义缓存写入入参 */
export interface ResponseCacheStoreInput extends ResponseCacheLookupInput {
  response: CachedModelResponse;
  hasToolCalls?: boolean;
}

/** 响应/语义缓存查找命中结果 */
export interface ResponseCacheLookupResult {
  hit: boolean;
  layer?: 'response' | 'semantic';
  key?: string;
  similarity?: number;
  response?: CachedModelResponse;
  isolation: CacheIsolationContext;
}

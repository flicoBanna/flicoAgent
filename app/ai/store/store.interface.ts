import type { TraceRun } from '../contracts';
import type { RagFilter } from '../rag/rag.interface';

/**
 * TraceStore 依赖注入标识 (Token)
 *
 * 【接口与实现解耦】
 * Runtime 与 TraceService 仅依赖 TRACE_STORE 符号 Token 注入的抽象接口，
 * 框架底层或业务 demo 可自由替换为文件存储、SQLite、Redis 或远程对象存储，而无需修改上层逻辑。
 */
export const TRACE_STORE = Symbol('TRACE_STORE');

export interface TraceListQuery {
  scope?: string;
  agents?: readonly string[];
  offset: number;
  limit: number;
}

/**
 * 运行链路追踪存储契约 (TraceStore)
 *
 * 【跨请求与跨重启持久化】
 * 负责保存与读取 Agent 的全量运行轨迹（包含 runId、输入参数、执行轮次步骤、最终回答等）。
 */
export interface SaveWithVersionOptions {
  /** 期望的当前版本号（乐观并发控制）；不匹配时抛出 OptimisticLockError */
  expectedVersion?: number;
}

export interface TraceStore {
  /**
   * 保存（新增或覆盖）一条运行记录
   *
   * @param run 完整的 TraceRun 实体
   * @param options 可选版本校验选项
   */
  save(run: TraceRun, options?: SaveWithVersionOptions): Promise<void>;

  /**
   * 根据 runId 检索历史运行记录
   *
   * @param runId 运行唯一标识符
   * @returns 匹配的 TraceRun 记录，未找到时返回 null
   */
  load(runId: string): Promise<TraceRun | null>;

  /**
   * 按 scope 与可选 Agent 白名单分页列出历史运行记录（按创建时间倒序）
   */
  list?(query: TraceListQuery): Promise<TraceRun[]>;

  /**
   * 跨实例/跨进程按 runId 串行化互斥锁（分布式存储用 Redis 锁 / MySQL GET_LOCK / 文件独占锁实现），
   * 保障审批领取、取消与状态转移的原子性。
   */
  withRunLock?<T>(runId: string, task: () => Promise<T>): Promise<T>;

  /**
   * 原子读取-修改-写回指定运行记录（支持分布式锁/事务/CAS 的存储可直接实现）。
   * 若记录不存在则返回 null。
   */
  update?(
    runId: string,
    updater: (run: TraceRun) => TraceRun | void | Promise<TraceRun | void>,
  ): Promise<TraceRun | null>;
}

/**
 * 记忆消息条目契约
 */
export interface MemoryEntry {
  /** 消息所属角色：仅记录用户提问与助手最终答复 */
  role: 'user' | 'assistant';
  /** 消息正文文本 */
  content: string;
}

export interface MemoryListQuery {
  scope?: string;
  /** 可选精确过滤指定 Agent 的会话线程 */
  agent?: string;
  /** 可选调用方允许访问的 Agent 白名单 */
  agents?: readonly string[];
  offset: number;
  limit: number;
}

/**
 * 线程会话检查点契约 (ThreadCheckpoint)
 *
 * 【轻量持久化设计】
 * 仅保存多轮对话历史消息 turns 及可选历史摘要/元数据，不存储中间复杂工具调用与观察步骤 (steps)
 */
export interface ThreadCheckpoint {
  /** 线程存储唯一标识符（无 scope 时等于 threadId，有 scope 时为内部作用域 hash 键） */
  threadId: string;
  /** 对外展示的原始线程 ID（用于列表与详情响应，避免暴露内部 hash 键） */
  publicThreadId?: string;
  /** 所属调用方隔离作用域 */
  scope?: string;
  /** 可选线程标题（支持重命名或首轮自动提取） */
  title?: string;
  /** 最近一次运行该线程的 Agent 名称 */
  agent?: string;
  /** 历史上参与过该线程的 Agent 集合（跨 Agent 续聊时用于严格权限审计与白名单隔离） */
  agents?: string[];
  /** 历史对话消息序列 */
  messages: MemoryEntry[];
  /** 早期对话增量摘要（保留关键约束、偏好与决策） */
  summary?: string;
  /** 从即将滑出窗口或摘要降级/裁剪的早期对话中确定性抽取并常驻保留的硬性约束 */
  pinnedConstraints?: string[];
  /** 已压缩至 summary 的累计历史消息条数 */
  summarizedCount?: number;
  /** 创建时间毫秒戳 */
  createdAt?: number;
  /** 最近更新时间毫秒戳 (Date.now()) */
  updatedAt: number;
  /** 乐观锁版本号（递增） */
  version?: number;
}

/**
 * MemoryStore 依赖注入标识 (Token)
 */
export const MEMORY_STORE = Symbol('MEMORY_STORE');

/**
 * 会话上下文与长期记忆存储契约 (MemoryStore)
 *
 * 【跨请求会话持久化】
 * 负责保存、读取、列举与删除 Thread 的多轮对话检查点
 */
export interface MemoryStore {
  /** The driver atomically compares expectedVersion, including first writes. */
  readonly supportsOptimisticConcurrency?: boolean;
  /**
   * 保存（新增或覆盖）指定线程的检查点
   *
   * @param checkpoint 线程检查点数据
   * @param options 可选版本校验选项
   */
  save(checkpoint: ThreadCheckpoint, options?: SaveWithVersionOptions): Promise<void>;

  /**
   * 根据 threadId 读取历史会话检查点
   *
   * @param threadId 线程标识
   * @returns 匹配的检查点数据，未找到时返回 null
   */
  load(threadId: string): Promise<ThreadCheckpoint | null>;

  /**
   * 按 scope 分页列举历史会话线程检查点（按 updatedAt 倒序）
   */
  list?(query: MemoryListQuery): Promise<ThreadCheckpoint[]>;

  /**
   * 删除指定线程的会话历史记录
   *
   * @param threadId 线程标识
   */
  delete?(threadId: string): Promise<void>;

  /**
   * 协调同一线程的并发轮次执行（跨实例存储可用分布式锁实现）
   */
  runTurn?<T>(threadId: string, task: () => Promise<T>): Promise<T>;
}

/**
 * 向量存储依赖注入标识 (Token)
 */
export const VECTOR_STORE = Symbol('VECTOR_STORE');

/**
 * 单条向量记录契约
 */
export interface VectorRecord {
  /** 唯一分块 ID */
  id: string;
  /** 所属文档或文件唯一标识 */
  docId: string;
  /** 索引所属来源的键。旧文件索引可从 meta.filePath 和 docId 推断。 */
  root?: string;
  /** 分块文本原始内容 */
  text: string;
  /** 计算得到的高维向量数据 */
  embedding: number[];
  /** 自定义元数据（如文件路径、标题、分块位置等） */
  meta?: Record<string, unknown>;
}

export type IndexedChunk = Pick<VectorRecord, 'id' | 'docId' | 'text' | 'meta'>;

export type KnowledgeKind = 'rag' | 'wiki';

export function knowledgeKind(chunk: IndexedChunk): KnowledgeKind {
  return chunk.meta?.kind === 'wiki' ? 'wiki' : 'rag';
}

export function wikiOwner(chunk: IndexedChunk): string | undefined {
  const wiki = chunk.meta?.wiki as { ownerDocId?: unknown } | undefined;
  return knowledgeKind(chunk) === 'wiki' && typeof wiki?.ownerDocId === 'string' ? wiki.ownerDocId : undefined;
}

export interface IndexedDocument {
  docId: string;
  chunks: number;
}

export interface VectorChunkListOptions {
  /** 可选按文档 ID 精确筛选 */
  docId?: string;
  /** 可选按知识类型筛选，默认 'rag' */
  kind?: KnowledgeKind;
  /** 可选元数据/ACL 过滤条件 */
  filter?: RagFilter | readonly RagFilter[];
  /** 可选分页偏移 */
  offset?: number;
  /** 可选返回条数上限 */
  limit?: number;
}

/**
 * 向量检索命中结果契约
 */
export interface VectorQueryResult {
  /** 分块唯一 ID */
  id: string;
  /** 所属文档唯一标识 */
  docId: string;
  /** 命中分块文本内容 */
  text: string;
  /** 语义相似度得分（例如余弦相似度，值域通常在 -1 到 1 或 0 到 1） */
  score: number;
  /** 携带的自定义元数据 */
  meta?: Record<string, unknown>;
}

export interface VectorStoreCapabilities {
  /** 是否支持单文档原子替换（replaceDocument / publishDocumentVersion） */
  atomicReplaceDocument?: boolean;
  /** 是否支持目录级全量索引原子切换（syncDirectory / switchIndexVersion） */
  atomicSyncDirectory?: boolean;
  /** 是否支持基于显式版本号的索引构建与切换 */
  versionedSwitch?: boolean;
}

/**
 * 向量索引存储契约 (VectorStore)
 *
 * 【跨请求持久化】
 * 统一管理文档切片的高维向量与元数据存储，支撑 RAG 近邻相似度查询。
 */
export interface VectorStore {
  readonly rebuildJobsPath?: string;
  /** 驱动原子性能力声明（便于运行时拒绝不安全的先删后写降级） */
  readonly capabilities?: VectorStoreCapabilities;
  /**
   * 批量写入或更新向量切片记录
   *
   * @param records 待持久化的向量记录数组
   */
  upsert(records: VectorRecord[]): Promise<void>;

  /**
   * 根据查询向量检索 TopK 相似片段
   *
   * @param embedding 查询语句的目标高维向量
   * @param topK 返回的最相似结果条数
   * @returns 匹配的向量结果切片列表（按 score 降序排列）
   */
  query(
    embedding: number[],
    topK: number,
    root?: string,
    kind?: KnowledgeKind,
    filter?: RagFilter | readonly RagFilter[],
  ): Promise<VectorQueryResult[]>;
  /** 同一索引快照中的两路独立排名。 */
  queryHybrid?(
    embedding: number[],
    topK: number,
    root: string,
    filter?: RagFilter | readonly RagFilter[],
  ): Promise<Record<KnowledgeKind, VectorQueryResult[]>>;

  /** 原子替换此来源的索引，保留本次处理失败的文档。root 是绝对目录或配置来源的键。 */
  syncDirectory?(root: string, records: VectorRecord[], retain: ReadonlySet<string>): Promise<void>;
  /** 仅统计原文切片。删除接口同步删除该原文生成的 Wiki 章节。 */
  documents?(root: string): Promise<IndexedDocument[]>;
  removeDocument?(root: string, docId: string): Promise<number>;
  /** 按精确切片 ID 批量删除旧记录（用于自定义驱动“先写新版本再删旧版本”两阶段提交）。 */
  deleteChunks?(root: string, ids: readonly string[]): Promise<number>;
  /** 原子替换单个文档的切片记录（并清理该文档所属旧 Wiki 章节），不影响同来源其他文档。 */
  replaceDocument?(root: string, docId: string, records: VectorRecord[]): Promise<void>;
  /** 发布带版本标识的单文档新切片集合并原子切换到新版本，失败不得破坏旧版本可见性。 */
  publishDocumentVersion?(root: string, docId: string, version: string, records: VectorRecord[]): Promise<void>;
  /** 全量构建完成后将指定版本号的整套索引原子切换为活跃读取版本。 */
  switchIndexVersion?(root: string, version: string, records: VectorRecord[], retain: ReadonlySet<string>): Promise<void>;
  loadChunk?(root: string, id: string): Promise<IndexedChunk | null>;
  /** 按条件列举当前来源下的切片（支持在线打标与文档切片浏览）。 */
  listChunks?(root: string, options?: VectorChunkListOptions): Promise<IndexedChunk[]>;
  /** 原地更新指定切片的元数据（不重算向量、不改变 chunkId 与引用哈希），返回实际更新条数。 */
  updateChunksMeta?(
    root: string,
    updates: Array<{ id: string; meta: Record<string, unknown> }>,
  ): Promise<number>;
  /** 获取已发布的 Wiki 章节及其依据。自定义 Wiki 后端须在 TopK 前按 kind 过滤。 */
  wikiChunks?(root: string): Promise<IndexedChunk[]>;
  /**
   * 跨实例/跨进程按 (root, docId) 串行化互斥锁（文件独占锁 / MySQL GET_LOCK / 共享锁），
   * 保证文档归属校验、原文持久化与索引替换的原子性，避免多实例并发覆盖其他租户文档。
   */
  withDocumentLock?<T>(root: string, docId: string, task: () => Promise<T>): Promise<T>;
}

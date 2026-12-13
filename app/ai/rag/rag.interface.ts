/**
 * 文档切片实体 (Chunk)
 */
export interface Chunk {
  /** 切片文本内容 */
  text: string;
  /** 附加元数据（如位置索引、文件来源、标题路径等） */
  meta?: Record<string, unknown>;
}

/**
 * 文档切分器契约 (Chunker)
 *
 * 业务侧可通过 ai.rag.chunker.use 注入自定义切分实现
 */
export interface Chunker {
  /**
   * 将给定长文本切分为 Chunk 片段数组
   *
   * @param text 输入全文
   * @param meta 基础元数据
   */
  chunk(text: string, meta?: Record<string, unknown>): Chunk[];
}

export type RagMode = 'rag' | 'wiki' | 'hybrid';

export type RagSourceDriver = 'file' | 'mysql';

export type ChunkStrategy = 'fixed' | 'markdown';

export type DocumentFormat =
  | 'md'
  | 'txt'
  | 'json'
  | 'csv'
  | 'tsv'
  | 'html'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'custom';

export interface ParsedDocument {
  /** 解析后的正文文本 */
  text: string;
  /** 识别出的文档格式 */
  format: DocumentFormat;
  /** 文档解析器提取的结构化元数据（如 title、author、keywords、pages、sheets 等） */
  metadata: Record<string, unknown>;
}

export interface DocumentParseContext {
  docId?: string;
  filename?: string;
  extension?: string;
  mimeType?: string;
}

export type DocumentParserFn = (
  buffer: Buffer,
  context: DocumentParseContext,
) => ParsedDocument | string | Promise<ParsedDocument | string>;

export interface DocumentParser {
  parse(buffer: Buffer, context: DocumentParseContext): ParsedDocument | string | Promise<ParsedDocument | string>;
}

export interface RagParsersOptions {
  /** 单文件最大字节数，默认 15MB */
  maxFileSizeBytes?: number;
  /** 按扩展名覆盖/扩展文档解析器（如 { '.pdf': myPdfParser }） */
  byExtension?: Record<string, DocumentParserFn | DocumentParser>;
  /** 全局自定义文档解析器（实例、构造器或工厂函数） */
  use?: DocumentParser
    | (new (options?: RagParsersOptions) => DocumentParser)
    | ((options?: RagParsersOptions) => DocumentParser);
}

/**
 * 标签来源标识
 */
export type TagSource = 'frontmatter' | 'parser' | 'rule' | 'llm' | 'manual' | 'custom';

/**
 * 规则打标器单条规则定义 (TagRule)
 */
export interface TagRule {
  /** 规则唯一标识 */
  id?: string;
  /** 规则说明 */
  description?: string;
  /** 规则命中后赋予的标签列表 */
  tags: string[];
  /** 作用层级：'doc'（整篇文档与所有切片继承）、'chunk'（仅命中的切片）、'both'（默认 'both'） */
  scope?: 'doc' | 'chunk' | 'both';
  /** 按 docId 前缀匹配 */
  docIdPrefix?: string | string[];
  /** 按 docId 正则匹配 */
  docIdPattern?: string | RegExp;
  /** 按文档格式匹配（如 ['pdf', 'docx', 'xlsx']） */
  formats?: string[];
  /** 按关键词匹配正文 */
  keywords?: string[];
  /** 关键词匹配模式：'any'（任一命中，默认）或 'all'（全部命中） */
  matchMode?: 'any' | 'all';
  /** 按正则表达式匹配正文 */
  patterns?: Array<string | RegExp>;
  /** 按标题路径（headingPath / heading）匹配 */
  headingPatterns?: Array<string | RegExp>;
  /** 按已有元数据字段匹配 */
  metadata?: Record<string, RagFilterScalar | RagFilterScalar[]>;
  /** 是否区分大小写，默认 false */
  caseSensitive?: boolean;
  /** 是否启用，默认 true */
  enabled?: boolean;
}

/**
 * 入库阶段 LLM 自动打标签配置 (RagLlmTaggingOptions)
 */
export interface RagLlmTaggingOptions {
  /** 是否在入库阶段启用 LLM 自动打标，默认 false */
  enabled?: boolean;
  /** 指定使用的 ai.llm.models 模型名，缺省使用 ai.llm.default */
  model?: string;
  /** 打标粒度：'doc'（文档级，默认）、'chunk'（逐片批量）、'both'（文档+切片） */
  level?: 'doc' | 'chunk' | 'both';
  /** 可选候选标签词表，引导模型优先从中选择 */
  taxonomy?: string[];
  /** 是否严格限制仅输出 taxonomy 内的标签，默认 false */
  strictTaxonomy?: boolean;
  /** 附加提示词要求 */
  prompt?: string;
  /** 单篇文档最多提取的 LLM 标签数，默认 5 */
  maxDocTags?: number;
  /** 单个切片最多提取的 LLM 标签数，默认 4 */
  maxChunkTags?: number;
  /** 切片级批量打标每批切片数，默认 8 */
  chunkBatchSize?: number;
  /** 文档级打标送入 LLM 的最大正文字符数，默认 4000 */
  maxDocChars?: number;
  /** 模型异常时是否优雅降级跳过而不阻断入库，默认 true */
  fallbackOnError?: boolean;
  /** 自定义 LLM 打标实现 */
  use?: RagTaggerProvider
    | (new (options?: RagTaggingOptions) => RagTaggerProvider)
    | ((options?: RagTaggingOptions) => RagTaggerProvider);
}

export interface TaggingInput {
  docId: string;
  text: string;
  format?: DocumentFormat;
  docMetadata?: Record<string, unknown>;
  chunks: Array<{ index: number; id?: string; text: string; meta?: Record<string, unknown> }>;
}

export interface TaggingOutput {
  docTags?: string[];
  chunkTags?: Record<number, string[]>;
  matchedRules?: {
    doc?: string[];
    chunks?: Record<number, string[]>;
  };
}

export interface RagTaggerProvider {
  tag(input: TaggingInput): Promise<TaggingOutput> | TaggingOutput;
}

/**
 * RAG 智能打标总配置 (RagTaggingOptions)
 */
export interface RagTaggingOptions {
  /** 是否启用入库自动打标（配置了 rules / llm.enabled / use 时默认启用） */
  enabled?: boolean;
  /** 规则打标器规则清单 */
  rules?: TagRule[];
  /** LLM 自动打标配置 */
  llm?: RagLlmTaggingOptions;
  /** 单文档最大总标签数，默认 20 */
  maxTagsPerDoc?: number;
  /** 单切片最大总标签数，默认 16 */
  maxTagsPerChunk?: number;
  /** 是否统一转小写，默认 false */
  lowercase?: boolean;
  /** 业务自定义打标器（实例、构造器或工厂函数） */
  use?: RagTaggerProvider
    | (new (options?: RagTaggingOptions) => RagTaggerProvider)
    | ((options?: RagTaggingOptions) => RagTaggerProvider);
}

export type RagFilterScalar = string | number | boolean;

/**
 * 通用元数据字段过滤条件
 */
export interface RagFilterCondition {
  /** 精确匹配单个标量值，或字段为数组时包含该值 */
  eq?: RagFilterScalar;
  /** 集合匹配：字段值（或字段数组任一元素）命中列表中任一项 */
  in?: RagFilterScalar[];
  /** 全包含匹配：字段数组必须包含列表中所有项 */
  containsAll?: RagFilterScalar[];
  /** 数值或 ISO 时间戳下界（含） */
  gte?: number | string;
  /** 数值或 ISO 时间戳上界（含） */
  lte?: number | string;
  /** 数值或 ISO 时间戳下界（不含） */
  gt?: number | string;
  /** 数值或 ISO 时间戳上界（不含） */
  lt?: number | string;
}

/**
 * RAG 元数据与 ACL 检索过滤条件 (RagFilter)
 *
 * 多层来源（全局 ACL、AgentRunAccess、AgentDefinition、请求参数）按逻辑 AND 交集叠加，
 * 任何外层参数均不可放宽服务端强制约束。
 */
export interface RagFilter {
  /** 精确限定允许命中的文档 ID 列表 */
  docIds?: string[];
  /** 限定允许命中的文档 ID 路径前缀 */
  docIdPrefix?: string;
  /** 作用域隔离条件（匹配 meta.scope 或 meta.tenant） */
  scope?: string;
  /** 租户标识过滤（匹配 meta.tenant 或 meta.scope） */
  tenant?: string;
  /** 部门过滤（匹配 meta.department，支持单值或列表） */
  department?: string | string[];
  /** 标签过滤（匹配 meta.tags，任一命中即匹配） */
  tags?: string[];
  /** 生效时间点检查（ISO 字符串或毫秒时间戳）：要求 effectiveFrom <= effectiveAt <= effectiveTo */
  effectiveAt?: string | number;
  /** 通用元数据字段条件映射 */
  metadata?: Record<string, RagFilterScalar | RagFilterScalar[] | RagFilterCondition>;
}

/**
 * RAG 全局 ACL 策略配置
 */
export interface RagAclOptions {
  /** 是否强制按调用方 scope 隔离召回（默认 false，保持向后兼容） */
  enforceScope?: boolean;
  /** 用于匹配调用方 scope 的文档元数据字段名，默认 'scope' */
  scopeField?: string;
  /** 公开文档标记值（如 'public'）：当文档该字段等于此值时对所有调用方可见 */
  publicScopeValue?: string;
  /** 当 enforceScope 为 true 且请求未提供 scope 时是否默认拒绝（fail-closed），默认 true */
  denyUnscoped?: boolean;
}

/**
 * 重排输入候选文档
 */
export interface RerankDocument {
  id: string;
  docId: string;
  text: string;
  score: number;
  meta?: Record<string, unknown>;
}

/**
 * 重排单项输出得分
 */
export interface RerankResultItem {
  /** 对应输入 documents 数组的 0-based 下标 */
  index: number;
  /** 重排相关性得分（数值越大越相关） */
  relevanceScore: number;
}

/**
 * 检索重排提供者契约 (RerankerProvider)
 */
export interface RerankerProvider {
  rerank(
    query: string,
    documents: RerankDocument[],
    options?: { topN?: number; model?: string; signal?: AbortSignal },
  ): Promise<RerankResultItem[]>;
}

export type RagRerankProviderType = 'http' | 'lexical';

/**
 * RAG 重排配置 (RagRerankOptions)
 */
export interface RagRerankOptions {
  /** 是否启用重排，默认 false */
  enabled?: boolean;
  /** 内置重排驱动：'http'（外部 /rerank 接口）或 'lexical'（零依赖中英文词法+向量融合重排） */
  provider?: RagRerankProviderType;
  /** HTTP Rerank 接口 URL（兼容 Cohere / Jina / SiliconFlow / TEI / DashScope 协议） */
  url?: string;
  /** HTTP Rerank 鉴权 API Key（Bearer Token） */
  apiKey?: string;
  /** 重排模型名称 */
  model?: string;
  /** 附加 HTTP 请求头 */
  headers?: Record<string, string>;
  /** 粗排阶段拉取的候选切片数量，缺省为 Math.max(topK * 3, 12) */
  candidateTopK?: number;
  /** 重排最低相关性得分阈值，低于该值的切片将被过滤 */
  minScore?: number;
  /** HTTP 重排超时时间（毫秒），默认 10000 */
  timeoutMs?: number;
  /** 重排调用失败或超时时是否自动降级返回粗排结果，默认 true */
  fallbackOnError?: boolean;
  /** 业务自定义重排实现（实例、构造函数或工厂函数） */
  use?: RerankerProvider
    | (new (options?: RagRerankOptions) => RerankerProvider)
    | ((options?: RagRerankOptions) => RerankerProvider);
}

export interface RagSourceOptions {
  /** 原文来源驱动，默认 'file' */
  driver?: RagSourceDriver;
  /** MySQL 原文表 flico_rag_documents 中的集合名 */
  collection?: string;
}

/**
 * RAG 检索增强可配置选项 (RagOptions)
 */
export interface RagOptions {
  /** 多副本共享的可写任务目录，所有副本需挂载同一文件系统。 */
  rebuildJobsPath?: string;
  mode?: RagMode;
  wiki?: {
    /** ai.llm.models 中用于编译 Wiki 的模型，默认使用 ai.llm.default。 */
    model?: string;
  };
  /** 原文来源配置 */
  source?: RagSourceOptions;
  /** 本地原文目录配置（当 ai.store.vector.fixturesPath 未配置时使用） */
  fixtures?: {
    path?: string;
  };
  /** 文本切分参数 */
  chunk?: {
    /** 切分策略：'fixed'（固定窗口，默认）或 'markdown'（Markdown 标题/段落/代码块/表格结构感知切分） */
    strategy?: ChunkStrategy;
    /** 单个分块最大字符数，默认 500 */
    size?: number;
    /** 分块滑动窗口重叠字符数，默认 50 */
    overlap?: number;
    /** markdown 策略下是否在切片正文前附加标题面包屑，默认 false（保持原文子串与精确偏移） */
    prependHeading?: boolean;
    /** markdown 策略下是否尽量保持代码块与表格完整，默认 true */
    respectCodeBlocks?: boolean;
  };
  /** 检索返回的 TopK 结果数量，默认 3 */
  topK?: number;
  /** 内置 retrieve 工具配置 */
  tool?: {
    /** 工具名称，默认 'retrieve' */
    name?: string;
    /** 工具功能描述 */
    description?: string;
  };
  /** 业务自定义切分器注入位 */
  chunker?: {
    use?: Chunker | (new (options?: unknown) => Chunker);
  };
  /** 可选检索重排配置 */
  rerank?: RagRerankOptions;
  /** 可选全局 ACL 元数据隔离配置 */
  acl?: RagAclOptions;
  /** 可选多格式文档解析器配置 */
  parsers?: RagParsersOptions;
  /** 可选规则打标与 LLM 自动打标配置 */
  tagging?: RagTaggingOptions;
  /** 为 true 时要求向量驱动必须支持原子替换（replaceDocument/publishDocumentVersion），禁止降级先删后写（默认 false） */
  requireAtomicReplace?: boolean;
  /** 全局最大并发文档写入数，默认 8 */
  maxConcurrentWrites?: number;
  /** 单租户 (scope) 最大并发文档写入数，默认 4 */
  maxConcurrentWritesPerScope?: number;
}

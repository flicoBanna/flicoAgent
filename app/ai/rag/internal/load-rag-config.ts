import { resolve } from 'node:path';
import { ConfigService } from '../../../config/config.service';
import type {
  ChunkStrategy,
  RagAclOptions,
  RagLlmTaggingOptions,
  RagOptions,
  RagParsersOptions,
  RagRerankOptions,
  RagRerankProviderType,
  RagTaggingOptions,
  TagRule,
} from '../rag.interface';
import { DEFAULT_MAX_FILE_SIZE_BYTES } from './document-parser';

/**
 * 根配置结构映射
 */
interface AiConfig {
  store?: {
    vector?: {
      fixturesPath?: string;
    };
  };
  rag?: RagOptions & {
    fixtures?: {
      path?: string;
    };
  };
}

/**
 * 框架内置默认 RAG 配置项
 */
export const DEFAULT_RAG_OPTIONS = {
  mode: 'rag',
  chunk: {
    size: 500,
    overlap: 50,
  },
  topK: 3,
  tool: {
    name: 'retrieve',
    description: '从私有知识库检索片段。使用片段时，在答案正文原样插入该片段的 citation 标记。',
  },
} satisfies Required<Omit<RagOptions, 'rebuildJobsPath' | 'chunker' | 'wiki' | 'source' | 'fixtures' | 'rerank' | 'acl' | 'parsers' | 'tagging' | 'requireAtomicReplace' | 'maxConcurrentWrites' | 'maxConcurrentWritesPerScope'>>;

export interface ResolvedRagRerankOptions {
  enabled: boolean;
  provider: RagRerankProviderType;
  url?: string;
  apiKey?: string;
  model?: string;
  headers?: Record<string, string>;
  candidateTopK?: number;
  minScore?: number;
  timeoutMs: number;
  fallbackOnError: boolean;
  use?: RagRerankOptions['use'];
}

export interface ResolvedRagAclOptions {
  enforceScope: boolean;
  scopeField: string;
  publicScopeValue?: string;
  denyUnscoped: boolean;
}

export interface ResolvedRagLlmTaggingOptions {
  enabled: boolean;
  model?: string;
  level: 'doc' | 'chunk' | 'both';
  taxonomy: string[];
  strictTaxonomy: boolean;
  prompt?: string;
  maxDocTags: number;
  maxChunkTags: number;
  chunkBatchSize: number;
  maxDocChars: number;
  fallbackOnError: boolean;
  use?: RagLlmTaggingOptions['use'];
}

export interface ResolvedRagTaggingOptions {
  enabled: boolean;
  rules: TagRule[];
  llm: ResolvedRagLlmTaggingOptions;
  maxTagsPerDoc: number;
  maxTagsPerChunk: number;
  lowercase: boolean;
  use?: RagTaggingOptions['use'];
}

export interface ResolvedRagParsersOptions {
  maxFileSizeBytes: number;
  byExtension?: RagParsersOptions['byExtension'];
  use?: RagParsersOptions['use'];
  hasCustom: boolean;
}

export interface ResolvedRagOptions {
  mode: 'rag' | 'wiki' | 'hybrid';
  wiki?: RagOptions['wiki'];
  source?: RagOptions['source'];
  fixtures?: RagOptions['fixtures'];
  chunk: {
    size: number;
    overlap: number;
    strategy?: ChunkStrategy;
    prependHeading?: boolean;
    respectCodeBlocks?: boolean;
  };
  topK: number;
  tool: { name: string; description: string };
  chunker?: RagOptions['chunker'];
  rerank: ResolvedRagRerankOptions;
  acl: ResolvedRagAclOptions;
  parsers: ResolvedRagParsersOptions;
  tagging: ResolvedRagTaggingOptions;
  requireAtomicReplace: boolean;
  maxConcurrentWrites: number;
  maxConcurrentWritesPerScope: number;
}

/**
 * 解析待灌库的本地知识库知识目录绝对路径
 */
export function resolveRagFixturesPath(config: ConfigService): string {
  const ai = config.get<AiConfig>('ai');

  // 1. 优先读 ai.store.vector.fixturesPath
  const vectorFixtures = (ai?.store?.vector as any)?.fixturesPath
    ?? config.get<string>('ai.store.vector.fixturesPath');
  if (typeof vectorFixtures === 'string' && vectorFixtures.trim()) {
    return resolve(process.cwd(), vectorFixtures.trim());
  }

  // 2. 缺省读 ai.rag.fixtures.path
  const ragFixtures = ai?.rag?.fixtures?.path
    ?? config.get<string>('ai.rag.fixtures.path');
  if (typeof ragFixtures === 'string' && ragFixtures.trim()) {
    return resolve(process.cwd(), ragFixtures.trim());
  }

  // 3. Fallback demo 相对路径
  return resolve(process.cwd(), 'data/fixtures');
}

function resolveRerankOptions(raw?: RagRerankOptions): ResolvedRagRerankOptions {
  const enabled = raw?.enabled === true || Boolean(raw?.use);
  const provider: RagRerankProviderType = raw?.provider === 'http'
    ? 'http'
    : raw?.provider === 'lexical'
      ? 'lexical'
      : (typeof raw?.url === 'string' && raw.url.trim() ? 'http' : 'lexical');

  if (raw?.provider !== undefined && raw.provider !== 'http' && raw.provider !== 'lexical') {
    throw new Error('Invalid ai.rag.rerank.provider');
  }

  const candidateTopK = typeof raw?.candidateTopK === 'number' && Number.isSafeInteger(raw.candidateTopK) && raw.candidateTopK >= 1
    ? raw.candidateTopK
    : undefined;
  const minScore = typeof raw?.minScore === 'number' && Number.isFinite(raw.minScore)
    ? raw.minScore
    : undefined;
  const timeoutMs = typeof raw?.timeoutMs === 'number' && Number.isSafeInteger(raw.timeoutMs) && raw.timeoutMs > 0
    ? raw.timeoutMs
    : 10_000;

  return {
    enabled,
    provider,
    ...(typeof raw?.url === 'string' && raw.url.trim() ? { url: raw.url.trim() } : {}),
    ...(typeof raw?.apiKey === 'string' && raw.apiKey.trim() ? { apiKey: raw.apiKey.trim() } : {}),
    ...(typeof raw?.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
    ...(raw?.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers) ? { headers: raw.headers } : {}),
    ...(candidateTopK !== undefined ? { candidateTopK } : {}),
    ...(minScore !== undefined ? { minScore } : {}),
    timeoutMs,
    fallbackOnError: raw?.fallbackOnError !== false,
    ...(raw?.use ? { use: raw.use } : {}),
  };
}

function resolveAclOptions(raw?: RagAclOptions): ResolvedRagAclOptions {
  const scopeField = typeof raw?.scopeField === 'string' && /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(raw.scopeField.trim())
    ? raw.scopeField.trim()
    : 'scope';
  const publicScopeValue = typeof raw?.publicScopeValue === 'string' && raw.publicScopeValue.trim()
    ? raw.publicScopeValue.trim()
    : undefined;

  return {
    enforceScope: raw?.enforceScope === true,
    scopeField,
    ...(publicScopeValue ? { publicScopeValue } : {}),
    denyUnscoped: raw?.denyUnscoped !== false,
  };
}

function resolveParsersOptions(raw?: RagParsersOptions): ResolvedRagParsersOptions {
  const maxFileSizeBytes = typeof raw?.maxFileSizeBytes === 'number'
    && Number.isSafeInteger(raw.maxFileSizeBytes)
    && raw.maxFileSizeBytes > 0
    ? raw.maxFileSizeBytes
    : DEFAULT_MAX_FILE_SIZE_BYTES;
  const hasByExtension = Boolean(raw?.byExtension && Object.keys(raw.byExtension).length > 0);
  const hasUse = Boolean(raw?.use);

  return {
    maxFileSizeBytes,
    ...(hasByExtension ? { byExtension: raw!.byExtension } : {}),
    ...(hasUse ? { use: raw!.use } : {}),
    hasCustom: hasByExtension || hasUse,
  };
}

function resolveTaggingOptions(raw?: RagTaggingOptions): ResolvedRagTaggingOptions {
  const rules = Array.isArray(raw?.rules) ? raw!.rules.filter(r => r && typeof r === 'object') : [];
  const rawLlm = raw?.llm;
  const level = rawLlm?.level ?? 'doc';
  if (level !== 'doc' && level !== 'chunk' && level !== 'both') {
    throw new Error('Invalid ai.rag.tagging.llm.level');
  }
  const llmEnabled = rawLlm?.enabled === true || Boolean(rawLlm?.use);
  const taxonomy = Array.isArray(rawLlm?.taxonomy)
    ? [...new Set(rawLlm!.taxonomy.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).map(t => t.trim()))]
    : [];

  const maxDocTags = typeof rawLlm?.maxDocTags === 'number' && Number.isSafeInteger(rawLlm.maxDocTags) && rawLlm.maxDocTags >= 1
    ? Math.min(rawLlm.maxDocTags, 32)
    : 5;
  const maxChunkTags = typeof rawLlm?.maxChunkTags === 'number' && Number.isSafeInteger(rawLlm.maxChunkTags) && rawLlm.maxChunkTags >= 1
    ? Math.min(rawLlm.maxChunkTags, 24)
    : 4;
  const chunkBatchSize = typeof rawLlm?.chunkBatchSize === 'number' && Number.isSafeInteger(rawLlm.chunkBatchSize) && rawLlm.chunkBatchSize >= 1
    ? Math.min(rawLlm.chunkBatchSize, 32)
    : 8;
  const maxDocChars = typeof rawLlm?.maxDocChars === 'number' && Number.isSafeInteger(rawLlm.maxDocChars) && rawLlm.maxDocChars >= 200
    ? Math.min(rawLlm.maxDocChars, 24_000)
    : 4_000;

  const maxTagsPerDoc = typeof raw?.maxTagsPerDoc === 'number' && Number.isSafeInteger(raw.maxTagsPerDoc) && raw.maxTagsPerDoc >= 1
    ? Math.min(raw.maxTagsPerDoc, 64)
    : 20;
  const maxTagsPerChunk = typeof raw?.maxTagsPerChunk === 'number' && Number.isSafeInteger(raw.maxTagsPerChunk) && raw.maxTagsPerChunk >= 1
    ? Math.min(raw.maxTagsPerChunk, 48)
    : 16;

  const hasAnyEngine = rules.some(r => r.enabled !== false) || llmEnabled || Boolean(raw?.use);
  const enabled = raw?.enabled !== undefined ? raw.enabled === true : hasAnyEngine;

  return {
    enabled,
    rules,
    llm: {
      enabled: llmEnabled,
      ...(typeof rawLlm?.model === 'string' && rawLlm.model.trim() ? { model: rawLlm.model.trim() } : {}),
      level,
      taxonomy,
      strictTaxonomy: rawLlm?.strictTaxonomy === true,
      ...(typeof rawLlm?.prompt === 'string' && rawLlm.prompt.trim() ? { prompt: rawLlm.prompt.trim() } : {}),
      maxDocTags,
      maxChunkTags,
      chunkBatchSize,
      maxDocChars,
      fallbackOnError: rawLlm?.fallbackOnError !== false,
      ...(rawLlm?.use ? { use: rawLlm.use } : {}),
    },
    maxTagsPerDoc,
    maxTagsPerChunk,
    lowercase: raw?.lowercase === true,
    ...(raw?.use ? { use: raw.use } : {}),
  };
}

/**
 * 解析并与框架默认值深合并得到生效的 RAG 运行配置
 */
export function resolveRagOptions(
  config: ConfigService,
): ResolvedRagOptions {
  const raw = config.get<AiConfig>('ai')?.rag
    ?? config.get<RagOptions>('ai.rag')
    ?? {};

  const mode = raw.mode ?? DEFAULT_RAG_OPTIONS.mode;
  if (mode !== 'rag' && mode !== 'wiki' && mode !== 'hybrid') throw new Error('Invalid ai.rag.mode');

  const strategy = raw.chunk?.strategy;
  if (strategy !== undefined && strategy !== 'fixed' && strategy !== 'markdown') {
    throw new Error('Invalid ai.rag.chunk.strategy');
  }

  return {
    mode,
    wiki: raw.wiki,
    source: raw.source,
    fixtures: raw.fixtures,
    chunk: {
      size: raw.chunk?.size ?? DEFAULT_RAG_OPTIONS.chunk.size,
      overlap: raw.chunk?.overlap ?? DEFAULT_RAG_OPTIONS.chunk.overlap,
      ...(strategy !== undefined ? { strategy } : {}),
      ...(raw.chunk?.prependHeading !== undefined ? { prependHeading: raw.chunk.prependHeading === true } : {}),
      ...(raw.chunk?.respectCodeBlocks !== undefined ? { respectCodeBlocks: raw.chunk.respectCodeBlocks !== false } : {}),
    },
    topK: raw.topK ?? DEFAULT_RAG_OPTIONS.topK,
    tool: {
      name: raw.tool?.name ?? DEFAULT_RAG_OPTIONS.tool.name,
      description: raw.tool?.description ?? DEFAULT_RAG_OPTIONS.tool.description,
    },
    chunker: raw.chunker,
    rerank: resolveRerankOptions(raw.rerank),
    acl: resolveAclOptions(raw.acl),
    parsers: resolveParsersOptions(raw.parsers),
    tagging: resolveTaggingOptions(raw.tagging),
    requireAtomicReplace: raw.requireAtomicReplace === true,
    maxConcurrentWrites: typeof raw.maxConcurrentWrites === 'number' && raw.maxConcurrentWrites >= 1
      ? Math.floor(raw.maxConcurrentWrites)
      : 8,
    maxConcurrentWritesPerScope: typeof raw.maxConcurrentWritesPerScope === 'number' && raw.maxConcurrentWritesPerScope >= 1
      ? Math.floor(raw.maxConcurrentWritesPerScope)
      : 4,
  };
}

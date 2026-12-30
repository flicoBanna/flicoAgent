import type {
  AiCacheOptions,
  CacheStoreDriver,
} from '../../config/bootstrap-options';
import type { ConfigService } from '../../config/config.service';
import type { EmbeddingProvider } from '../contracts';
import type { RedisLikeClient } from '../store/reference/redis-store';

export const DEFAULT_RESPONSE_CACHE_TTL_MS = 300_000;
export const DEFAULT_RESPONSE_CACHE_MAX_ENTRIES = 1_000;
export const DEFAULT_RESPONSE_CACHE_MAX_TEMPERATURE = 0.2;

export const DEFAULT_SEMANTIC_CACHE_TTL_MS = 300_000;
export const DEFAULT_SEMANTIC_CACHE_MAX_ENTRIES = 1_000;
export const DEFAULT_SEMANTIC_CACHE_MAX_PER_PARTITION = 200;
export const DEFAULT_SEMANTIC_CACHE_SIMILARITY_THRESHOLD = 0.92;
export const DEFAULT_SEMANTIC_CACHE_MAX_TEMPERATURE = 0.2;

export const DEFAULT_EMBEDDING_CACHE_TTL_MS = 3_600_000;
export const DEFAULT_EMBEDDING_CACHE_MAX_ENTRIES = 10_000;

export interface ResolvedCacheConfig {
  enabled: boolean;
  kbVersion?: string;
  store: {
    driver: CacheStoreDriver;
    prefix: string;
    client?: RedisLikeClient;
  };
  response: {
    enabled: boolean;
    ttlMs: number;
    maxEntries: number;
    maxTemperature: number;
    cacheToolCalls: boolean;
  };
  semantic: {
    enabled: boolean;
    ttlMs: number;
    maxEntries: number;
    maxEntriesPerPartition: number;
    similarityThreshold: number;
    maxTemperature: number;
    embeddingModel?: string;
    embedder?: EmbeddingProvider;
    fallbackLocalEmbedding: boolean;
  };
  embedding: {
    enabled: boolean;
    ttlMs: number;
    maxEntries: number;
  };
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function unitInterval(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
}

export function resolveCacheConfig(config?: Pick<ConfigService, 'get'>): ResolvedCacheConfig {
  const raw = config?.get<{ cache?: AiCacheOptions }>('ai')?.cache
    ?? config?.get<AiCacheOptions>('ai.cache');

  const responseRaw = raw?.response;
  const semanticRaw = raw?.semantic;
  const embeddingRaw = raw?.embedding;

  const anyLayerExplicitlyEnabled = responseRaw?.enabled === true
    || semanticRaw?.enabled === true
    || embeddingRaw?.enabled === true;

  const enabled = raw?.enabled === false
    ? false
    : (raw?.enabled === true || anyLayerExplicitlyEnabled);

  const responseEnabled = enabled && (
    responseRaw?.enabled !== undefined
      ? responseRaw.enabled === true
      : raw?.enabled === true
  );
  const semanticEnabled = enabled && (
    semanticRaw?.enabled !== undefined
      ? semanticRaw.enabled === true
      : raw?.enabled === true
  );
  const embeddingEnabled = enabled && (
    embeddingRaw?.enabled !== undefined
      ? embeddingRaw.enabled === true
      : raw?.enabled === true
  );

  const driver: CacheStoreDriver = raw?.store?.driver === 'redis' ? 'redis' : 'memory';
  const prefix = typeof raw?.store?.prefix === 'string' && raw.store.prefix.trim()
    ? raw.store.prefix.trim()
    : 'flico';

  const kbVersion = typeof raw?.kbVersion === 'string' && raw.kbVersion.trim()
    ? raw.kbVersion.trim()
    : undefined;

  return {
    enabled,
    ...(kbVersion ? { kbVersion } : {}),
    store: {
      driver,
      prefix,
      client: raw?.store?.client,
    },
    response: {
      enabled: responseEnabled,
      ttlMs: positiveInt(responseRaw?.ttlMs, DEFAULT_RESPONSE_CACHE_TTL_MS),
      maxEntries: positiveInt(responseRaw?.maxEntries, DEFAULT_RESPONSE_CACHE_MAX_ENTRIES),
      maxTemperature: nonNegativeNumber(responseRaw?.maxTemperature, DEFAULT_RESPONSE_CACHE_MAX_TEMPERATURE),
      cacheToolCalls: responseRaw?.cacheToolCalls === true,
    },
    semantic: {
      enabled: semanticEnabled,
      ttlMs: positiveInt(semanticRaw?.ttlMs, DEFAULT_SEMANTIC_CACHE_TTL_MS),
      maxEntries: positiveInt(semanticRaw?.maxEntries, DEFAULT_SEMANTIC_CACHE_MAX_ENTRIES),
      maxEntriesPerPartition: positiveInt(semanticRaw?.maxEntriesPerPartition, DEFAULT_SEMANTIC_CACHE_MAX_PER_PARTITION),
      similarityThreshold: unitInterval(semanticRaw?.similarityThreshold, DEFAULT_SEMANTIC_CACHE_SIMILARITY_THRESHOLD),
      maxTemperature: nonNegativeNumber(semanticRaw?.maxTemperature, DEFAULT_SEMANTIC_CACHE_MAX_TEMPERATURE),
      ...(typeof semanticRaw?.embeddingModel === 'string' && semanticRaw.embeddingModel.trim()
        ? { embeddingModel: semanticRaw.embeddingModel.trim() }
        : {}),
      ...(semanticRaw?.embedder ? { embedder: semanticRaw.embedder } : {}),
      fallbackLocalEmbedding: semanticRaw?.fallbackLocalEmbedding !== false,
    },
    embedding: {
      enabled: embeddingEnabled,
      ttlMs: positiveInt(embeddingRaw?.ttlMs, DEFAULT_EMBEDDING_CACHE_TTL_MS),
      maxEntries: positiveInt(embeddingRaw?.maxEntries, DEFAULT_EMBEDDING_CACHE_MAX_ENTRIES),
    },
  };
}

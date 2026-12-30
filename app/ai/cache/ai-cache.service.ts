import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import type {
  CacheIsolationContext,
  CacheLayerName,
  CacheLayerStats,
  CacheStatsSnapshot,
  EmbeddingProvider,
  LlmMessage,
} from '../contracts';
import {
  resolveEmbedder,
  resolveEmbeddingModelInfo,
} from '../rag/internal/load-embedding-config';
import { extractPlainTextFromContent } from '../runtime/internal/multimodal';
import { cosineSimilarity } from '../store/vector-similarity';
import {
  AI_CACHE_STORE,
  type CacheBackendStore,
  type CachedModelResponse,
  type CacheEntryEnvelope,
  type CacheInvalidateFilter,
  type CacheIsolationInput,
  type ResponseCacheLookupInput,
  type ResponseCacheLookupResult,
  type ResponseCacheStoreInput,
} from './cache.interface';
import { InMemoryCacheStore, RedisCacheStore } from './cache-store';
import {
  buildCacheIsolationContext,
  canonicalJson,
  sha256Hex,
} from './isolation';
import { resolveCacheConfig, type ResolvedCacheConfig } from './load-cache-config';

interface LayerCounters {
  hits: number;
  misses: number;
  sets: number;
  evictions: number;
  invalidations: number;
  estimatedSavedCost: number;
  savedCalls: number;
}

function createCounters(): LayerCounters {
  return {
    hits: 0,
    misses: 0,
    sets: 0,
    evictions: 0,
    invalidations: 0,
    estimatedSavedCost: 0,
    savedCalls: 0,
  };
}

function roundCost(value: number): number {
  return Number(value.toFixed(6));
}

function normalizeQueryText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 确定性本地语义向量回退（中英文字符 N-gram + 词元特征哈希，256 维 L2 归一化）。
 * 仅在未配置外部 Embedding Provider 且 semantic.fallbackLocalEmbedding !== false 时使用。
 */
export function computeLocalSemanticEmbedding(text: string, dimensions = 256): number[] {
  const normalized = normalizeQueryText(text).toLowerCase();
  const vec = new Array<number>(dimensions).fill(0);
  if (!normalized) return vec;

  const addFeature = (feature: string, weight: number) => {
    let h = 2166136261;
    for (let i = 0; i < feature.length; i++) {
      h ^= feature.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % dimensions;
    const sign = ((h >>> 31) & 1) === 0 ? 1 : -1;
    vec[idx] += sign * weight;
  };

  // 词元特征（英文/数字词）
  const words = normalized.match(/[a-z0-9_]+/g) ?? [];
  for (const w of words) {
    addFeature(`w:${w}`, 2.0);
  }
  // 连续字符 2-gram / 3-gram（同时覆盖中文短语与英文形态）
  const compact = normalized.replace(/\s+/g, ' ');
  for (let i = 0; i < compact.length; i++) {
    const ch = compact[i];
    if (/[\u4e00-\u9fff]/.test(ch)) {
      addFeature(`c1:${ch}`, 1.0);
    }
    if (i + 2 <= compact.length) {
      addFeature(`c2:${compact.slice(i, i + 2)}`, 1.5);
    }
    if (i + 3 <= compact.length) {
      addFeature(`c3:${compact.slice(i, i + 3)}`, 1.0);
    }
  }

  let normSq = 0;
  for (let i = 0; i < dimensions; i++) {
    normSq += vec[i] * vec[i];
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < dimensions; i++) {
      vec[i] *= inv;
    }
  }
  return vec;
}

function isValidVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'number' && Number.isFinite(v));
}

function hasMultimodalNonTextParts(messages: readonly LlmMessage[]): boolean {
  return messages.some(
    msg => msg.role === 'user' && Array.isArray(msg.content) && msg.content.some(part => part.type !== 'text'),
  );
}

/**
 * 提取适合语义缓存匹配的查询文本与上下文前缀。
 * - 若包含非文本多模态输入或工具调用历史，返回 null（不走语义缓存，仍可走精确响应缓存）；
 * - 若为纯对话，将最后一条用户消息作为语义向量查询文本，并将其余历史/系统消息哈希入 semanticGroupKey。
 */
function extractSemanticQuery(messages: readonly LlmMessage[]): {
  queryText: string;
  contextDigest: string;
} | null {
  if (!messages.length || hasMultimodalNonTextParts(messages)) {
    return null;
  }
  if (messages.some(m => m.role === 'tool' || (m.role === 'assistant' && m.tool_calls?.length))) {
    return null;
  }
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') {
    return null;
  }
  const queryText = normalizeQueryText(extractPlainTextFromContent(last.content));
  if (!queryText) {
    return null;
  }
  const prefixMessages = messages.slice(0, -1).map(m => ({
    role: m.role,
    content: typeof m.content === 'string' ? normalizeQueryText(m.content) : m.content,
  }));
  return {
    queryText,
    contextDigest: sha256Hex(canonicalJson(prefixMessages)),
  };
}

function normalizeToolsDigest(tools?: unknown[]): string {
  if (!Array.isArray(tools) || tools.length === 0) return 'none';
  const normalized = tools.map((tool: any) => ({
    name: tool?.function?.name ?? tool?.name ?? '',
    description: tool?.function?.description ?? tool?.description ?? '',
    schema: tool?.function?.parameters ?? tool?.schema ?? tool?.inputSchema ?? null,
  })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return sha256Hex(canonicalJson(normalized));
}

/**
 * AI 三层隔离缓存服务 (AiCacheService)
 *
 * 统一管理：
 * 1. 模型响应缓存 (Response Cache) —— 精确匹配规范化请求与推理参数；
 * 2. 语义缓存 (Semantic Cache) —— 基于向量余弦相似度命中语义等价请求；
 * 3. Embedding 缓存 (Embedding Cache) —— 复用文本向量计算结果，降低检索与语义缓存向量化开销。
 *
 * 全部三层均强制按四维隔离：租户 (tenant) × 权限 (permissionHash) × 模型版本 (modelVersion) × 知识库版本 (kbVersion)。
 */
@Injectable()
export class AiCacheService {
  private readonly store: CacheBackendStore;
  private readonly counters: Record<CacheLayerName, LayerCounters> = {
    response: createCounters(),
    semantic: createCounters(),
    embedding: createCounters(),
  };

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(AI_CACHE_STORE) store?: CacheBackendStore,
  ) {
    if (store) {
      this.store = store;
    } else {
      const cfg = resolveCacheConfig(config);
      if (cfg.store.driver === 'redis' && cfg.store.client) {
        this.store = new RedisCacheStore(cfg.store.client, { prefix: cfg.store.prefix });
      } else {
        this.store = new InMemoryCacheStore();
      }
    }
  }

  getConfig(): ResolvedCacheConfig {
    return resolveCacheConfig(this.config);
  }

  isEnabled(): boolean {
    return this.getConfig().enabled;
  }

  isResponseCacheEnabled(): boolean {
    return this.getConfig().response.enabled;
  }

  isSemanticCacheEnabled(): boolean {
    return this.getConfig().semantic.enabled;
  }

  isEmbeddingCacheEnabled(): boolean {
    return this.getConfig().embedding.enabled;
  }

  buildIsolationContext(input: CacheIsolationInput): CacheIsolationContext {
    const cfg = this.getConfig();
    return buildCacheIsolationContext(
      {
        ...input,
        kbVersion: input.kbVersion ?? cfg.kbVersion,
      },
      this.config,
    );
  }

  /**
   * 计算响应缓存精确键（包含四维隔离分区键 + 规范化消息/工具/Schema/推理参数）
   */
  private computeResponseCacheKey(input: ResponseCacheLookupInput): string {
    const payload = {
      partitionKey: input.isolation.partitionKey,
      purpose: input.purpose ?? 'chat',
      messages: input.messages,
      toolsDigest: normalizeToolsDigest(input.tools),
      outputSchema: input.outputSchema ?? null,
      temperature: input.temperature ?? 0,
      topP: input.topP ?? null,
      maxTokens: input.maxTokens ?? null,
    };
    return `resp:${input.isolation.partitionKey}:${sha256Hex(canonicalJson(payload))}`;
  }

  /**
   * 计算语义缓存同构上下文分组键（确保系统提示词、工具集、输出 Schema 与用途完全一致）
   */
  private computeSemanticGroupKey(
    input: ResponseCacheLookupInput,
    contextDigest: string,
  ): string {
    return sha256Hex(canonicalJson({
      purpose: input.purpose ?? 'chat',
      contextDigest,
      toolsDigest: normalizeToolsDigest(input.tools),
      outputSchema: input.outputSchema ?? null,
    }));
  }

  /**
   * Embedding 缓存：逐条查找已缓存向量，仅对未命中文本批量调用底层 embedder 并回填缓存。
   */
  async embedWithCache(
    texts: string[],
    embedder: EmbeddingProvider,
    isolationInput: CacheIsolationInput,
    options?: { bypass?: boolean },
  ): Promise<{ vectors: number[][]; hits: number; misses: number; isolation: CacheIsolationContext }> {
    const cfg = this.getConfig();
    const embModelInfo = resolveEmbeddingModelInfo(this.config, isolationInput.modelKey);
    const isolation = this.buildIsolationContext({
      ...isolationInput,
      modelVersion: isolationInput.modelVersion ?? embModelInfo.version,
    });

    if (!cfg.embedding.enabled || options?.bypass || texts.length === 0) {
      const vectors = texts.length ? await embedder.embed(texts) : [];
      return { vectors, hits: 0, misses: texts.length, isolation };
    }

    const now = Date.now();
    const resultVectors: Array<number[] | undefined> = new Array(texts.length);
    const missingIndices: number[] = [];
    const missingTexts: string[] = [];
    const textKeys: string[] = new Array(texts.length);
    let hits = 0;

    for (let i = 0; i < texts.length; i++) {
      const key = `emb:${isolation.partitionKey}:${sha256Hex(texts[i])}`;
      textKeys[i] = key;
      const cached = await this.store.get<number[]>('embedding', key, now);
      if (cached && isValidVector(cached.value)) {
        resultVectors[i] = [...cached.value];
        hits++;
        this.counters.embedding.hits++;
      } else {
        missingIndices.push(i);
        missingTexts.push(texts[i]);
        this.counters.embedding.misses++;
      }
    }

    if (missingTexts.length > 0) {
      // 同一批次内重复文本去重计算，减少重复向量化调用
      const uniqueTextToFirstPos = new Map<string, number>();
      const uniqueTexts: string[] = [];
      for (const t of missingTexts) {
        if (!uniqueTextToFirstPos.has(t)) {
          uniqueTextToFirstPos.set(t, uniqueTexts.length);
          uniqueTexts.push(t);
        }
      }

      const computed = await embedder.embed(uniqueTexts);
      if (computed.length !== uniqueTexts.length) {
        throw new Error('Embedder returned unexpected vector count');
      }

      const writeNow = Date.now();
      for (let m = 0; m < missingIndices.length; m++) {
        const origIdx = missingIndices[m];
        const vec = computed[uniqueTextToFirstPos.get(missingTexts[m])!];
        resultVectors[origIdx] = vec;
        if (isValidVector(vec)) {
          const { evicted } = await this.store.set<number[]>({
            key: textKeys[origIdx],
            layer: 'embedding',
            isolation,
            value: [...vec],
            createdAt: writeNow,
            expiresAt: writeNow + cfg.embedding.ttlMs,
            lastAccessedAt: writeNow,
          }, cfg.embedding.maxEntries);
          this.counters.embedding.sets++;
          this.counters.embedding.evictions += evicted;
        }
      }
    } else if (texts.length > 0) {
      this.counters.embedding.savedCalls++;
    }

    return {
      vectors: resultVectors as number[][],
      hits,
      misses: missingTexts.length,
      isolation,
    };
  }

  /**
   * 为语义缓存解析向量提供者（优先自定义 embedder -> ai.embedding -> 本地确定性回退向量）
   */
  private async embedSemanticQuery(
    queryText: string,
    isolation: CacheIsolationContext,
    embeddingModelVersion?: string,
  ): Promise<number[] | null> {
    const cfg = this.getConfig();
    let provider: EmbeddingProvider | undefined = cfg.semantic.embedder;
    let resolvedVersion = embeddingModelVersion;

    if (!provider) {
      try {
        provider = resolveEmbedder(this.config, cfg.semantic.embeddingModel);
        resolvedVersion ??= resolveEmbeddingModelInfo(this.config, cfg.semantic.embeddingModel).version;
      } catch {
        provider = undefined;
      }
    }

    if (provider) {
      resolvedVersion ??= 'custom-semantic-embedder';
      const { vectors } = await this.embedWithCache(
        [queryText],
        provider,
        {
          tenant: isolation.tenant,
          kbVersion: isolation.kbVersion,
          modelVersion: resolvedVersion,
          permissions: { extra: { permissionHash: isolation.permissionHash } },
        },
      );
      return isValidVector(vectors[0]) ? vectors[0] : null;
    }

    if (cfg.semantic.fallbackLocalEmbedding) {
      const localVec = computeLocalSemanticEmbedding(queryText);
      return isValidVector(localVec) ? localVec : null;
    }

    return null;
  }

  /**
   * 查找模型响应缓存（先精确响应缓存，未命中再查语义缓存），严格限定在四维隔离分区内。
   */
  async lookupResponse(input: ResponseCacheLookupInput): Promise<ResponseCacheLookupResult> {
    const cfg = this.getConfig();
    if (!cfg.enabled || input.bypass) {
      return { hit: false, isolation: input.isolation };
    }

    const temp = input.temperature ?? 0;
    const now = Date.now();

    // 1. 精确模型响应缓存
    if (cfg.response.enabled && temp <= cfg.response.maxTemperature) {
      const responseKey = this.computeResponseCacheKey(input);
      const exactEntry = await this.store.get<CachedModelResponse>('response', responseKey, now);
      if (exactEntry) {
        this.counters.response.hits++;
        this.counters.response.savedCalls++;
        if (exactEntry.value.cost?.totalCost) {
          this.counters.response.estimatedSavedCost = roundCost(
            this.counters.response.estimatedSavedCost + exactEntry.value.cost.totalCost,
          );
        }
        return {
          hit: true,
          layer: 'response',
          key: responseKey,
          response: structuredClone(exactEntry.value),
          isolation: input.isolation,
        };
      }
      this.counters.response.misses++;
    }

    // 2. 语义缓存（严格按 partitionKey + semanticGroupKey 分区检索）
    if (
      cfg.semantic.enabled
      && input.allowSemantic !== false
      && temp <= cfg.semantic.maxTemperature
    ) {
      const extracted = extractSemanticQuery(input.messages);
      if (extracted) {
        const groupKey = this.computeSemanticGroupKey(input, extracted.contextDigest);
        const candidates = await this.store.listSemanticPartition<CachedModelResponse>(
          input.isolation.partitionKey,
          groupKey,
          now,
        );
        if (candidates.length > 0) {
          const queryVector = await this.embedSemanticQuery(
            extracted.queryText,
            input.isolation,
            input.embeddingModelVersion,
          ).catch(() => null);

          if (queryVector) {
            let bestEntry: CacheEntryEnvelope<CachedModelResponse> | undefined;
            let bestSimilarity = -1;
            for (const entry of candidates) {
              if (!isValidVector(entry.vector) || entry.vector.length !== queryVector.length) continue;
              const sim = cosineSimilarity(queryVector, entry.vector);
              if (sim >= cfg.semantic.similarityThreshold && sim > bestSimilarity) {
                bestSimilarity = sim;
                bestEntry = entry;
              }
            }
            if (bestEntry) {
              // 刷新 LRU 访问时间
              await this.store.get<CachedModelResponse>('semantic', bestEntry.key, now);
              this.counters.semantic.hits++;
              this.counters.semantic.savedCalls++;
              if (bestEntry.value.cost?.totalCost) {
                this.counters.semantic.estimatedSavedCost = roundCost(
                  this.counters.semantic.estimatedSavedCost + bestEntry.value.cost.totalCost,
                );
              }
              return {
                hit: true,
                layer: 'semantic',
                key: bestEntry.key,
                similarity: Number(bestSimilarity.toFixed(6)),
                response: structuredClone(bestEntry.value),
                isolation: input.isolation,
              };
            }
          }
        }
        this.counters.semantic.misses++;
      }
    }

    return { hit: false, isolation: input.isolation };
  }

  /**
   * 写入模型响应缓存与语义缓存（均绑定四维隔离元数据）
   */
  async storeResponse(input: ResponseCacheStoreInput): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled || input.bypass) return;

    const temp = input.temperature ?? 0;
    const now = Date.now();
    const responsePayload: CachedModelResponse = structuredClone(input.response);

    // 1. 写入模型响应精确缓存
    if (
      cfg.response.enabled
      && temp <= cfg.response.maxTemperature
      && (!input.hasToolCalls || cfg.response.cacheToolCalls)
    ) {
      const responseKey = this.computeResponseCacheKey(input);
      const { evicted } = await this.store.set<CachedModelResponse>({
        key: responseKey,
        layer: 'response',
        isolation: input.isolation,
        value: responsePayload,
        createdAt: now,
        expiresAt: now + cfg.response.ttlMs,
        lastAccessedAt: now,
      }, cfg.response.maxEntries);
      this.counters.response.sets++;
      this.counters.response.evictions += evicted;
    }

    // 2. 写入语义缓存
    if (
      cfg.semantic.enabled
      && input.allowSemantic !== false
      && !input.hasToolCalls
      && temp <= cfg.semantic.maxTemperature
    ) {
      const extracted = extractSemanticQuery(input.messages);
      if (extracted) {
        const vector = await this.embedSemanticQuery(
          extracted.queryText,
          input.isolation,
          input.embeddingModelVersion,
        ).catch(() => null);
        if (vector) {
          const groupKey = this.computeSemanticGroupKey(input, extracted.contextDigest);
          const semKey = `sem:${input.isolation.partitionKey}:${groupKey}:${sha256Hex(extracted.queryText)}`;
          const { evicted } = await this.store.set<CachedModelResponse>({
            key: semKey,
            layer: 'semantic',
            isolation: input.isolation,
            semanticGroupKey: groupKey,
            queryText: extracted.queryText,
            vector,
            value: responsePayload,
            createdAt: now,
            expiresAt: now + cfg.semantic.ttlMs,
            lastAccessedAt: now,
          }, cfg.semantic.maxEntries, cfg.semantic.maxEntriesPerPartition);
          this.counters.semantic.sets++;
          this.counters.semantic.evictions += evicted;
        }
      }
    }
  }

  /**
   * 按维度（租户 / 权限 / 模型版本 / 知识库版本 / 缓存层）精准失效缓存
   */
  async invalidate(filter?: CacheInvalidateFilter): Promise<Record<CacheLayerName, number>> {
    const removed = await this.store.invalidate(filter);
    for (const layer of ['response', 'semantic', 'embedding'] as const) {
      this.counters[layer].invalidations += removed[layer];
    }
    return removed;
  }

  /** 清空所有缓存条目 */
  async clear(): Promise<void> {
    await this.store.clear();
  }

  /** 获取三层缓存实时统计快照 */
  async getStats(): Promise<CacheStatsSnapshot> {
    const cfg = this.getConfig();
    const now = Date.now();
    const buildLayer = async (layer: CacheLayerName, enabled: boolean): Promise<CacheLayerStats> => {
      const c = this.counters[layer];
      const total = c.hits + c.misses;
      const entries = await this.store.count(layer, now);
      return {
        enabled,
        hits: c.hits,
        misses: c.misses,
        hitRate: total > 0 ? Number((c.hits / total).toFixed(4)) : 0,
        entries,
        sets: c.sets,
        evictions: c.evictions,
        invalidations: c.invalidations,
        estimatedSavedCost: c.estimatedSavedCost,
        savedCalls: c.savedCalls,
      };
    };

    return {
      enabled: cfg.enabled,
      driver: this.store.driver,
      response: await buildLayer('response', cfg.response.enabled),
      semantic: await buildLayer('semantic', cfg.semantic.enabled),
      embedding: await buildLayer('embedding', cfg.embedding.enabled),
    };
  }

  /** 获取非敏感公共配置摘要（供 /api/ai/agent/config 展示） */
  getPublicConfigSummary() {
    const cfg = this.getConfig();
    return {
      enabled: cfg.enabled,
      driver: this.store.driver,
      response: {
        enabled: cfg.response.enabled,
        ttlMs: cfg.response.ttlMs,
        maxEntries: cfg.response.maxEntries,
      },
      semantic: {
        enabled: cfg.semantic.enabled,
        ttlMs: cfg.semantic.ttlMs,
        maxEntries: cfg.semantic.maxEntries,
        similarityThreshold: cfg.semantic.similarityThreshold,
      },
      embedding: {
        enabled: cfg.embedding.enabled,
        ttlMs: cfg.embedding.ttlMs,
        maxEntries: cfg.embedding.maxEntries,
      },
    };
  }
}

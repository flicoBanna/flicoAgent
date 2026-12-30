import type { CacheLayerName } from '../contracts';
import type { RedisLikeClient } from '../store/reference/redis-store';
import type {
  CacheBackendStore,
  CacheEntryEnvelope,
  CacheInvalidateFilter,
} from './cache.interface';

const ALL_LAYERS: CacheLayerName[] = ['response', 'semantic', 'embedding'];

function matchesInvalidateFilter(
  entry: CacheEntryEnvelope,
  filter?: CacheInvalidateFilter,
): boolean {
  if (!filter) return true;
  if (filter.layer && filter.layer !== 'all' && entry.layer !== filter.layer) {
    return false;
  }
  if (filter.tenant !== undefined && entry.isolation.tenant !== filter.tenant) {
    return false;
  }
  if (filter.permissionHash !== undefined && entry.isolation.permissionHash !== filter.permissionHash) {
    return false;
  }
  if (filter.modelVersion !== undefined && entry.isolation.modelVersion !== filter.modelVersion) {
    return false;
  }
  if (filter.kbVersion !== undefined && entry.isolation.kbVersion !== filter.kbVersion) {
    return false;
  }
  return true;
}

/**
 * 进程内 LRU + TTL 缓存存储后端（按四维隔离分区索引语义条目，支持精准维度失效）
 */
export class InMemoryCacheStore implements CacheBackendStore {
  readonly driver = 'memory' as const;
  private readonly layers: Record<CacheLayerName, Map<string, CacheEntryEnvelope>> = {
    response: new Map(),
    semantic: new Map(),
    embedding: new Map(),
  };
  /** semanticPartitionIndex: `${partitionKey}:${semanticGroupKey}` -> Set<entryKey> */
  private readonly semanticIndex = new Map<string, Set<string>>();

  private semanticBucketKey(partitionKey: string, semanticGroupKey?: string): string {
    return `${partitionKey}:${semanticGroupKey ?? 'default'}`;
  }

  private removeEntry(layer: CacheLayerName, key: string): boolean {
    const map = this.layers[layer];
    const existing = map.get(key);
    if (!existing) return false;
    map.delete(key);
    if (layer === 'semantic') {
      const bucketKey = this.semanticBucketKey(existing.isolation.partitionKey, existing.semanticGroupKey);
      const bucket = this.semanticIndex.get(bucketKey);
      if (bucket) {
        bucket.delete(key);
        if (bucket.size === 0) {
          this.semanticIndex.delete(bucketKey);
        }
      }
    }
    return true;
  }

  private purgeExpired(layer: CacheLayerName, now: number): number {
    const map = this.layers[layer];
    let removed = 0;
    for (const [key, entry] of map) {
      if (entry.expiresAt <= now) {
        if (this.removeEntry(layer, key)) {
          removed++;
        }
      }
    }
    return removed;
  }

  async get<T>(layer: CacheLayerName, key: string, now = Date.now()): Promise<CacheEntryEnvelope<T> | null> {
    const map = this.layers[layer];
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.removeEntry(layer, key);
      return null;
    }
    // LRU 刷新：删除后重新插入末尾
    entry.lastAccessedAt = now;
    map.delete(key);
    map.set(key, entry);
    return entry as CacheEntryEnvelope<T>;
  }

  async set<T>(
    entry: CacheEntryEnvelope<T>,
    maxEntries: number,
    maxEntriesPerPartition?: number,
  ): Promise<{ evicted: number }> {
    const now = Date.now();
    this.purgeExpired(entry.layer, now);

    const map = this.layers[entry.layer];
    if (map.has(entry.key)) {
      this.removeEntry(entry.layer, entry.key);
    }

    let evicted = 0;
    if (entry.layer === 'semantic' && maxEntriesPerPartition && maxEntriesPerPartition > 0) {
      const bucketKey = this.semanticBucketKey(entry.isolation.partitionKey, entry.semanticGroupKey);
      const bucket = this.semanticIndex.get(bucketKey);
      if (bucket && bucket.size >= maxEntriesPerPartition) {
        // 按最久未访问顺序淘汰分区内最旧条目
        let oldestKey: string | undefined;
        let oldestAccess = Infinity;
        for (const candidateKey of bucket) {
          const candidate = map.get(candidateKey);
          if (!candidate || candidate.expiresAt <= now) {
            oldestKey = candidateKey;
            break;
          }
          if (candidate.lastAccessedAt < oldestAccess) {
            oldestAccess = candidate.lastAccessedAt;
            oldestKey = candidateKey;
          }
        }
        if (oldestKey && this.removeEntry('semantic', oldestKey)) {
          evicted++;
        }
      }
    }

    while (maxEntries > 0 && map.size >= maxEntries) {
      const firstKey = map.keys().next().value as string | undefined;
      if (!firstKey) break;
      if (this.removeEntry(entry.layer, firstKey)) {
        evicted++;
      } else {
        break;
      }
    }

    map.set(entry.key, entry);
    if (entry.layer === 'semantic') {
      const bucketKey = this.semanticBucketKey(entry.isolation.partitionKey, entry.semanticGroupKey);
      let bucket = this.semanticIndex.get(bucketKey);
      if (!bucket) {
        bucket = new Set();
        this.semanticIndex.set(bucketKey, bucket);
      }
      bucket.add(entry.key);
    }
    return { evicted };
  }

  async listSemanticPartition<T>(
    partitionKey: string,
    semanticGroupKey: string,
    now = Date.now(),
  ): Promise<CacheEntryEnvelope<T>[]> {
    const bucketKey = this.semanticBucketKey(partitionKey, semanticGroupKey);
    const bucket = this.semanticIndex.get(bucketKey);
    if (!bucket || bucket.size === 0) return [];
    const results: CacheEntryEnvelope<T>[] = [];
    for (const key of [...bucket]) {
      const entry = this.layers.semantic.get(key);
      if (!entry || entry.expiresAt <= now) {
        this.removeEntry('semantic', key);
        continue;
      }
      // 双重防御：确认条目的四维分区键完全一致
      if (entry.isolation.partitionKey === partitionKey && entry.semanticGroupKey === semanticGroupKey) {
        results.push(entry as CacheEntryEnvelope<T>);
      }
    }
    return results;
  }

  async invalidate(filter?: CacheInvalidateFilter): Promise<Record<CacheLayerName, number>> {
    const removed: Record<CacheLayerName, number> = {
      response: 0,
      semantic: 0,
      embedding: 0,
    };
    const targetLayers = filter?.layer && filter.layer !== 'all' ? [filter.layer] : ALL_LAYERS;
    for (const layer of targetLayers) {
      for (const [key, entry] of [...this.layers[layer].entries()]) {
        if (matchesInvalidateFilter(entry, filter)) {
          if (this.removeEntry(layer, key)) {
            removed[layer]++;
          }
        }
      }
    }
    return removed;
  }

  async count(layer: CacheLayerName, now = Date.now()): Promise<number> {
    this.purgeExpired(layer, now);
    return this.layers[layer].size;
  }

  async clear(): Promise<void> {
    for (const layer of ALL_LAYERS) {
      this.layers[layer].clear();
    }
    this.semanticIndex.clear();
  }
}

/**
 * Redis 分布式缓存存储后端（复用 RedisLikeClient，按四维隔离分区维护索引集与 TTL）
 */
export class RedisCacheStore implements CacheBackendStore {
  readonly driver = 'redis' as const;
  private readonly prefix: string;

  constructor(
    private readonly client: RedisLikeClient,
    options: { prefix?: string } = {},
  ) {
    this.prefix = `${options.prefix ?? 'flico'}:cache`;
  }

  private entryKey(layer: CacheLayerName, key: string): string {
    return `${this.prefix}:${layer}:entry:${key}`;
  }

  private layerIndexKey(layer: CacheLayerName): string {
    return `${this.prefix}:${layer}:index`;
  }

  private semanticIndexKey(partitionKey: string, semanticGroupKey?: string): string {
    return `${this.prefix}:semantic:part:${partitionKey}:${semanticGroupKey ?? 'default'}`;
  }

  async get<T>(layer: CacheLayerName, key: string, now = Date.now()): Promise<CacheEntryEnvelope<T> | null> {
    const raw = await this.client.get(this.entryKey(layer, key));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as CacheEntryEnvelope<T>;
      if (!parsed || typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= now) {
        await this.deleteRedisEntry(layer, key, parsed?.isolation?.partitionKey, parsed?.semanticGroupKey);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private async deleteRedisEntry(
    layer: CacheLayerName,
    key: string,
    partitionKey?: string,
    semanticGroupKey?: string,
  ): Promise<void> {
    await this.client.del(this.entryKey(layer, key));
    await this.client.zrem?.(this.layerIndexKey(layer), key);
    if (layer === 'semantic' && partitionKey) {
      await this.client.zrem?.(this.semanticIndexKey(partitionKey, semanticGroupKey), key);
    }
  }

  async set<T>(
    entry: CacheEntryEnvelope<T>,
    maxEntries: number,
    maxEntriesPerPartition?: number,
  ): Promise<{ evicted: number }> {
    const now = Date.now();
    const ttlMs = Math.max(1000, entry.expiresAt - now);
    const redisKey = this.entryKey(entry.layer, entry.key);
    await this.client.set(redisKey, JSON.stringify(entry), 'PX', ttlMs);
    await this.client.zadd?.(this.layerIndexKey(entry.layer), now, entry.key);

    let evicted = 0;
    if (entry.layer === 'semantic') {
      const partKey = this.semanticIndexKey(entry.isolation.partitionKey, entry.semanticGroupKey);
      await this.client.zadd?.(partKey, now, entry.key);
      await this.client.pexpire?.(partKey, Math.max(ttlMs, 60_000));
      if (maxEntriesPerPartition && maxEntriesPerPartition > 0 && this.client.zrange) {
        const members = await this.client.zrange(partKey, 0, -1);
        if (members.length > maxEntriesPerPartition) {
          const toEvict = members.slice(0, members.length - maxEntriesPerPartition);
          for (const oldKey of toEvict) {
            await this.deleteRedisEntry('semantic', oldKey, entry.isolation.partitionKey, entry.semanticGroupKey);
            evicted++;
          }
        }
      }
    }

    if (maxEntries > 0 && this.client.zrange) {
      const members = await this.client.zrange(this.layerIndexKey(entry.layer), 0, -1);
      if (members.length > maxEntries) {
        const toEvict = members.slice(0, members.length - maxEntries);
        for (const oldKey of toEvict) {
          await this.deleteRedisEntry(entry.layer, oldKey);
          evicted++;
        }
      }
    }

    return { evicted };
  }

  async listSemanticPartition<T>(
    partitionKey: string,
    semanticGroupKey: string,
    now = Date.now(),
  ): Promise<CacheEntryEnvelope<T>[]> {
    if (!this.client.zrevrange) return [];
    const partKey = this.semanticIndexKey(partitionKey, semanticGroupKey);
    const keys = await this.client.zrevrange(partKey, 0, -1);
    if (!keys.length) return [];

    const redisKeys = keys.map(k => this.entryKey('semantic', k));
    const raws = this.client.mget
      ? await this.client.mget(...redisKeys)
      : await Promise.all(redisKeys.map(rk => this.client.get(rk)));

    const entries: CacheEntryEnvelope<T>[] = [];
    for (let i = 0; i < keys.length; i++) {
      const raw = raws[i];
      if (!raw) {
        await this.client.zrem?.(partKey, keys[i]);
        continue;
      }
      try {
        const parsed = JSON.parse(raw) as CacheEntryEnvelope<T>;
        if (!parsed || parsed.expiresAt <= now) {
          await this.deleteRedisEntry('semantic', keys[i], partitionKey, semanticGroupKey);
          continue;
        }
        if (parsed.isolation.partitionKey === partitionKey && parsed.semanticGroupKey === semanticGroupKey) {
          entries.push(parsed);
        }
      } catch {
        await this.client.zrem?.(partKey, keys[i]);
      }
    }
    return entries;
  }

  async invalidate(filter?: CacheInvalidateFilter): Promise<Record<CacheLayerName, number>> {
    const removed: Record<CacheLayerName, number> = {
      response: 0,
      semantic: 0,
      embedding: 0,
    };
    if (!this.client.zrange) return removed;
    const targetLayers = filter?.layer && filter.layer !== 'all' ? [filter.layer] : ALL_LAYERS;
    for (const layer of targetLayers) {
      const keys = await this.client.zrange(this.layerIndexKey(layer), 0, -1);
      for (const key of keys) {
        const raw = await this.client.get(this.entryKey(layer, key));
        if (!raw) {
          await this.client.zrem?.(this.layerIndexKey(layer), key);
          continue;
        }
        try {
          const entry = JSON.parse(raw) as CacheEntryEnvelope;
          if (matchesInvalidateFilter(entry, filter)) {
            await this.deleteRedisEntry(layer, key, entry.isolation?.partitionKey, entry.semanticGroupKey);
            removed[layer]++;
          }
        } catch {
          await this.deleteRedisEntry(layer, key);
        }
      }
    }
    return removed;
  }

  async count(layer: CacheLayerName): Promise<number> {
    if (this.client.zcard) {
      return this.client.zcard(this.layerIndexKey(layer));
    }
    if (this.client.zrange) {
      return (await this.client.zrange(this.layerIndexKey(layer), 0, -1)).length;
    }
    return 0;
  }

  async clear(): Promise<void> {
    await this.invalidate();
  }
}

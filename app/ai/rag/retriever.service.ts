import { RebuildJobs, type InternalRebuildJob } from './internal/rebuild-jobs';
import { ForbiddenException, Inject, Injectable, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { AgentRunAccess, EmbeddingProvider } from '../contracts';
import { ConfigService } from '../../config/config.service';
import { AiCacheService } from '../cache/ai-cache.service';
import { VECTOR_STORE, wikiOwner } from '../store/store.interface';
import type {
  IndexedChunk,
  IndexedDocument,
  KnowledgeKind,
  VectorQueryResult,
  VectorRecord,
  VectorStore,
} from '../store/store.interface';
import { resolveChunker } from './chunker';
import { detectDocumentFormat, parseDocumentBuffer } from './internal/document-parser';
import { extractDocumentFrontmatter } from './internal/frontmatter';
import { resolveEmbedder } from './internal/load-embedding-config';
import { resolveRagFixturesPath, resolveRagOptions } from './internal/load-rag-config';
import type { ResolvedRagAclOptions } from './internal/load-rag-config';
import {
  ACL_DENY_ALL,
  buildAclFilter,
  matchesRagFilters,
  normalizeRagFilters,
} from './internal/metadata-filter';
import { applyRerank } from './internal/reranker';
import { RagWriteCoordinator } from './internal/write-coordinator';
import {
  extractTagsFromMeta,
  extractTagSourcesFromMeta,
  normalizeTags,
  runTaggingPipeline,
  serializeTagRule,
} from './internal/tagger';
import type { SerializedTagRule } from './internal/tagger';
import type {
  Chunk,
  DocumentFormat,
  RagFilter,
  TagRule,
  TagSource,
} from './rag.interface';
import { directoryRagSource, RAG_SOURCE, RagDirectoryNotFound } from './rag-source';
import type { PersistedSourceMetadata, RagSource } from './rag-source';
import { compileWiki, wikiEmbeddingText, wikiPage, wikiPages } from './wiki';

export interface RetrieveResult {
  hits: VectorQueryResult[];
}

export interface RetrieveOptions {
  /** 附加过滤条件或过滤条件数组（与服务端 ACL 策略按 AND 交集叠加） */
  filter?: RagFilter | readonly (RagFilter | undefined | null)[];
  /** 调用方隔离作用域（用于 ai.rag.acl.enforceScope 强制过滤） */
  scope?: string;
  /** 可选完整调用方访问上下文（供 Embedding 缓存权限维度隔离使用） */
  access?: AgentRunAccess;
  /** 是否应用全局 ai.rag.acl 策略，默认 true */
  enforceAcl?: boolean;
  /** 可选取消信号（透传至外部 HTTP Reranker） */
  signal?: AbortSignal;
}

export interface RagRebuildResult {
  ingested: number;
  chunks: number;
  succeeded: string[];
  skipped: string[];
  failed: { docId: string; stage: 'read' | 'embed' }[];
  wiki?: { pages: number; sections: number; generatedSections: number };
}

export interface RagDocumentWithMeta extends IndexedDocument {
  format: DocumentFormat;
  tags: string[];
  tagSources?: Record<string, TagSource>;
  meta?: Record<string, unknown>;
}

export interface RagDocumentUpsertInput {
  docId: string;
  /** 纯文本内容（与 contentBase64 / buffer 互斥） */
  content?: string;
  /** Base64 编码的二进制文件内容（PDF / DOCX / XLSX / CSV / HTML / MD / TXT 等） */
  contentBase64?: string;
  /** 原始 Buffer（供编程调用） */
  buffer?: Buffer;
  /** 可选原始文件名（用于识别格式） */
  filename?: string;
  /** 可选 MIME 类型 */
  mimeType?: string;
  /** 可选文档级业务元数据（如 scope、department、effectiveFrom 等） */
  metadata?: Record<string, unknown>;
  /** 可选显式人工标签 */
  tags?: string[];
  /** 可选单次入库自动打标开关覆盖 */
  autoTag?: {
    rules?: boolean;
    llm?: boolean;
  };
  /** 是否同时将原文持久化至配置的数据源（文件目录或 MySQL 表），默认 false */
  persistSource?: boolean;
}

export interface RagDocumentUpsertResult {
  docId: string;
  format: DocumentFormat;
  chunks: number;
  version: string;
  tags: string[];
  docTags: string[];
  tagSources: Record<string, TagSource>;
  matchedRules: {
    doc: string[];
    chunks: Record<number, string[]>;
  };
  persistedSource: boolean;
}

export type RagRebuildJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export type RagRebuildJobPhase = 'queued' | 'scanning' | 'indexing' | 'wiki' | 'syncing' | 'completed' | 'failed';

export interface RagRebuildJob {
  jobId: string;
  status: RagRebuildJobStatus;
  phase: RagRebuildJobPhase;
  totalDocuments: number;
  processedDocuments: number;
  currentDocId?: string;
  progress: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  result?: RagRebuildResult;
  error?: string;
}

export interface RagRebuildAccessOptions {
  scope?: string;
  filter?: RagFilter | readonly (RagFilter | undefined | null)[];
  admin?: boolean;
}

export interface RagTagSummaryItem {
  tag: string;
  docs: number;
  chunks: number;
  sources: TagSource[];
}

export interface RagTaggingConfigSummary {
  enabled: boolean;
  rules: SerializedTagRule[];
  llm: {
    enabled: boolean;
    model: string | null;
    level: 'doc' | 'chunk' | 'both';
    taxonomy: string[];
    strictTaxonomy: boolean;
    maxDocTags: number;
    maxChunkTags: number;
  };
  maxTagsPerDoc: number;
  maxTagsPerChunk: number;
  lowercase: boolean;
}

export interface RagAutoTagRequest {
  docId?: string;
  chunkIds?: string[];
  all?: boolean;
  engine?: 'rules' | 'llm' | 'both';
  level?: 'doc' | 'chunk' | 'both';
  rules?: TagRule[];
  taxonomy?: string[];
  strictTaxonomy?: boolean;
  model?: string;
  mode?: 'merge' | 'replace';
  dryRun?: boolean;
}

export interface RagAutoTagDocumentReport {
  docId: string;
  docTags: string[];
  addedTags: string[];
  finalTags: string[];
  matchedRules: string[];
  chunks: Array<{
    id: string;
    tags: string[];
    addedTags: string[];
    matchedRules: string[];
    tagSources: Record<string, TagSource>;
  }>;
}

export interface RagAutoTagResult {
  dryRun: boolean;
  engine: 'rules' | 'llm' | 'both';
  updatedChunks: number;
  documents: RagAutoTagDocumentReport[];
}


const revisions = new WeakMap<object, Map<string, number>>();
const SHARED_VECTOR_STORE_LOCKS = new WeakMap<object, Map<string, Promise<unknown>>>();

function serializeOnSharedVectorStore<T>(
  store: object,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  let map = SHARED_VECTOR_STORE_LOCKS.get(store);
  if (!map) {
    map = new Map();
    SHARED_VECTOR_STORE_LOCKS.set(store, map);
  }
  const previous = map.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tracked = next.catch(() => undefined).finally(() => {
    if (map!.get(key) === tracked) {
      map!.delete(key);
    }
  });
  map.set(key, tracked);
  return next;
}

const FORBIDDEN_CUSTOM_META_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'docId',
  'version',
  'start',
  'end',
  'kind',
  'wiki',
  'relativePath',
  'filePath',
  'root',
  'source',
  'collection',
]);

function sanitizeCustomMetadata(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_CUSTOM_META_KEYS.has(key) || !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(key)) {
      continue;
    }
    if (value === undefined || value === null) continue;
    safe[key] = value;
  }
  return safe;
}

function fuseRankings(raw: VectorQueryResult[], wiki: VectorQueryResult[], limit: number): VectorQueryResult[] {
  const ranking = new Map<string, { hit: VectorQueryResult; score: number }>();
  for (const hits of [raw, wiki]) {
    for (const [index, hit] of hits.entries()) {
      const entry = ranking.get(hit.id) ?? { hit, score: 0 };
      entry.score += 1 / (60 + index + 1);
      ranking.set(hit.id, entry);
    }
  }
  return [...ranking.values()]
    .sort((a, b) => b.score - a.score || b.hit.score - a.hit.score || a.hit.id.localeCompare(b.hit.id))
    .slice(0, Math.max(1, limit)).map(({ hit, score }) => ({ ...hit, score }));
}

function isEmbedding(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && Array.from(value).every(Number.isFinite);
}

function indexedLocation(text: string, chunk: Chunk): { start: number; end: number } | undefined {
  const { start, end } = chunk.meta ?? {};
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(start) || !Number.isInteger(end)
    || start < 0 || start >= end || end > text.length) return undefined;
  const window = text.slice(start, end);
  if (window === chunk.text) return { start, end };
  if (window.trim() !== chunk.text) return undefined;
  const exactStart = start + window.length - window.trimStart().length;
  return { start: exactStart, end: exactStart + chunk.text.length };
}

function sanitizeJobError(error: unknown): string {
  if (error instanceof RagDirectoryNotFound) return error.message;
  if (error instanceof Error) {
    return error.message.slice(0, 240);
  }
  return 'Rebuild failed';
}

function cloneJob(job: RagRebuildJob): RagRebuildJob {
  return {
    ...job,
    ...(job.result ? {
      result: {
        ...job.result,
        succeeded: [...job.result.succeeded],
        skipped: [...job.result.skipped],
        failed: job.result.failed.map(item => ({ ...item })),
        ...(job.result.wiki ? { wiki: { ...job.result.wiki } } : {}),
      },
    } : {}),
  };
}

function applyManualTagMutation(
  existingTags: string[],
  existingSources: Record<string, TagSource>,
  mode: 'set' | 'add' | 'remove',
  inputTags: string[],
  lowercase: boolean,
  limit: number,
): { tags: string[]; tagSources: Record<string, TagSource> } {
  const normalizedIncoming = normalizeTags(inputTags, { lowercase, limit });
  const incomingLower = new Set(normalizedIncoming.map(t => t.toLowerCase()));

  if (mode === 'set') {
    const nextSources: Record<string, TagSource> = {};
    for (const tag of normalizedIncoming) {
      const existingMatch = existingTags.find(t => t.toLowerCase() === tag.toLowerCase());
      nextSources[tag] = (existingMatch && existingSources[existingMatch]) || 'manual';
    }
    return { tags: normalizedIncoming, tagSources: nextSources };
  }

  if (mode === 'add') {
    const nextTags = [...existingTags];
    const nextSources: Record<string, TagSource> = { ...existingSources };
    const existingLower = new Map(existingTags.map(t => [t.toLowerCase(), t]));
    for (const tag of normalizedIncoming) {
      const key = tag.toLowerCase();
      if (existingLower.has(key)) {
        nextSources[existingLower.get(key)!] = 'manual';
        continue;
      }
      if (nextTags.length >= limit) break;
      nextTags.push(tag);
      existingLower.set(key, tag);
      nextSources[tag] = 'manual';
    }
    return { tags: nextTags, tagSources: nextSources };
  }

  // mode === 'remove'
  const nextTags = existingTags.filter(t => !incomingLower.has(t.toLowerCase()));
  const nextSources: Record<string, TagSource> = {};
  for (const tag of nextTags) {
    if (existingSources[tag]) nextSources[tag] = existingSources[tag];
  }
  return { tags: nextTags, tagSources: nextSources };
}

@Injectable()
export class RetrieverService {
  private readonly writeCoordinator: RagWriteCoordinator;
  private readonly rebuildJobs: RebuildJobs;
  private readonly scheduled = new Set<string>();
  private readonly kbVersionCache = new Map<string, string>();
  private kbMutationSeq = 0;
  private recoveryTimer?: NodeJS.Timeout;
  private stopped = false;
  private warnedUnsafeReplaceFallback = false;

  constructor(
    @Inject(VECTOR_STORE) private readonly vectorStore: VectorStore,
    private readonly configService: ConfigService,
    @Inject(RAG_SOURCE) private readonly source: RagSource = directoryRagSource(resolveRagFixturesPath(configService)),
    @Optional() private readonly cacheService?: AiCacheService,
  ) {
    const ragOptions = resolveRagOptions(configService);
    this.rebuildJobs = new RebuildJobs(vectorStore, source.key,
      configService.get<string>('ai.rag.rebuildJobsPath') ?? vectorStore.rebuildJobsPath);
    this.writeCoordinator = new RagWriteCoordinator({
      maxConcurrentWrites: ragOptions.maxConcurrentWrites,
      maxConcurrentWritesPerScope: ragOptions.maxConcurrentWritesPerScope,
    });
  }

  ingestFromDirectory(dir: string): Promise<RagRebuildResult> {
    const options = resolveRagOptions(this.configService);
    const root = this.sourceKey(dir);
    return this.writeCoordinator.runRootRebuild(root, () => this.indexSource(directoryRagSource(dir, options.parsers), false));
  }

  rebuild(dir?: string, access?: RagRebuildAccessOptions): Promise<RagRebuildResult> {
    const options = resolveRagOptions(this.configService);
    const root = this.sourceKey(dir);
    return this.writeCoordinator.runRootRebuild(root, async () => {
      const docMetadata = new Map<string, Record<string, unknown>>();
      const docChunkCounts = new Map<string, number>();
      const rawResult = await this.indexSource(
        dir === undefined ? this.source : directoryRagSource(dir, options.parsers),
        true,
        undefined,
        (docId, meta, chunkCount) => {
          docMetadata.set(docId, meta);
          if (chunkCount !== undefined) {
            docChunkCounts.set(docId, chunkCount);
          }
        },
      );
      return this.projectRebuildResult(rawResult, docMetadata, docChunkCounts, access, options.acl);
    });
  }

  /**
   * 发起异步全量重建任务，立即返回 job 快照，支持轮询进度与阶段。
   */
  startRebuildJob(dir?: string, access?: RagRebuildAccessOptions): RagRebuildJob {
    const now = new Date().toISOString();
    const job: RagRebuildJob = {
      jobId: randomUUID(),
      status: 'queued',
      phase: 'queued',
      totalDocuments: 0,
      processedDocuments: 0,
      progress: 0,
      createdAt: now,
      updatedAt: now,
    };
    const entry: InternalRebuildJob = {
      job,
      ...(access?.scope !== undefined ? { ownerScope: access.scope } : {}),
      docMetadata: new Map(),
      docChunkCounts: new Map(),
    };
    if (dir !== undefined) entry.dir = resolve(dir);
    this.rebuildJobs.save(entry);
    this.scheduleRebuild(entry);
    return cloneJob(job);
  }

  onModuleInit(): void {
    if (!this.rebuildJobs.persistent || this.recoveryTimer) return;
    const recover = () => {
      try {
        for (const entry of this.rebuildJobs.list()) {
          if (this.rebuildJobs.isRecoverable(entry.job)) {
            this.scheduleRebuild(entry);
          }
        }
      } catch (error) {
        console.error('[RAG] Rebuild recovery scan failed', error);
      }
    };
    recover();
    this.recoveryTimer = setInterval(recover, 10_000);
    this.recoveryTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
  }

  private scheduleRebuild(snapshot: InternalRebuildJob): void {
    const id = snapshot.job.jobId;
    if (this.stopped || this.scheduled.has(id)) return;
    this.scheduled.add(id);
    void this.writeCoordinator.runRootRebuild(this.sourceKey(snapshot.dir), async () => {
      if (this.stopped) return;
      await this.rebuildJobs.claim(id, async entry => {
        const { job, dir, attempt } = entry;
        const assertOwner = () => {
          if (this.stopped || this.rebuildJobs.get(id)?.attempt !== attempt) {
            throw new Error('Rebuild lease lost');
          }
        };
        let lastWrite = 0;
        const update = (patch: Partial<RagRebuildJob>) => {
          const changed = patch.phase && patch.phase !== job.phase;
          Object.assign(job, patch, { updatedAt: new Date().toISOString() });
          if (!changed && !patch.status && Date.now() - lastWrite < 200) return;
          if (lastWrite) assertOwner();
          this.rebuildJobs.save(entry);
          lastWrite = Date.now();
        };
        entry.docMetadata.clear();
        entry.docChunkCounts.clear();
        update({ status: 'running', phase: 'scanning', startedAt: new Date().toISOString(),
          progress: 5, totalDocuments: 0, processedDocuments: 0, currentDocId: undefined });
        try {
          const options = resolveRagOptions(this.configService);
          const target = dir === undefined ? this.source : directoryRagSource(dir, options.parsers);
          const result = await this.indexSource(target, true, update, (docId, meta, count) => {
            entry.docMetadata.set(docId, meta);
            if (count !== undefined) entry.docChunkCounts.set(docId, count);
          }, assertOwner);
          const allFailed = result.failed.length > 0 && !result.succeeded.length && !result.skipped.length;
          update({
            ...(allFailed
              ? { status: 'failed' as const, phase: 'failed' as const, error: 'All documents failed to rebuild' }
              : { status: 'succeeded' as const, phase: 'completed' as const }),
            progress: 100, currentDocId: undefined, finishedAt: new Date().toISOString(), result,
          });
        } catch (error) {
          if (this.stopped || this.rebuildJobs.get(id)?.attempt !== attempt) return;
          update({ status: 'failed', phase: 'failed', currentDocId: undefined,
            finishedAt: new Date().toISOString(), error: sanitizeJobError(error) });
        }
      });
    }).catch(error => {
      console.error('[RAG] Rebuild scheduling failed', id, error);
    }).finally(() => this.scheduled.delete(id));
  }

  listRebuildJobs(access?: RagRebuildAccessOptions): RagRebuildJob[] {
    const acl = resolveRagOptions(this.configService).acl;
    const projected: RagRebuildJob[] = [];
    for (const entry of this.rebuildJobs.list()) {
      const visible = this.projectRebuildJob(entry, access, acl);
      if (visible) {
        projected.push(visible);
      }
    }
    return projected.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  getRebuildJob(jobId: string, access?: RagRebuildAccessOptions): RagRebuildJob | null {
    const entry = this.rebuildJobs.get(jobId);
    if (!entry) return null;
    const acl = resolveRagOptions(this.configService).acl;
    return this.projectRebuildJob(entry, access, acl);
  }

  private isRebuildDocVisible(
    docId: string,
    docMeta: Record<string, unknown> | undefined,
    access: RagRebuildAccessOptions | undefined,
    acl: ResolvedRagAclOptions,
  ): boolean {
    if (!access || access.admin === true) {
      return true;
    }
    if (access.scope !== undefined) {
      const docScope = docMeta?.[acl.scopeField];
      if (
        docScope !== undefined
        && docScope !== access.scope
        && (!acl.publicScopeValue || docScope !== acl.publicScopeValue)
      ) {
        return false;
      }
    }
    const extraFilters = normalizeRagFilters(access.filter);
    if (extraFilters.length > 0) {
      const synthetic: IndexedChunk = {
        id: docId,
        docId,
        text: '',
        meta: docMeta,
      };
      if (!matchesRagFilters(synthetic, extraFilters)) {
        return false;
      }
    }
    return true;
  }

  private projectRebuildResult(
    result: RagRebuildResult,
    docMetadata: Map<string, Record<string, unknown>>,
    docChunkCounts: Map<string, number>,
    access: RagRebuildAccessOptions | undefined,
    acl: ResolvedRagAclOptions,
  ): RagRebuildResult {
    if (!access || access.admin === true) {
      return {
        ...result,
        succeeded: [...result.succeeded],
        skipped: [...result.skipped],
        failed: result.failed.map(item => ({ ...item })),
        ...(result.wiki ? { wiki: { ...result.wiki } } : {}),
      };
    }

    const succeeded = result.succeeded.filter(
      docId => this.isRebuildDocVisible(docId, docMetadata.get(docId), access, acl),
    );
    const skipped = result.skipped.filter(
      docId => this.isRebuildDocVisible(docId, docMetadata.get(docId), access, acl),
    );
    const failed = result.failed
      .filter(item => this.isRebuildDocVisible(item.docId, docMetadata.get(item.docId), access, acl))
      .map(item => ({ ...item }));

    return {
      ...result,
      succeeded,
      skipped,
      failed,
      ...(result.wiki ? { wiki: { ...result.wiki } } : {}),
    };
  }

  private projectRebuildJob(
    entry: InternalRebuildJob,
    access: RagRebuildAccessOptions | undefined,
    acl: ResolvedRagAclOptions,
  ): RagRebuildJob | null {
    if (access && access.admin !== true && access.scope !== undefined) {
      if (entry.ownerScope !== access.scope) {
        return null;
      }
    }
    const cloned = cloneJob(entry.job);
    if (!access || access.admin === true) {
      return cloned;
    }
    if (
      cloned.currentDocId !== undefined
      && !this.isRebuildDocVisible(cloned.currentDocId, entry.docMetadata.get(cloned.currentDocId), access, acl)
    ) {
      delete cloned.currentDocId;
    }
    if (cloned.result) {
      cloned.result = this.projectRebuildResult(cloned.result, entry.docMetadata, entry.docChunkCounts, access, acl);
    }
    return cloned;
  }

  /**
   * 单文档增量入库（支持纯文本与 PDF/DOCX/XLSX/CSV/HTML 等多格式二进制上传），
   * 自动执行文档解析、Frontmatter 提取、规则打标、LLM 自动打标、向量化与单文档原子替换。
   */
  upsertDocument(
    input: RagDocumentUpsertInput,
    options?: RetrieveOptions,
    dir?: string,
  ): Promise<RagDocumentUpsertResult> {
    const ragOptions = resolveRagOptions(this.configService);
    const root = this.sourceKey(dir);
    const docId = input.docId.trim();
    if (!docId) return Promise.reject(new Error('docId is required'));

    return this.writeCoordinator.runDocumentWrite(root, options?.scope, docId, async () => {

      const rawBuffer = input.buffer
        ?? (input.contentBase64 !== undefined
          ? Buffer.from(input.contentBase64, 'base64')
          : Buffer.from(input.content ?? '', 'utf8'));

      const parsed = await parseDocumentBuffer(
        rawBuffer,
        { docId, filename: input.filename ?? docId, mimeType: input.mimeType },
        ragOptions.parsers,
      );

      const text = parsed.text;
      let frontmatterMeta: Record<string, unknown> = {};
      if (parsed.format !== 'json') {
        const fm = extractDocumentFrontmatter(text);
        if (fm.hasFrontmatter) {
          frontmatterMeta = fm.metadata;
        }
      }

      const customMeta = sanitizeCustomMetadata(input.metadata);
      const docMetadata: Record<string, unknown> = {
        ...parsed.metadata,
        ...frontmatterMeta,
        ...customMeta,
      };

      // 强制 ACL scope 校验：开启 enforceScope 时，调用方不可伪造其他租户 scope
      const scopeField = ragOptions.acl.scopeField;
      if (ragOptions.acl.enforceScope && options?.enforceAcl !== false) {
        const callerScope = options?.scope;
        if (!callerScope && ragOptions.acl.denyUnscoped) {
          throw new ForbiddenException('Caller scope is required when RAG ACL scope enforcement is enabled');
        }
        if (callerScope) {
          const explicitScope = docMetadata[scopeField];
          if (
            explicitScope !== undefined
            && explicitScope !== callerScope
            && explicitScope !== ragOptions.acl.publicScopeValue
          ) {
            throw new ForbiddenException(`Document metadata "${scopeField}" cannot target another scope`);
          }
          if (explicitScope === undefined) {
            docMetadata[scopeField] = callerScope;
          }
        }
      }

      // 租户/ACL 覆盖保护：预检一次以便明显越权时快速失败，避免无意义的向量化/打标开销；
      // 真正写入前还会在跨实例共享文档锁内复验，彻底消除多实例并发上传覆盖竞争窗口。
      const effectiveFilters = this.resolveEffectiveFilters(options);
      if (effectiveFilters === ACL_DENY_ALL) {
        throw new ForbiddenException('Caller scope is required when RAG ACL scope enforcement is enabled');
      }
      await this.assertDocumentOverwriteAllowed(root, docId, dir, effectiveFilters, ragOptions.acl, options);

      const sourceMeta = { ...this.source.meta, docId };
      const chunker = resolveChunker(ragOptions);
      const chunks = chunker.chunk(text, { ...docMetadata, ...sourceMeta });
      if (!chunks.length) {
        throw new Error('Document produced no indexable text chunks');
      }

      const frontmatterTags = normalizeTags(frontmatterMeta.tags, { lowercase: ragOptions.tagging.lowercase });
      const parserKeywords = normalizeTags(parsed.metadata.keywords, { lowercase: ragOptions.tagging.lowercase });
      const manualTags = normalizeTags(input.tags ?? customMeta.tags, { lowercase: ragOptions.tagging.lowercase });

      const tagResult = await runTaggingPipeline(
        this.configService,
        ragOptions.tagging,
        {
          docId,
          text,
          format: parsed.format,
          docMetadata,
          chunks: chunks.map((chunk, index) => ({ index, text: chunk.text, meta: chunk.meta })),
        },
        {
          frontmatterTags,
          parserKeywords,
          manualTags,
          ...(input.autoTag?.rules !== undefined ? { enableRules: input.autoTag.rules } : {}),
          ...(input.autoTag?.llm !== undefined ? { enableLlm: input.autoTag.llm } : {}),
        },
      );

      const embeddings = await this.embedTexts(
        chunks.map(chunk => chunk.text),
        {
          root,
          scope: options?.scope,
          access: options?.access,
          filter: effectiveFilters,
        },
      );
      const expectedDimensions = embeddings[0]?.length;
      if (embeddings.length !== chunks.length || Array.from(embeddings).some(
        embedding => !isEmbedding(embedding) || embedding.length !== expectedDimensions,
      )) {
        throw new Error('Invalid document embeddings');
      }

      const version = createHash('sha256').update(text).digest('hex');
      const documentRecords: VectorRecord[] = chunks.map((chunk, index) => {
        const { start, end, kind, wiki, ...meta } = chunk.meta ?? {};
        const location = indexedLocation(text, chunk);
        const identity = JSON.stringify([root, docId, version, index, location, chunk.text]);
        const chunkTags = tagResult.chunkTags[index];
        const chunkOwnTags = tagResult.chunkOwnTags[index];
        const chunkTagSources = tagResult.chunkTagSources[index];

        const mergedMeta: Record<string, unknown> = {
          ...docMetadata,
          ...meta,
          ...sourceMeta,
          format: parsed.format,
          relativePath: docId,
          version,
          ...location,
          ...(tagResult.applied || chunkTags.length > 0 ? { tags: chunkTags } : {}),
          ...(tagResult.applied ? {
            docTags: tagResult.docTags,
            ...(chunkOwnTags.length ? { chunkTags: chunkOwnTags } : {}),
            tagSources: chunkTagSources,
          } : {}),
        };

        return {
          id: createHash('sha256').update(identity).digest('hex'),
          docId,
          root,
          text: chunk.text,
          embedding: embeddings[index],
          meta: mergedMeta,
        };
      });

      const shouldPersistSource = input.persistSource === true && dir === undefined && Boolean(this.source.saveDocument);

      // J03 + H02：在共享文档互斥锁内原子执行“归属复验 -> 原文持久化 -> 向量索引替换（失败回滚原文）”，
      // 防止多个检索实例并发上传同一新 docId 时绕过租户隔离互相覆盖。
      const persistedSource = await this.withIndexLock(root, async () => {
        await this.assertDocumentOverwriteAllowed(root, docId, dir, effectiveFilters, ragOptions.acl, options);

        let didPersistSource = false;
        let previousSourceSnapshot: Awaited<ReturnType<NonNullable<RagSource['readDocumentSnapshot']>>> | null = null;

        if (shouldPersistSource && this.source.saveDocument) {
          if (this.source.readDocumentSnapshot) {
            previousSourceSnapshot = await this.source.readDocumentSnapshot(docId).catch(() => null);
          }
          const { tags: _ignoredTags, ...persistedCustomMeta } = customMeta;
          const persistedMetadataRecord: Record<string, unknown> = {
            ...persistedCustomMeta,
            ...(docMetadata[scopeField] !== undefined ? { [scopeField]: docMetadata[scopeField] } : {}),
          };
          const persistedMeta: PersistedSourceMetadata = {
            ...(Object.keys(persistedMetadataRecord).length > 0 ? { metadata: persistedMetadataRecord } : {}),
            ...(manualTags.length > 0 ? { tags: manualTags } : {}),
          };
          await this.source.saveDocument(
            docId,
            input.content !== undefined ? input.content : rawBuffer,
            persistedMeta,
          );
          didPersistSource = true;
        }

        try {
          await this.writeCoordinator.withDocumentCommitBarrier(root, async () => {
            if (typeof this.vectorStore.publishDocumentVersion === 'function') {
              await this.vectorStore.publishDocumentVersion(root, docId, version, documentRecords);
              return;
            }
            if (typeof this.vectorStore.replaceDocument === 'function') {
              await this.vectorStore.replaceDocument(root, docId, documentRecords);
              return;
            }
            if (ragOptions.requireAtomicReplace) {
              throw new Error('VectorStore driver must implement replaceDocument() or publishDocumentVersion() when ai.rag.requireAtomicReplace is enabled');
            }
            // 未实现原子 replaceDocument 的自定义驱动：优先“先写新分片、再删旧分片”两阶段替代方案
            if (typeof this.vectorStore.listChunks === 'function' && typeof this.vectorStore.deleteChunks === 'function') {
              const previousChunks = await this.vectorStore.listChunks(root, { docId, kind: 'rag' });
              const previousWiki = await this.vectorStore.listChunks(root, { kind: 'wiki' });
              const nextIds = new Set(documentRecords.map(r => r.id));
              const staleIds = [
                ...previousChunks.filter(c => !nextIds.has(c.id)).map(c => c.id),
                ...previousWiki.filter(c => wikiOwner(c) === docId && !nextIds.has(c.id)).map(c => c.id),
              ];
              await this.vectorStore.upsert(documentRecords);
              if (staleIds.length > 0) {
                await this.vectorStore.deleteChunks(root, staleIds);
              }
              return;
            }
            if (!this.warnedUnsafeReplaceFallback) {
              this.warnedUnsafeReplaceFallback = true;
              console.warn('[RetrieverService] Custom VectorStore does not implement replaceDocument() or deleteChunks(); falling back to removeDocument + upsert');
            }
            if (this.vectorStore.removeDocument) {
              await this.vectorStore.removeDocument(root, docId);
            }
            await this.vectorStore.upsert(documentRecords);
          });
        } catch (indexError) {
          if (didPersistSource && this.source.saveDocument) {
            if (previousSourceSnapshot) {
              const restoreContent = previousSourceSnapshot.isBinary
                ? previousSourceSnapshot.content
                : previousSourceSnapshot.content.toString('utf8');
              await this.source.saveDocument(
                docId,
                restoreContent,
                previousSourceSnapshot.metadata ?? {},
              ).catch(() => undefined);
            } else if (this.source.deleteDocument) {
              await this.source.deleteDocument(docId).catch(() => undefined);
            }
          }
          throw indexError;
        }

        return didPersistSource;
      });

      const allDocAndChunkTags = normalizeTags(
        [...tagResult.docTags, ...tagResult.chunkTags.flat()],
        { lowercase: ragOptions.tagging.lowercase, limit: 64 },
      );

      return {
        docId,
        format: parsed.format,
        chunks: documentRecords.length,
        version,
        tags: allDocAndChunkTags,
        docTags: tagResult.docTags,
        tagSources: tagResult.docTagSources,
        matchedRules: tagResult.matchedRules,
        persistedSource,
      };
    });
  }

  async listDocuments(dir?: string, options?: RetrieveOptions): Promise<IndexedDocument[]> {
    const root = this.sourceKey(dir);
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) return [];

    if (resolved.length > 0) {
      if (!this.vectorStore.listChunks) {
        return [];
      }
      const chunks = await this.vectorStore.listChunks(root, {
        kind: 'rag',
        filter: resolved,
      });
      const counts = new Map<string, number>();
      for (const chunk of chunks) {
        counts.set(chunk.docId, (counts.get(chunk.docId) ?? 0) + 1);
      }
      return [...counts.keys()].sort().map(docId => ({ docId, chunks: counts.get(docId)! }));
    }

    if (!this.vectorStore.documents) throw new Error('VectorStore does not support listing documents');
    return this.vectorStore.documents(root);
  }

  /**
   * 列出文档及其聚合标签、格式与基础元数据（受 ACL 过滤保护）。
   */
  async listDocumentsWithMeta(dir?: string, options?: RetrieveOptions): Promise<RagDocumentWithMeta[]> {
    const root = this.sourceKey(dir);
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) return [];

    if (!this.vectorStore.listChunks) {
      if (resolved.length > 0) return [];
      const base = await this.listDocuments(dir, options);
      return base.map(doc => ({
        ...doc,
        format: detectDocumentFormat({ docId: doc.docId }),
        tags: [],
      }));
    }

    const chunks = await this.vectorStore.listChunks(root, {
      kind: 'rag',
      ...(resolved.length > 0 ? { filter: resolved } : {}),
    });

    const grouped = new Map<string, {
      chunks: number;
      format: DocumentFormat;
      tags: string[];
      tagSources: Record<string, TagSource>;
      meta: Record<string, unknown>;
    }>();

    for (const chunk of chunks) {
      let entry = grouped.get(chunk.docId);
      if (!entry) {
        const rawFmt = typeof chunk.meta?.format === 'string'
          ? (chunk.meta.format as DocumentFormat)
          : detectDocumentFormat({ docId: chunk.docId });
        const summaryMeta: Record<string, unknown> = {};
        for (const key of ['scope', 'tenant', 'department', 'title', 'author', 'effectiveFrom', 'effectiveTo']) {
          if (chunk.meta?.[key] !== undefined) summaryMeta[key] = chunk.meta[key];
        }
        entry = {
          chunks: 0,
          format: rawFmt,
          tags: [],
          tagSources: {},
          meta: summaryMeta,
        };
        grouped.set(chunk.docId, entry);
      }
      entry.chunks++;
      const chunkTags = extractTagsFromMeta(chunk.meta);
      const chunkSources = extractTagSourcesFromMeta(chunk.meta);
      const existingLower = new Set(entry.tags.map(t => t.toLowerCase()));
      for (const tag of chunkTags) {
        if (!existingLower.has(tag.toLowerCase())) {
          entry.tags.push(tag);
          existingLower.add(tag.toLowerCase());
        }
        if (chunkSources[tag] && !entry.tagSources[tag]) {
          entry.tagSources[tag] = chunkSources[tag];
        }
      }
    }

    return [...grouped.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([docId, entry]) => ({
        docId,
        chunks: entry.chunks,
        format: entry.format,
        tags: entry.tags,
        ...(Object.keys(entry.tagSources).length ? { tagSources: entry.tagSources } : {}),
        ...(Object.keys(entry.meta).length ? { meta: entry.meta } : {}),
      }));
  }

  /**
   * 按文档、标签与 ACL 条件分页列出切片（支撑在线打标 API 与 UI）。
   */
  async listChunks(
    dir: string | undefined,
    query: { docId?: string; tag?: string; limit?: number; offset?: number } = {},
    options?: RetrieveOptions,
  ): Promise<{ total: number; limit: number; offset: number; items: IndexedChunk[] }> {
    if (!this.vectorStore.listChunks) {
      throw new Error('VectorStore does not support listing chunks');
    }
    const root = this.sourceKey(dir);
    const resolved = this.resolveEffectiveFilters(options);
    const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    if (resolved === ACL_DENY_ALL) {
      return { total: 0, limit, offset, items: [] };
    }

    const filters: RagFilter[] = [...resolved];
    if (query.tag && query.tag.trim()) {
      filters.push({ tags: [query.tag.trim()] });
    }
    const all = await this.vectorStore.listChunks(root, {
      docId: query.docId,
      kind: 'rag',
      ...(filters.length > 0 ? { filter: filters } : {}),
    });

    return {
      total: all.length,
      limit,
      offset,
      items: all.slice(offset, offset + limit),
    };
  }

  /**
   * 聚合当前 ACL 可见范围内的全部标签统计（文档数、切片数、来源）及服务端打标配置摘要。
   */
  async listTags(dir?: string, options?: RetrieveOptions): Promise<{
    tags: RagTagSummaryItem[];
    tagging: RagTaggingConfigSummary;
  }> {
    const tagging = this.getTaggingConfigSummary();
    if (!this.vectorStore.listChunks) {
      return { tags: [], tagging };
    }
    const root = this.sourceKey(dir);
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) {
      return { tags: [], tagging };
    }
    const chunks = await this.vectorStore.listChunks(root, {
      kind: 'rag',
      ...(resolved.length > 0 ? { filter: resolved } : {}),
    });

    const stats = new Map<string, { label: string; docs: Set<string>; chunks: number; sources: Set<TagSource> }>();
    for (const chunk of chunks) {
      const tags = extractTagsFromMeta(chunk.meta);
      const sources = extractTagSourcesFromMeta(chunk.meta);
      for (const tag of tags) {
        const key = tag.toLowerCase();
        let entry = stats.get(key);
        if (!entry) {
          entry = { label: tag, docs: new Set<string>(), chunks: 0, sources: new Set<TagSource>() };
          stats.set(key, entry);
        }
        entry.docs.add(chunk.docId);
        entry.chunks++;
        entry.sources.add(sources[tag] ?? 'frontmatter');
      }
    }

    const items: RagTagSummaryItem[] = [...stats.values()]
      .sort((a, b) => b.chunks - a.chunks || a.label.localeCompare(b.label))
      .map(entry => ({
        tag: entry.label,
        docs: entry.docs.size,
        chunks: entry.chunks,
        sources: [...entry.sources].sort(),
      }));

    return { tags: items, tagging };
  }

  getTaggingConfigSummary(): RagTaggingConfigSummary {
    const { tagging } = resolveRagOptions(this.configService);
    return {
      enabled: tagging.enabled,
      rules: tagging.rules.map((rule, index) => serializeTagRule(rule, index)),
      llm: {
        enabled: tagging.llm.enabled,
        model: tagging.llm.model ?? null,
        level: tagging.llm.level,
        taxonomy: [...tagging.llm.taxonomy],
        strictTaxonomy: tagging.llm.strictTaxonomy,
        maxDocTags: tagging.llm.maxDocTags,
        maxChunkTags: tagging.llm.maxChunkTags,
      },
      maxTagsPerDoc: tagging.maxTagsPerDoc,
      maxTagsPerChunk: tagging.maxTagsPerChunk,
      lowercase: tagging.lowercase,
    };
  }

  /**
   * 在线文档级手动打标（原地更新该文档所有切片元数据，不重算向量）。
   */
  updateDocumentTags(
    dir: string | undefined,
    docId: string,
    mode: 'set' | 'add' | 'remove',
    tags: string[],
    options?: RetrieveOptions,
  ): Promise<{ docId: string; updatedChunks: number; tags: string[]; tagSources: Record<string, TagSource> }> {
    const root = this.sourceKey(dir);
    return this.writeCoordinator.runDocumentWrite(root, options?.scope, docId, async () => {
      if (!this.vectorStore.listChunks || !this.vectorStore.updateChunksMeta) {
        throw new Error('VectorStore does not support online chunk metadata updates');
      }
      const ragOptions = resolveRagOptions(this.configService);
      const resolved = this.resolveEffectiveFilters(options);
      if (resolved === ACL_DENY_ALL) {
        return { docId, updatedChunks: 0, tags: [], tagSources: {} };
      }

      return this.withIndexLock(root, async () => {
        const chunks = await this.vectorStore.listChunks!(root, {
          docId,
          kind: 'rag',
          ...(resolved.length > 0 ? { filter: resolved } : {}),
        });
        if (!chunks.length) {
          return { docId, updatedChunks: 0, tags: [], tagSources: {} };
        }

        const lowercase = ragOptions.tagging.lowercase;
        const maxDoc = ragOptions.tagging.maxTagsPerDoc;
        const maxChunk = ragOptions.tagging.maxTagsPerChunk;

        // 计算新的文档级标签
        const firstMeta = chunks[0].meta ?? {};
        const currentDocTags = Array.isArray(firstMeta.docTags)
          ? normalizeTags(firstMeta.docTags, { lowercase, limit: maxDoc })
          : extractTagsFromMeta(firstMeta, lowercase);
        const currentDocSources = extractTagSourcesFromMeta(firstMeta);
        const nextDoc = applyManualTagMutation(currentDocTags, currentDocSources, mode, tags, lowercase, maxDoc);
        const removeSet = mode === 'remove'
          ? new Set(normalizeTags(tags, { lowercase }).map(t => t.toLowerCase()))
          : new Set<string>();

        const updates: Array<{ id: string; meta: Record<string, unknown> }> = [];
        for (const chunk of chunks) {
          const meta = { ...(chunk.meta ?? {}) };
          const existingOwn = Array.isArray(meta.chunkTags)
            ? normalizeTags(meta.chunkTags, { lowercase, limit: maxChunk })
            : [];
          const filteredOwn = mode === 'remove'
            ? existingOwn.filter(t => !removeSet.has(t.toLowerCase()))
            : existingOwn;
          const existingSources = extractTagSourcesFromMeta(meta);

          const mergedTags: string[] = [...nextDoc.tags];
          const mergedSources: Record<string, TagSource> = { ...nextDoc.tagSources };
          const seenLower = new Set(mergedTags.map(t => t.toLowerCase()));
          for (const ownTag of filteredOwn) {
            if (seenLower.has(ownTag.toLowerCase()) || mergedTags.length >= maxChunk) continue;
            mergedTags.push(ownTag);
            seenLower.add(ownTag.toLowerCase());
            mergedSources[ownTag] = existingSources[ownTag] ?? 'manual';
          }

          meta.tags = mergedTags;
          meta.docTags = nextDoc.tags;
          if (filteredOwn.length > 0) {
            meta.chunkTags = filteredOwn;
          } else {
            delete meta.chunkTags;
          }
          meta.tagSources = mergedSources;
          updates.push({ id: chunk.id, meta });
        }

        const updatedChunks = await this.writeCoordinator.withDocumentCommitBarrier(root, () =>
          this.vectorStore.updateChunksMeta!(root, updates),
        );
        if (updatedChunks > 0 && dir === undefined && this.source.readDocumentMetadata && this.source.saveDocumentMetadata) {
          const existingSourceMeta = await this.source.readDocumentMetadata(docId);
          if (existingSourceMeta) {
            const manualDocTags = nextDoc.tags.filter(t => nextDoc.tagSources[t] === 'manual');
            await this.source.saveDocumentMetadata(docId, {
              ...(existingSourceMeta.metadata ? { metadata: existingSourceMeta.metadata } : {}),
              ...(manualDocTags.length > 0 ? { tags: manualDocTags } : {}),
            });
          }
        }
        return {
          docId,
          updatedChunks,
          tags: nextDoc.tags,
          tagSources: nextDoc.tagSources,
        };
      });
    });
  }

  /**
   * 在线切片级手动打标（支持单切片或批量切片原地改标）。
   */
  updateChunksTags(
    dir: string | undefined,
    chunkIds: string[],
    mode: 'set' | 'add' | 'remove',
    tags: string[],
    options?: RetrieveOptions,
  ): Promise<{
    updatedChunks: number;
    chunks: Array<{ id: string; docId: string; tags: string[]; tagSources: Record<string, TagSource> }>;
  }> {
    return this.writeCoordinator.runScopedWrite(options?.scope, async () => {
      if (!this.vectorStore.loadChunk || !this.vectorStore.updateChunksMeta) {
        throw new Error('VectorStore does not support online chunk metadata updates');
      }
      const root = this.sourceKey(dir);
      const ragOptions = resolveRagOptions(this.configService);
      const resolved = this.resolveEffectiveFilters(options);
      if (resolved === ACL_DENY_ALL) {
        return { updatedChunks: 0, chunks: [] };
      }

      const lowercase = ragOptions.tagging.lowercase;
      const maxChunk = ragOptions.tagging.maxTagsPerChunk;
      const uniqueIds = [...new Set(chunkIds.filter(id => typeof id === 'string' && id.trim()))];

      const updates: Array<{ id: string; meta: Record<string, unknown> }> = [];
      const results: Array<{ id: string; docId: string; tags: string[]; tagSources: Record<string, TagSource> }> = [];

      for (const id of uniqueIds) {
        const chunk = await this.vectorStore.loadChunk(root, id);
        if (!chunk) continue;
        if (resolved.length > 0 && !matchesRagFilters(chunk, resolved)) continue;

        const meta = { ...(chunk.meta ?? {}) };
        const existingTags = extractTagsFromMeta(meta, lowercase);
        const existingSources = extractTagSourcesFromMeta(meta);
        const next = applyManualTagMutation(existingTags, existingSources, mode, tags, lowercase, maxChunk);

        const docTags = Array.isArray(meta.docTags)
          ? normalizeTags(meta.docTags, { lowercase })
          : [];
        const docLower = new Set(docTags.map(t => t.toLowerCase()));
        const ownTags = next.tags.filter(t => !docLower.has(t.toLowerCase()));

        meta.tags = next.tags;
        meta.tagSources = next.tagSources;
        if (ownTags.length > 0) {
          meta.chunkTags = ownTags;
        } else {
          delete meta.chunkTags;
        }

        updates.push({ id: chunk.id, meta });
        results.push({ id: chunk.id, docId: chunk.docId, tags: next.tags, tagSources: next.tagSources });
      }

      const updatedChunks = updates.length > 0
        ? await this.writeCoordinator.withDocumentCommitBarrier(root, () => this.vectorStore.updateChunksMeta!(root, updates))
        : 0;
      if (updatedChunks > 0) {
        this.bumpKnowledgeBaseVersion(root);
      }

      return { updatedChunks, chunks: results };
    });
  }

  /**
   * 在线自动打标（对已索引文档/切片执行规则打标器与/或 LLM 自动打标签，支持 dryRun 预览）。
   */
  async autoTagIndexed(
    dir: string | undefined,
    request: RagAutoTagRequest,
    options?: RetrieveOptions,
  ): Promise<RagAutoTagResult> {
    const execute = async (): Promise<RagAutoTagResult> => {
      if (!this.vectorStore.listChunks || !this.vectorStore.updateChunksMeta) {
        throw new Error('VectorStore does not support online auto-tagging');
      }
      const root = this.sourceKey(dir);
      const ragOptions = resolveRagOptions(this.configService);
      const engine = request.engine ?? 'both';
      const mode = request.mode ?? 'merge';
      const dryRun = request.dryRun === true;
      const lowercase = ragOptions.tagging.lowercase;
      const maxDoc = ragOptions.tagging.maxTagsPerDoc;
      const maxChunk = ragOptions.tagging.maxTagsPerChunk;

      const resolved = this.resolveEffectiveFilters(options);
      if (resolved === ACL_DENY_ALL) {
        return { dryRun, engine, updatedChunks: 0, documents: [] };
      }

      let targetChunks: IndexedChunk[];
      if (request.chunkIds?.length) {
        const wanted = new Set(request.chunkIds);
        const all = await this.vectorStore.listChunks(root, {
          ...(request.docId ? { docId: request.docId } : {}),
          kind: 'rag',
          ...(resolved.length > 0 ? { filter: resolved } : {}),
        });
        targetChunks = all.filter(c => wanted.has(c.id));
      } else if (request.docId) {
        targetChunks = await this.vectorStore.listChunks(root, {
          docId: request.docId,
          kind: 'rag',
          ...(resolved.length > 0 ? { filter: resolved } : {}),
        });
      } else if (request.all === true) {
        targetChunks = await this.vectorStore.listChunks(root, {
          kind: 'rag',
          ...(resolved.length > 0 ? { filter: resolved } : {}),
        });
      } else {
        throw new Error('Must specify docId, chunkIds, or all=true');
      }

      // 按 docId 分组执行打标管线
      const byDoc = new Map<string, IndexedChunk[]>();
      for (const chunk of targetChunks) {
        const list = byDoc.get(chunk.docId) ?? [];
        list.push(chunk);
        byDoc.set(chunk.docId, list);
      }

      const enableRules = engine === 'rules' || engine === 'both';
      const enableLlm = engine === 'llm' || engine === 'both';
      const updates: Array<{ id: string; meta: Record<string, unknown> }> = [];
      const docReports: RagAutoTagDocumentReport[] = [];

      for (const [docId, chunks] of [...byDoc.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const combinedText = chunks.map(c => c.text).join('\n\n');
        const baseMeta = chunks[0].meta ?? {};
        const format = typeof baseMeta.format === 'string'
          ? (baseMeta.format as DocumentFormat)
          : detectDocumentFormat({ docId });

        const tagResult = await runTaggingPipeline(
          this.configService,
          ragOptions.tagging,
          {
            docId,
            text: combinedText,
            format,
            docMetadata: baseMeta,
            chunks: chunks.map((chunk, index) => ({
              index,
              id: chunk.id,
              text: chunk.text,
              meta: chunk.meta,
            })),
          },
          {
            enableRules,
            enableLlm,
            ...(request.rules ? { overrideRules: request.rules } : {}),
            overrideLlm: {
              ...(request.model ? { model: request.model } : {}),
              ...(request.level ? { level: request.level } : {}),
              ...(request.taxonomy ? { taxonomy: request.taxonomy } : {}),
              ...(request.strictTaxonomy !== undefined ? { strictTaxonomy: request.strictTaxonomy } : {}),
              // 在线显式调用 LLM 打标时，若未配置 fallbackOnError 则向上暴露清晰错误；如果 engine='both' 沿用配置
              ...(engine === 'llm' ? { fallbackOnError: false } : {}),
            },
          },
        );

        const docAdded = new Set<string>();
        const docFinal = new Set<string>();
        const chunkReports: RagAutoTagDocumentReport['chunks'] = [];

        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const existingMeta = { ...(chunk.meta ?? {}) };
          const existingTags = extractTagsFromMeta(existingMeta, lowercase);
          const existingSources = extractTagSourcesFromMeta(existingMeta);
          const extractedTags = tagResult.chunkTags[i] ?? [];
          const extractedSources = tagResult.chunkTagSources[i] ?? {};

          const nextTags: string[] = [];
          const nextSources: Record<string, TagSource> = {};
          const seen = new Set<string>();

          const pushTag = (tag: string, source: TagSource) => {
            const key = tag.toLowerCase();
            if (seen.has(key) || nextTags.length >= maxChunk) return;
            seen.add(key);
            nextTags.push(tag);
            nextSources[tag] = source;
          };

          // 保留既有标签：merge 模式保留全部，replace 模式仅保留 manual/frontmatter/parser
          for (const tag of existingTags) {
            const src = existingSources[tag] ?? 'frontmatter';
            if (mode === 'merge' || src === 'manual' || src === 'frontmatter' || src === 'parser') {
              pushTag(tag, src);
            }
          }

          const existingLower = new Set(existingTags.map(t => t.toLowerCase()));
          const addedForChunk: string[] = [];
          for (const tag of extractedTags) {
            const src = extractedSources[tag] ?? (enableLlm && !enableRules ? 'llm' : 'rule');
            if (!seen.has(tag.toLowerCase())) {
              pushTag(tag, src);
              if (!existingLower.has(tag.toLowerCase())) {
                addedForChunk.push(tag);
                docAdded.add(tag);
              }
            }
          }

          for (const tag of nextTags) docFinal.add(tag);

          // 计算新的 docTags / chunkTags
          const existingDocTags = Array.isArray(existingMeta.docTags)
            ? normalizeTags(existingMeta.docTags, { lowercase, limit: maxDoc })
            : [];
          const keptDocTags = mode === 'merge'
            ? existingDocTags
            : existingDocTags.filter(t => {
              const s = existingSources[t] ?? 'frontmatter';
              return s === 'manual' || s === 'frontmatter' || s === 'parser';
            });
          const mergedDocTags = normalizeTags([...keptDocTags, ...tagResult.docTags], { lowercase, limit: maxDoc });
          const docLower = new Set(mergedDocTags.map(t => t.toLowerCase()));
          const ownChunkTags = nextTags.filter(t => !docLower.has(t.toLowerCase()));

          existingMeta.tags = nextTags;
          existingMeta.docTags = mergedDocTags;
          existingMeta.tagSources = nextSources;
          if (ownChunkTags.length > 0) {
            existingMeta.chunkTags = ownChunkTags;
          } else {
            delete existingMeta.chunkTags;
          }

          updates.push({ id: chunk.id, meta: existingMeta });
          chunkReports.push({
            id: chunk.id,
            tags: nextTags,
            addedTags: addedForChunk,
            matchedRules: tagResult.matchedRules.chunks[i] ?? [],
            tagSources: nextSources,
          });
        }

        docReports.push({
          docId,
          docTags: tagResult.docTags,
          addedTags: [...docAdded],
          finalTags: [...docFinal],
          matchedRules: tagResult.matchedRules.doc,
          chunks: chunkReports,
        });
      }

      const updatedChunks = dryRun
        ? 0
        : (updates.length > 0
          ? await this.writeCoordinator.withDocumentCommitBarrier(root, () => this.vectorStore.updateChunksMeta!(root, updates))
          : 0);
      if (updatedChunks > 0) {
        this.bumpKnowledgeBaseVersion(root);
      }

      return {
        dryRun,
        engine,
        updatedChunks,
        documents: docReports,
      };
    };

    return request.dryRun ? execute() : this.writeCoordinator.runScopedWrite(options?.scope, execute);
  }

  deleteDocument(dir: string | undefined, docId: string, options?: RetrieveOptions): Promise<number> {
    const root = this.sourceKey(dir);
    return this.writeCoordinator.runDocumentWrite(root, options?.scope, docId, async () => {
      if (!this.vectorStore.removeDocument) throw new Error('VectorStore does not support removing documents');
      const ragOptions = resolveRagOptions(this.configService);
      const effectiveFilters = this.resolveEffectiveFilters(options);
      if (effectiveFilters === ACL_DENY_ALL) {
        return 0;
      }
      return this.withIndexLock(root, async () => {
        if (effectiveFilters.length > 0 || (options?.scope && options?.enforceAcl !== false)) {
          if (!this.vectorStore.listChunks) {
            if (effectiveFilters.length > 0) return 0;
          } else {
            const existingChunks = await this.vectorStore.listChunks(root, { docId, kind: 'rag' });
            if (existingChunks.length === 0) {
              return 0;
            }
            if (!this.canMutateExistingChunks(existingChunks, effectiveFilters, ragOptions.acl, options)) {
              return 0;
            }
          }
        }
        return this.writeCoordinator.withDocumentCommitBarrier(root, () =>
          this.vectorStore.removeDocument!(root, docId),
        );
      });
    });
  }

  private async documentVersions(root: string): Promise<Map<string, string>> {
    const hashes = new Map<string, ReturnType<typeof createHash>>();
    if (this.vectorStore.listChunks) {
      for (const chunk of await this.vectorStore.listChunks(root, { kind: 'rag' })) {
        const hash = hashes.get(chunk.docId) ?? createHash('sha256');
        hash.update(JSON.stringify([chunk.id, chunk.text, chunk.meta]));
        hashes.set(chunk.docId, hash);
      }
    }
    return new Map([...hashes].map(([id, hash]) => [id, hash.digest('hex')]));
  }

  /**
   * 获取当前知识库索引的确定性版本指纹（供响应/语义/Embedding 缓存按知识库版本强隔离）。
   * 每次文档入库、删除、全量重建或元数据/标签变更后均会自动递增并刷新指纹。
   */
  async getKnowledgeBaseVersion(dir?: string): Promise<string> {
    const root = this.sourceKey(dir);
    const cached = this.kbVersionCache.get(root);
    if (cached) {
      return cached;
    }
    const rev = revisions.get(this.vectorStore)?.get(root) ?? 0;
    const hash = createHash('sha256');
    hash.update(`root:${root}|rev:${rev}|seq:${this.kbMutationSeq}`);
    if (this.vectorStore.listChunks) {
      const versions = await this.documentVersions(root);
      const sorted = [...versions.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      for (const [docId, digest] of sorted) {
        hash.update(`|${docId}=${digest}`);
      }
    } else if (this.vectorStore.documents) {
      const docs = await this.vectorStore.documents(root);
      const sorted = [...docs].sort((a, b) => a.docId.localeCompare(b.docId));
      for (const doc of sorted) {
        hash.update(`|${doc.docId}:${doc.chunks}`);
      }
    }
    const version = `kb:${hash.digest('hex').slice(0, 24)}`;
    this.kbVersionCache.set(root, version);
    return version;
  }

  private bumpKnowledgeBaseVersion(root: string): void {
    this.kbMutationSeq++;
    this.kbVersionCache.delete(root);
  }

  private async embedTexts(
    texts: string[],
    context?: {
      root?: string;
      scope?: string;
      access?: AgentRunAccess;
      filter?: RagFilter | readonly (RagFilter | undefined | null)[];
      modelName?: string;
      embedder?: EmbeddingProvider;
    },
  ): Promise<number[][]> {
    const embedder = context?.embedder ?? resolveEmbedder(this.configService, context?.modelName);
    if (!this.cacheService?.isEmbeddingCacheEnabled()) {
      return embedder.embed(texts);
    }
    const targetDir = context?.root && context.root !== this.source.key ? context.root : undefined;
    const kbVersion = await this.getKnowledgeBaseVersion(targetDir);
    const { vectors } = await this.cacheService.embedWithCache(texts, embedder, {
      scope: context?.scope ?? context?.access?.scope,
      access: context?.access,
      permissions: context?.filter ? { ragFilter: context.filter } : undefined,
      modelKey: context?.modelName,
      kbVersion,
    });
    return vectors;
  }

  // 单文档提交与快照校验、发布共用存储锁。扫描和向量化不占用此锁。
  private withIndexLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
    const docId = '__flico_index_commit__';
    const task = async () => {
      const result = await operation();
      if (!this.vectorStore.listChunks) {
        const counters = revisions.get(this.vectorStore) ?? new Map<string, number>();
        counters.set(root, (counters.get(root) ?? 0) + 1);
        revisions.set(this.vectorStore, counters);
      }
      this.bumpKnowledgeBaseVersion(root);
      return result;
    };
    if (typeof this.vectorStore.withDocumentLock === 'function') {
      return this.vectorStore.withDocumentLock(root, docId, task);
    }
    return serializeOnSharedVectorStore(this.vectorStore as unknown as object, `${root}\0${docId}`, task);
  }

  private async assertDocumentOverwriteAllowed(
    root: string,
    docId: string,
    dir: string | undefined,
    effectiveFilters: RagFilter[],
    acl: ResolvedRagAclOptions,
    options?: RetrieveOptions,
  ): Promise<void> {
    if (this.vectorStore.listChunks) {
      const existingChunks = await this.vectorStore.listChunks(root, { docId, kind: 'rag' });
      if (existingChunks.length > 0 && !this.canMutateExistingChunks(existingChunks, effectiveFilters, acl, options)) {
        throw new ForbiddenException(`Document "${docId}" cannot be overwritten outside caller access scope`);
      }
    }
    if (dir === undefined && this.source.readDocumentMetadata) {
      const existingSourceMeta = await this.source.readDocumentMetadata(docId);
      if (existingSourceMeta?.metadata) {
        const syntheticChunk: IndexedChunk = {
          id: docId,
          docId,
          text: '',
          meta: {
            ...existingSourceMeta.metadata,
            ...(existingSourceMeta.tags?.length ? { tags: existingSourceMeta.tags } : {}),
          },
        };
        if (!this.canMutateExistingChunks([syntheticChunk], effectiveFilters, acl, options)) {
          throw new ForbiddenException(`Document "${docId}" cannot be overwritten outside caller access scope`);
        }
      }
    }
  }

  async loadChunk(dir: string | undefined, id: string, options?: RetrieveOptions): Promise<IndexedChunk | null> {
    if (!this.vectorStore.loadChunk) throw new Error('VectorStore does not support loading chunks');
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) return null;
    const chunk = await this.vectorStore.loadChunk(this.sourceKey(dir), id);
    if (!chunk) return null;
    if (resolved.length > 0 && !matchesRagFilters(chunk, resolved)) {
      return null;
    }
    return chunk;
  }

  async listWikiPages(options?: RetrieveOptions) {
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) return [];
    const chunks = await this.vectorStore.wikiChunks?.(this.source.key) ?? [];
    const visible = resolved.length > 0 ? chunks.filter(chunk => matchesRagFilters(chunk, resolved)) : chunks;
    return wikiPages(visible);
  }

  async loadWikiPage(id: string, options?: RetrieveOptions) {
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) return null;
    const chunks = await this.vectorStore.wikiChunks?.(this.source.key) ?? [];
    const visible = resolved.length > 0 ? chunks.filter(chunk => matchesRagFilters(chunk, resolved)) : chunks;
    return wikiPage(visible, id);
  }

  preview(
    dir: string | undefined,
    query: string,
    topK?: number,
    options?: RetrieveOptions,
  ): Promise<RetrieveResult> {
    return this.retrieve(query, topK, this.sourceKey(dir), options);
  }

  async retrieve(
    query: string,
    topK?: number,
    root?: string,
    options?: RetrieveOptions,
  ): Promise<RetrieveResult> {
    const ragOptions = resolveRagOptions(this.configService);
    const { mode, topK: defaultLimit, rerank } = ragOptions;
    const limit = Math.max(1, topK ?? defaultLimit);
    if (mode !== 'rag' && !this.vectorStore.wikiChunks) throw new Error('VectorStore does not support Wiki retrieval');

    const effectiveFilters = this.resolveEffectiveFilters(options);
    if (effectiveFilters === ACL_DENY_ALL) {
      return { hits: [] };
    }
    const storeFilter = effectiveFilters.length > 0 ? effectiveFilters : undefined;

    const [embedding] = await this.embedTexts([query], {
      root: root ?? this.source.key,
      scope: options?.scope,
      access: options?.access,
      filter: effectiveFilters,
    });
    if (!isEmbedding(embedding)) return { hits: [] };

    const candidateLimit = rerank.enabled
      ? Math.max(limit, rerank.candidateTopK ?? Math.max(limit * 3, 12))
      : limit;

    let candidates: VectorQueryResult[];
    if (mode === 'rag') {
      candidates = await this.vectorStore.query(embedding, candidateLimit, root, 'rag', storeFilter);
    } else {
      const search = (kind: KnowledgeKind) =>
        this.vectorStore.query(embedding, candidateLimit, root ?? this.source.key, kind, storeFilter);
      if (mode === 'wiki') {
        candidates = await search('wiki');
      } else if (this.vectorStore.queryHybrid) {
        const { rag, wiki } = await this.vectorStore.queryHybrid(
          embedding,
          candidateLimit,
          root ?? this.source.key,
          storeFilter,
        );
        candidates = fuseRankings(rag, wiki, candidateLimit);
      } else {
        const [raw, wiki] = await Promise.all([search('rag'), search('wiki')]);
        candidates = fuseRankings(raw, wiki, candidateLimit);
      }
    }

    // 纵深防御：即使自定义 VectorStore 忽略 filter 参数，仍在返回前执行精确 ACL 复验
    if (effectiveFilters.length > 0) {
      candidates = candidates.filter(hit => matchesRagFilters(hit, effectiveFilters));
    }

    if (rerank.enabled) {
      const reranked = await applyRerank(query, candidates, limit, rerank, options?.signal);
      return { hits: reranked };
    }

    return { hits: candidates.slice(0, limit) };
  }

  private canMutateExistingChunks(
    chunks: readonly IndexedChunk[],
    effectiveFilters: RagFilter[],
    acl: ResolvedRagAclOptions,
    options?: RetrieveOptions,
  ): boolean {
    if (effectiveFilters.length > 0 && chunks.some(chunk => !matchesRagFilters(chunk, effectiveFilters))) {
      return false;
    }
    if (options?.enforceAcl !== false && typeof options?.scope === 'string' && options.scope.trim()) {
      const callerScope = options.scope.trim();
      const scopeField = acl.scopeField || 'scope';
      for (const chunk of chunks) {
        const existingScope = chunk.meta?.[scopeField];
        if (
          typeof existingScope === 'string'
          && existingScope.trim()
          && existingScope.trim() !== callerScope
          && existingScope.trim() !== acl.publicScopeValue
        ) {
          return false;
        }
      }
    }
    return true;
  }

  private resolveEffectiveFilters(options?: RetrieveOptions): RagFilter[] | typeof ACL_DENY_ALL {
    const ragOptions = resolveRagOptions(this.configService);
    const filters: RagFilter[] = [];
    if (options?.enforceAcl !== false) {
      const aclFilter = buildAclFilter(ragOptions.acl, options?.scope);
      if (aclFilter === ACL_DENY_ALL) {
        return ACL_DENY_ALL;
      }
      if (aclFilter) {
        filters.push(aclFilter);
      }
    }
    if (options?.filter) {
      filters.push(...normalizeRagFilters(options.filter));
    }
    return filters;
  }

  private sourceKey(dir?: string): string {
    return dir === undefined ? this.source.key : resolve(dir);
  }

  private async indexSource(
    source: RagSource,
    rebuild: boolean,
    onProgress?: (patch: Partial<RagRebuildJob>) => void,
    onDocumentMetadata?: (docId: string, meta: Record<string, unknown>, chunkCount?: number) => void,
    assertOwner?: () => void,
  ): Promise<RagRebuildResult> {
    if (rebuild && !this.vectorStore.syncDirectory) throw new Error('VectorStore does not support rebuilding the index');
    const root = source.key;
    const options = resolveRagOptions(this.configService);
    const wikiEnabled = options.mode !== 'rag';
    if (wikiEnabled && (!this.vectorStore.wikiChunks || !this.vectorStore.syncDirectory)) {
      throw new Error('VectorStore does not support Wiki indexing');
    }
    const result: RagRebuildResult = { ingested: 0, chunks: 0, succeeded: [], skipped: [], failed: [] };
    if (wikiEnabled) result.wiki = { pages: 0, sections: 0, generatedSections: 0 };
    const baseline = await this.documentVersions(root);
    const generation = revisions.get(this.vectorStore)?.get(root);
    const retain = new Set<string>();
    let records: VectorRecord[] = [];
    const publish = (task: () => Promise<void>) => this.withIndexLock(root, () =>
      this.writeCoordinator.withRootSwitchBarrier(root, async () => {
        const current = await this.documentVersions(root);
        const changed = new Set([...baseline.keys(), ...current.keys()].filter(
          id => baseline.get(id) !== current.get(id),
        ));
        // Wiki 可能跨文档引用，无法局部合并。无分片读取能力的扩展也只能拒绝旧快照。
        if ((wikiEnabled && changed.size) || generation !== revisions.get(this.vectorStore)?.get(root)) {
          throw new Error('RAG index changed during rebuild. Retry with a fresh snapshot.');
        }
        if (changed.size) {
          for (const id of changed) retain.add(id);
          records = records.filter(record => !changed.has(record.docId));
          result.skipped.push(...result.succeeded.filter(id => changed.has(id)));
          result.succeeded = result.succeeded.filter(id => !changed.has(id));
        }
        assertOwner?.();
        await task();
      }),
    );
    const documents = await source.documents().catch(error => {
      // 兼容直接灌库时根目录缺失的空结果。重建时目录扫描必须完整成功。
      if (!rebuild && error instanceof RagDirectoryNotFound) return null;
      throw error;
    });
    if (!documents?.length) {
      onProgress?.({ totalDocuments: 0, processedDocuments: 0, phase: 'syncing', progress: 90 });
      if (documents && this.vectorStore.syncDirectory) await publish(() => this.vectorStore.syncDirectory!(root, [], retain));
      return result;
    }

    onProgress?.({
      totalDocuments: documents.length,
      processedDocuments: 0,
      phase: 'indexing',
      progress: 10,
    });

    const chunker = resolveChunker(options);
    let embedder: EmbeddingProvider | undefined;
    let dimensions: number | undefined;
    const indexShare = wikiEnabled ? 65 : 80;

    for (let docIdx = 0; docIdx < documents.length; docIdx++) {
      const doc = documents[docIdx];
      const { docId, filePath, read, readParsed, readMetadata } = doc;
      let persistedMeta: Record<string, unknown> = {};
      let persistedTags: string[] = [];
      if (readMetadata) {
        try {
          const stored = await readMetadata();
          if (stored?.metadata) {
            persistedMeta = sanitizeCustomMetadata(stored.metadata);
          }
          if (stored?.tags?.length) {
            persistedTags = stored.tags;
          }
        } catch {
          // 忽略单文档 sidecar 读取错误，交由后续解析路径处理
        }
      }
      onDocumentMetadata?.(docId, {
        ...persistedMeta,
        ...(persistedTags.length ? { tags: persistedTags } : {}),
      });
      onProgress?.({
        currentDocId: docId,
        processedDocuments: docIdx,
        progress: 10 + Math.round((docIdx / documents.length) * indexShare),
      });

      const sourceMeta = { ...source.meta, docId, ...(filePath === undefined ? {} : { filePath }) };
      let text: string;
      let chunks: Chunk[];
      let docFormat: DocumentFormat = detectDocumentFormat({ docId, filename: filePath });
      let parserMeta: Record<string, unknown> = {};
      let frontmatterMeta: Record<string, unknown> = {};
      let docMetadata: Record<string, unknown> = {};
      try {
        if (readParsed) {
          const parsedDoc = await readParsed();
          text = parsedDoc.text;
          docFormat = parsedDoc.format;
          parserMeta = parsedDoc.metadata ?? {};
        } else {
          text = await read();
        }
        if (!docId.toLowerCase().endsWith('.json') && docFormat !== 'json') {
          const parsed = extractDocumentFrontmatter(text);
          if (parsed.hasFrontmatter) {
            frontmatterMeta = parsed.metadata;
          }
        }
        docMetadata = { ...parserMeta, ...frontmatterMeta, ...persistedMeta };
        onDocumentMetadata?.(docId, {
          ...docMetadata,
          ...(persistedTags.length ? { tags: persistedTags } : {}),
        });
        chunks = chunker.chunk(text, { ...docMetadata, ...sourceMeta });
      } catch {
        result.failed.push({ docId, stage: 'read' });
        continue;
      }
      if (!chunks.length) {
        result.skipped.push(docId);
        continue;
      }

      try {
        const frontmatterTags = normalizeTags(frontmatterMeta.tags, { lowercase: options.tagging.lowercase });
        const parserKeywords = normalizeTags(parserMeta.keywords, { lowercase: options.tagging.lowercase });
        const manualTags = normalizeTags(
          persistedTags.length > 0 ? persistedTags : persistedMeta.tags,
          { lowercase: options.tagging.lowercase },
        );
        const tagResult = await runTaggingPipeline(
          this.configService,
          options.tagging,
          {
            docId,
            text,
            format: docFormat,
            docMetadata,
            chunks: chunks.map((chunk, index) => ({ index, text: chunk.text, meta: chunk.meta })),
          },
          {
            frontmatterTags,
            parserKeywords,
            ...(manualTags.length > 0 ? { manualTags } : {}),
          },
        );

        embedder ??= resolveEmbedder(this.configService);
        const embeddings = await this.embedTexts(
          chunks.map(chunk => chunk.text),
          { root, embedder },
        );
        const expectedDimensions = dimensions ?? embeddings[0]?.length;
        if (embeddings.length !== chunks.length || Array.from(embeddings).some(
          embedding => !isEmbedding(embedding) || embedding.length !== expectedDimensions,
        )) throw new Error('Invalid document embeddings');
        const version = createHash('sha256').update(text).digest('hex');
        const documentRecords = chunks.map((chunk, index) => {
          const { start, end, kind, wiki, ...meta } = chunk.meta ?? {};
          const location = indexedLocation(text, chunk);
          const identity = JSON.stringify([root, docId, version, index, location, chunk.text]);
          const chunkTags = tagResult.chunkTags[index];
          const chunkOwnTags = tagResult.chunkOwnTags[index];
          const chunkTagSources = tagResult.chunkTagSources[index];

          return {
            id: createHash('sha256').update(identity).digest('hex'),
            docId,
            root,
            text: chunk.text,
            embedding: embeddings[index],
            meta: {
              ...docMetadata,
              ...meta,
              ...sourceMeta,
              format: docFormat,
              relativePath: docId,
              version,
              ...location,
              ...(tagResult.applied || chunkTags.length > 0 ? { tags: chunkTags } : {}),
              ...(tagResult.applied ? {
                docTags: tagResult.docTags,
                ...(chunkOwnTags.length ? { chunkTags: chunkOwnTags } : {}),
                tagSources: chunkTagSources,
              } : {}),
            },
          };
        });
        for (const record of documentRecords) records.push(record);
        onDocumentMetadata?.(
          docId,
          {
            ...docMetadata,
            ...(tagResult.docTags.length > 0 ? { tags: tagResult.docTags } : {}),
          },
          documentRecords.length,
        );
        dimensions = expectedDimensions;
        result.succeeded.push(docId);
      } catch {
        result.failed.push({ docId, stage: 'embed' });
      }
    }

    onProgress?.({
      processedDocuments: documents.length,
      currentDocId: undefined,
      progress: 10 + indexShare,
    });

    for (const { docId } of result.failed) retain.add(docId);
    let wikiRecords: VectorRecord[] = [];
    if (wikiEnabled) {
      onProgress?.({ phase: 'wiki', progress: 80 });
      const previous = await this.vectorStore.wikiChunks!(root);
      const built = await compileWiki(this.configService, root, records, previous, retain, options.wiki?.model);
      if (built.sections.length) {
        embedder ??= resolveEmbedder(this.configService);
        for (let start = 0; start < built.sections.length; start += 32) {
          const batch = built.sections.slice(start, start + 32);
          const vectors = await this.embedTexts(
            batch.map(wikiEmbeddingText),
            { root, embedder },
          );
          dimensions ??= vectors[0]?.length;
          if (vectors.length !== batch.length || Array.from(vectors).some(
            vector => !isEmbedding(vector) || vector.length !== dimensions,
          )) throw new Error('Invalid Wiki section embeddings');
          wikiRecords = wikiRecords.concat(batch.map((chunk, index) => ({ ...chunk, root, embedding: vectors[index] })));
        }
      }
      result.wiki = { pages: built.pages, sections: wikiRecords.length, generatedSections: built.generated };
    }
    onProgress?.({ phase: 'syncing', progress: 92 });
    if (typeof this.vectorStore.switchIndexVersion === 'function') {
      const version = randomUUID();
      await publish(() =>
        this.vectorStore.switchIndexVersion!(root, version, records.concat(wikiRecords), retain),
      );
    } else if (this.vectorStore.syncDirectory) {
      await publish(() =>
        this.vectorStore.syncDirectory!(root, records.concat(wikiRecords), retain),
      );
    } else if (records.length) {
      // 旧扩展仅支持按旧 ID 更新，保留其直接灌库行为。
      await publish(() =>
        this.vectorStore.upsert(records.map((record, index) => ({ ...record, id: `${record.docId}#${index}` }))),
      );
    }
    result.ingested = documents.length;
    result.chunks = records.length;
    return result;
  }
}

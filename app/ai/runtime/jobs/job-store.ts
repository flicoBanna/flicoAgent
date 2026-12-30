import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type Knex from 'knex';
import type { RoutingTaskType } from '../../../config/bootstrap-options';
import type { AgentRunAccess } from '../../contracts';
import { withFileLock } from '../../store/internal/file-lock';
import type { RedisLikeClient, RedisStoreCommonOptions } from '../../store/reference/redis-store';

export const JOB_STORE = Symbol('JOB_STORE');

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'dead_letter';

/** 持久化任务状态与执行上下文；version 用于识别任务被重新领取后的旧 Worker。 */
export interface BackgroundJobRecord {
  jobId: string;
  runId: string;
  kind: 'run' | 'resume';
  agent: string;
  input: unknown;
  threadId: string;
  checkpointId?: string;
  threadEnabled?: boolean;
  access?: AgentRunAccess;
  runOptions?: {
    taskType?: RoutingTaskType;
    maxCost?: number;
    maxTokens?: number;
    cacheBypass?: boolean;
  };
  approved?: boolean;
  approvalId?: string;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  retryDelayMs: number;
  workerId?: string;
  leaseExpiresAt?: string;
  availableAt?: string;
  lastError?: {
    code: string;
    message: string;
  };
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  deadLetteredAt?: string;
  version?: number;
}

export interface JobArchiveOptions {
  /** 已完成/已失败/已取消任务在主队列表中的保留期（毫秒），默认 24 小时 */
  retentionMs?: number;
  /** 死信任务保留期（毫秒），默认与 retentionMs 相同（未配置且两者均缺省时使用 24 小时） */
  deadLetterRetentionMs?: number;
  nowMs?: number;
  /** 归档回调，在删除主记录前同步调用 */
  onArchive?: (jobs: BackgroundJobRecord[]) => Promise<void> | void;
}

/** 本轮归档和主队列删除的统计结果。 */
export interface JobArchiveResult {
  archived: number;
  removed: number;
  archivedJobIds: string[];
}

/** 后台任务的状态、租户和分页查询条件。 */
export interface JobListQuery {
  status?: JobStatus | JobStatus[];
  scope?: string;
  limit?: number;
  offset?: number;
}

/** 一次领取结果，同时返回本轮因重试耗尽转入死信的任务。 */
export interface JobClaimResult {
  claimed: BackgroundJobRecord | null;
  deadLettered: BackgroundJobRecord[];
}

/** 共享后台队列契约；完成、失败和续租需验证执行者及可选版本。 */
export interface JobStore {
  /** 保存待执行任务；配置容量限制时，活动任务过多将拒绝本次提交。 */
  enqueue(job: BackgroundJobRecord, options?: { maxQueueSize?: number }): Promise<void>;
  /** 领取一个可执行任务并绑定 Worker、租约及递增版本。 */
  claimNext(workerId: string, leaseTtlMs: number, nowMs?: number): Promise<JobClaimResult>;
  /** 仅为所有者与预期版本仍匹配的运行中任务续租。 */
  renewLease(jobId: string, workerId: string, leaseTtlMs: number, expectedVersion?: number): Promise<boolean>;
  /** 仅允许当前执行者将任务标记完成，旧版本提交不会覆盖新状态。 */
  complete(jobId: string, workerId: string, expectedVersion?: number): Promise<void>;
  /** 记录当前执行者报告的失败，并按错误可重试性决定下一状态。 */
  fail(
    jobId: string,
    workerId: string,
    error: { code: string; message: string; retryable?: boolean },
    expectedVersion?: number,
  ): Promise<BackgroundJobRecord | null>;
  /** 将仍在排队或执行的任务改为取消态，清除执行租约。 */
  cancel(jobId: string): Promise<BackgroundJobRecord | null>;
  /** 取消属于同一运行的后台任务，包括审批恢复任务。 */
  cancelByRunId?(runId: string): Promise<void>;
  /** 按任务 ID 读取记录；不存在时返回 null。 */
  get(jobId: string): Promise<BackgroundJobRecord | null>;
  /** 按查询条件筛选任务并返回与存储隔离的记录。 */
  list(query?: JobListQuery): Promise<BackgroundJobRecord[]>;
  /** 将指定死信任务重新置为待领取状态。 */
  requeueDeadLetter(jobId: string): Promise<BackgroundJobRecord | null>;
  /** 统计仍在排队或执行的任务，供队列容量控制使用。 */
  countActive(): Promise<number>;
  /** 按运行检查待领取或执行中任务，旧驱动由调度器回退到列表查询。 */
  hasActiveJob?(runId: string): Promise<boolean>;
  /** 按终态保留期归档记录，并从主队列移除已归档数据。 */
  archiveTerminalJobs?(options?: JobArchiveOptions): Promise<JobArchiveResult>;
}

/** 队列已达活动任务上限，调用方应稍后重试。 */
export class JobQueueFullError extends Error {
  readonly status = 429;

  constructor(message = 'Background run queue is full, retry later') {
    super(message);
    this.name = 'JobQueueFullError';
  }
}

function cloneJob(job: BackgroundJobRecord): BackgroundJobRecord {
  return structuredClone(job);
}

function isActiveJobStatus(status: JobStatus): boolean {
  return status === 'queued' || status === 'running';
}

function isTerminalJobStatus(status: JobStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'dead_letter';
}

function parseTimestampMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** 在领取或状态迁移时递增任务版本，拒绝旧执行者提交后续更新。 */
function bumpVersion(job: BackgroundJobRecord): void {
  job.version = (job.version ?? 0) + 1;
}

function resolveArchiveCutoffs(options?: JobArchiveOptions): {
  nowMs: number;
  normalCutoffMs: number;
  deadLetterCutoffMs: number;
} {
  const nowMs = options?.nowMs ?? Date.now();
  const retentionMs = typeof options?.retentionMs === 'number' && options.retentionMs >= 0
    ? Math.floor(options.retentionMs)
    : 24 * 60 * 60 * 1000;
  const deadLetterRetentionMs = typeof options?.deadLetterRetentionMs === 'number' && options.deadLetterRetentionMs >= 0
    ? Math.floor(options.deadLetterRetentionMs)
    : retentionMs;
  return {
    nowMs,
    normalCutoffMs: nowMs - retentionMs,
    deadLetterCutoffMs: nowMs - deadLetterRetentionMs,
  };
}

function isJobArchivable(
  job: Pick<BackgroundJobRecord, 'status' | 'completedAt' | 'updatedAt'>,
  normalCutoffMs: number,
  deadLetterCutoffMs: number,
): boolean {
  if (!isTerminalJobStatus(job.status)) {
    return false;
  }
  const ts = parseTimestampMs(job.completedAt ?? job.updatedAt) ?? 0;
  const cutoff = job.status === 'dead_letter' ? deadLetterCutoffMs : normalCutoffMs;
  return ts <= cutoff;
}

function compareJobsByCreatedAt(a: BackgroundJobRecord, b: BackgroundJobRecord): number {
  const diff = Date.parse(a.createdAt || '') - Date.parse(b.createdAt || '');
  if (Number.isFinite(diff) && diff !== 0) return diff;
  return a.jobId.localeCompare(b.jobId);
}

function filterAndSliceJobs(jobs: Iterable<BackgroundJobRecord>, query?: JobListQuery): BackgroundJobRecord[] {
  const allowedStatuses = query?.status
    ? new Set(Array.isArray(query.status) ? query.status : [query.status])
    : undefined;
  const list = [...jobs]
    .filter((job) => {
      if (allowedStatuses && !allowedStatuses.has(job.status)) return false;
      if (query?.scope !== undefined && job.access?.scope !== query.scope) return false;
      return true;
    })
    .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || '') || b.jobId.localeCompare(a.jobId));

  const offset = Math.max(0, Math.floor(query?.offset ?? 0));
  const limit = typeof query?.limit === 'number' && query.limit > 0 ? Math.floor(query.limit) : list.length;
  return list.slice(offset, offset + limit).map(cloneJob);
}

/** 优先回收过期执行租约，再领取到期的排队任务；超过尝试上限的记录转入死信。 */
function applyClaimNext(
  jobsMap: Record<string, BackgroundJobRecord>,
  workerId: string,
  leaseTtlMs: number,
  nowMs: number,
): { claimed: BackgroundJobRecord | null; deadLettered: BackgroundJobRecord[]; changed: boolean } {
  const nowIso = new Date(nowMs).toISOString();
  const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();
  const sorted = Object.values(jobsMap).filter(job => isActiveJobStatus(job.status)).sort(compareJobsByCreatedAt);
  const deadLettered: BackgroundJobRecord[] = [];
  let claimed: BackgroundJobRecord | null = null;
  let changed = false;

  // 1. 先检查并回收过期租约任务（超出 maxAttempts 则转入死信队列）
  for (const job of sorted) {
    if (job.status !== 'running') continue;
    const leaseMs = job.leaseExpiresAt ? Date.parse(job.leaseExpiresAt) : Number.NaN;
    if (Number.isFinite(leaseMs) && leaseMs > nowMs) continue;

    if (job.attempts >= job.maxAttempts) {
      job.status = 'dead_letter';
      job.deadLetteredAt = nowIso;
      job.completedAt = nowIso;
      job.updatedAt = nowIso;
      job.lastError = {
        code: 'LEASE_EXPIRED_MAX_ATTEMPTS',
        message: `Job "${job.jobId}" exceeded maxAttempts (${job.maxAttempts}) after worker lease expiration`,
      };
      delete job.workerId;
      delete job.leaseExpiresAt;
      bumpVersion(job);
      deadLettered.push(cloneJob(job));
      changed = true;
      continue;
    }

    if (!claimed) {
      job.status = 'running';
      job.workerId = workerId;
      job.attempts += 1;
      job.leaseExpiresAt = leaseExpiresAt;
      job.updatedAt = nowIso;
      delete job.availableAt;
      delete job.completedAt;
      bumpVersion(job);
      claimed = cloneJob(job);
      changed = true;
      break;
    }
  }

  if (claimed) {
    return { claimed, deadLettered, changed };
  }

  // 2. 领取就绪的 queued 任务
  for (const job of sorted) {
    if (job.status !== 'queued') continue;
    const availableMs = job.availableAt ? Date.parse(job.availableAt) : Number.NaN;
    if (Number.isFinite(availableMs) && availableMs > nowMs) continue;

    job.status = 'running';
    job.workerId = workerId;
    job.attempts += 1;
    job.leaseExpiresAt = leaseExpiresAt;
    job.updatedAt = nowIso;
    delete job.availableAt;
    delete job.completedAt;
    bumpVersion(job);
    claimed = cloneJob(job);
    changed = true;
    break;
  }

  return { claimed, deadLettered, changed };
}

/** 校验执行权后处理失败，按重试策略退避排队或进入失败、死信终态。 */
function applyFailTransition(
  job: BackgroundJobRecord,
  workerId: string,
  error: { code: string; message: string; retryable?: boolean },
  nowMs: number,
  expectedVersion?: number,
): boolean {
  if (
    job.status !== 'running'
    || (job.workerId && job.workerId !== workerId)
    || (expectedVersion !== undefined && (job.version ?? 0) !== expectedVersion)
  ) {
    return false;
  }
  const nowIso = new Date(nowMs).toISOString();
  job.lastError = { code: error.code, message: error.message };
  job.updatedAt = nowIso;
  delete job.workerId;
  delete job.leaseExpiresAt;

  if (error.retryable && job.attempts < job.maxAttempts) {
    const backoff = Math.max(0, job.retryDelayMs) * (2 ** Math.max(0, job.attempts - 1));
    job.status = 'queued';
    job.availableAt = new Date(nowMs + backoff).toISOString();
    delete job.completedAt;
    bumpVersion(job);
    return true;
  }

  if (error.retryable) {
    job.status = 'dead_letter';
    job.deadLetteredAt = nowIso;
    job.completedAt = nowIso;
    bumpVersion(job);
    return true;
  }

  job.status = 'failed';
  job.completedAt = nowIso;
  bumpVersion(job);
  return true;
}

/** 进程内队列实现，适用于单进程运行和无需外部依赖的测试。 */
export class InMemoryJobStore implements JobStore {
  private readonly jobs: Record<string, BackgroundJobRecord> = {};

  /** 保存待执行任务；配置容量限制时，活动任务过多将拒绝本次提交。 */
  async enqueue(job: BackgroundJobRecord, options?: { maxQueueSize?: number }): Promise<void> {
    if (typeof options?.maxQueueSize === 'number' && options.maxQueueSize > 0) {
      const active = Object.values(this.jobs).filter(j => isActiveJobStatus(j.status)).length;
      if (active >= options.maxQueueSize) {
        throw new JobQueueFullError();
      }
    }
    this.jobs[job.jobId] = cloneJob(job);
  }

  /** 领取一个可执行任务并绑定 Worker、租约及递增版本。 */
  async claimNext(workerId: string, leaseTtlMs: number, nowMs = Date.now()): Promise<JobClaimResult> {
    const { claimed, deadLettered } = applyClaimNext(this.jobs, workerId, leaseTtlMs, nowMs);
    return { claimed, deadLettered };
  }

  /** 仅为所有者与预期版本仍匹配的运行中任务续租。 */
  async renewLease(jobId: string, workerId: string, leaseTtlMs: number, expectedVersion?: number): Promise<boolean> {
    const job = this.jobs[jobId];
    if (
      !job
      || job.status !== 'running'
      || job.workerId !== workerId
      || (expectedVersion !== undefined && (job.version ?? 0) !== expectedVersion)
    ) {
      return false;
    }
    const now = Date.now();
    job.leaseExpiresAt = new Date(now + leaseTtlMs).toISOString();
    job.updatedAt = new Date(now).toISOString();
    return true;
  }

  /** 仅允许当前执行者将任务标记完成，旧版本提交不会覆盖新状态。 */
  async complete(jobId: string, workerId: string, expectedVersion?: number): Promise<void> {
    const job = this.jobs[jobId];
    if (
      !job
      || job.status !== 'running'
      || (job.workerId && job.workerId !== workerId)
      || (expectedVersion !== undefined && (job.version ?? 0) !== expectedVersion)
    ) {
      return;
    }
    const nowIso = new Date().toISOString();
    job.status = 'succeeded';
    job.updatedAt = nowIso;
    job.completedAt = nowIso;
    delete job.leaseExpiresAt;
    bumpVersion(job);
  }

  /** 记录当前执行者报告的失败，并按错误可重试性决定下一状态。 */
  async fail(
    jobId: string,
    workerId: string,
    error: { code: string; message: string; retryable?: boolean },
    expectedVersion?: number,
  ): Promise<BackgroundJobRecord | null> {
    const job = this.jobs[jobId];
    if (!job) return null;
    applyFailTransition(job, workerId, error, Date.now(), expectedVersion);
    return cloneJob(job);
  }

  /** 将仍在排队或执行的任务改为取消态，清除执行租约。 */
  async cancel(jobId: string): Promise<BackgroundJobRecord | null> {
    const job = this.jobs[jobId];
    if (!job) return null;
    if (job.status === 'queued' || job.status === 'running') {
      const nowIso = new Date().toISOString();
      job.status = 'cancelled';
      job.updatedAt = nowIso;
      job.completedAt = nowIso;
      delete job.leaseExpiresAt;
      bumpVersion(job);
    }
    return cloneJob(job);
  }

  /** 取消属于同一运行的后台任务，包括审批恢复任务。 */
  async cancelByRunId(runId: string): Promise<void> {
    const nowIso = new Date().toISOString();
    for (const job of Object.values(this.jobs)) {
      if (job.runId === runId && (job.status === 'queued' || job.status === 'running')) {
        job.status = 'cancelled';
        job.updatedAt = nowIso;
        job.completedAt = nowIso;
        delete job.leaseExpiresAt;
        bumpVersion(job);
      }
    }
  }

  /** 按任务 ID 读取记录；不存在时返回 null。 */
  async get(jobId: string): Promise<BackgroundJobRecord | null> {
    const job = this.jobs[jobId];
    return job ? cloneJob(job) : null;
  }

  async hasActiveJob(runId: string): Promise<boolean> {
    return Object.values(this.jobs).some(job => job.runId === runId && isActiveJobStatus(job.status));
  }

  /** 按查询条件筛选任务并返回与存储隔离的记录。 */
  async list(query?: JobListQuery): Promise<BackgroundJobRecord[]> {
    return filterAndSliceJobs(Object.values(this.jobs), query);
  }

  /** 将指定死信任务重新置为待领取状态。 */
  async requeueDeadLetter(jobId: string): Promise<BackgroundJobRecord | null> {
    const job = this.jobs[jobId];
    if (!job || job.status !== 'dead_letter') {
      return null;
    }
    job.status = 'queued';
    job.attempts = 0;
    job.updatedAt = new Date().toISOString();
    delete job.deadLetteredAt;
    delete job.completedAt;
    delete job.workerId;
    delete job.leaseExpiresAt;
    delete job.availableAt;
    bumpVersion(job);
    return cloneJob(job);
  }

  /** 统计仍在排队或执行的任务，供队列容量控制使用。 */
  async countActive(): Promise<number> {
    return Object.values(this.jobs).filter(j => isActiveJobStatus(j.status)).length;
  }

  /** 按终态保留期归档记录，并从主队列移除已归档数据。 */
  async archiveTerminalJobs(options?: JobArchiveOptions): Promise<JobArchiveResult> {
    const { normalCutoffMs, deadLetterCutoffMs } = resolveArchiveCutoffs(options);
    const archived: BackgroundJobRecord[] = [];
    for (const job of Object.values(this.jobs)) {
      if (isJobArchivable(job, normalCutoffMs, deadLetterCutoffMs)) {
        archived.push(cloneJob(job));
      }
    }
    if (archived.length > 0) {
      await options?.onArchive?.(archived);
      for (const job of archived) {
        delete this.jobs[job.jobId];
      }
    }
    return {
      archived: archived.length,
      removed: archived.length,
      archivedJobIds: archived.map(j => j.jobId),
    };
  }
}

interface FileJobStoreEnvelope {
  version: 2;
  jobs: Record<string, BackgroundJobRecord>;
  history: Record<string, string>;
}

/** 主快照仅保存活动任务和历史分片指针，文件锁保护跨进程的读改写。 */
export class FileJobStore implements JobStore {
  private readonly lockPath: string;

  constructor(
    private readonly filePath: string,
    private readonly lockOptions: {
      lockTtlMs?: number;
      lockTimeoutMs?: number;
      lockRenewIntervalMs?: number;
      archivePath?: string;
    } = {},
  ) {
    this.lockPath = `${filePath}.lock`;
  }

  /** 保存待执行任务；配置容量限制时，活动任务过多将拒绝本次提交。 */
  async enqueue(job: BackgroundJobRecord, options?: { maxQueueSize?: number }): Promise<void> {
    await withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      if (typeof options?.maxQueueSize === 'number' && options.maxQueueSize > 0) {
        const active = Object.values(env.jobs).filter(j => isActiveJobStatus(j.status)).length;
        if (active >= options.maxQueueSize) {
          throw new JobQueueFullError();
        }
      }
      env.jobs[job.jobId] = cloneJob(job);
      await this.writeEnvelope(env, { replaced: job.jobId });
    }, this.lockOptions);
  }

  /** 领取一个可执行任务并绑定 Worker、租约及递增版本。 */
  async claimNext(workerId: string, leaseTtlMs: number, nowMs = Date.now()): Promise<JobClaimResult> {
    return withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      const { claimed, deadLettered, changed } = applyClaimNext(env.jobs, workerId, leaseTtlMs, nowMs);
      if (changed || Object.values(env.jobs).some(job => isTerminalJobStatus(job.status))) {
        await this.writeEnvelope(env);
      }
      return { claimed, deadLettered };
    }, this.lockOptions);
  }

  /** 仅为所有者与预期版本仍匹配的运行中任务续租。 */
  async renewLease(jobId: string, workerId: string, leaseTtlMs: number, expectedVersion?: number): Promise<boolean> {
    return withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      const job = env.jobs[jobId];
      if (
        !job
        || job.status !== 'running'
        || job.workerId !== workerId
        || (expectedVersion !== undefined && (job.version ?? 0) !== expectedVersion)
      ) {
        return false;
      }
      const now = Date.now();
      job.leaseExpiresAt = new Date(now + leaseTtlMs).toISOString();
      job.updatedAt = new Date(now).toISOString();
      await this.writeEnvelope(env);
      return true;
    }, this.lockOptions);
  }

  /** 仅允许当前执行者将任务标记完成，旧版本提交不会覆盖新状态。 */
  async complete(jobId: string, workerId: string, expectedVersion?: number): Promise<void> {
    await withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      const job = env.jobs[jobId];
      if (
        !job
        || job.status !== 'running'
        || (job.workerId && job.workerId !== workerId)
        || (expectedVersion !== undefined && (job.version ?? 0) !== expectedVersion)
      ) {
        return;
      }
      const nowIso = new Date().toISOString();
      job.status = 'succeeded';
      job.updatedAt = nowIso;
      job.completedAt = nowIso;
      delete job.leaseExpiresAt;
      bumpVersion(job);
      await this.writeEnvelope(env);
    }, this.lockOptions);
  }

  /** 记录当前执行者报告的失败，并按错误可重试性决定下一状态。 */
  async fail(
    jobId: string,
    workerId: string,
    error: { code: string; message: string; retryable?: boolean },
    expectedVersion?: number,
  ): Promise<BackgroundJobRecord | null> {
    return withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      const job = env.jobs[jobId] ?? (await this.readShard(env, this.shard(jobId)))[jobId];
      if (!job) return null;
      if (applyFailTransition(job, workerId, error, Date.now(), expectedVersion)) {
        await this.writeEnvelope(env);
      }
      return cloneJob(job);
    }, this.lockOptions);
  }

  /** 将仍在排队或执行的任务改为取消态，清除执行租约。 */
  async cancel(jobId: string): Promise<BackgroundJobRecord | null> {
    return withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      const job = env.jobs[jobId] ?? (await this.readShard(env, this.shard(jobId)))[jobId];
      if (!job) return null;
      if (job.status === 'queued' || job.status === 'running') {
        const nowIso = new Date().toISOString();
        job.status = 'cancelled';
        job.updatedAt = nowIso;
        job.completedAt = nowIso;
        delete job.leaseExpiresAt;
        bumpVersion(job);
        await this.writeEnvelope(env);
      }
      return cloneJob(job);
    }, this.lockOptions);
  }

  /** 取消属于同一运行的后台任务，包括审批恢复任务。 */
  async cancelByRunId(runId: string): Promise<void> {
    await withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      const nowIso = new Date().toISOString();
      let changed = false;
      for (const job of Object.values(env.jobs)) {
        if (job.runId === runId && (job.status === 'queued' || job.status === 'running')) {
          job.status = 'cancelled';
          job.updatedAt = nowIso;
          job.completedAt = nowIso;
          delete job.leaseExpiresAt;
          bumpVersion(job);
          changed = true;
        }
      }
      if (changed) {
        await this.writeEnvelope(env);
      }
    }, this.lockOptions);
  }

  /** 按任务 ID 读取记录；不存在时返回 null。 */
  async get(jobId: string): Promise<BackgroundJobRecord | null> {
    const env = await this.readEnvelope();
    const job = env.jobs[jobId];
    if (job) return cloneJob(job);
    return withFileLock(this.lockPath, async () => {
      const current = await this.readEnvelope();
      return current.jobs[jobId] ?? (await this.readShard(current, this.shard(jobId)))[jobId] ?? null;
    }, this.lockOptions);
  }

  async hasActiveJob(runId: string): Promise<boolean> {
    const { jobs } = await this.readEnvelope();
    return Object.values(jobs).some(job => job.runId === runId && isActiveJobStatus(job.status));
  }

  /** 按查询条件筛选任务并返回与存储隔离的记录。 */
  async list(query?: JobListQuery): Promise<BackgroundJobRecord[]> {
    return withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      const statuses = query?.status ? [query.status].flat() : undefined;
      if (!statuses?.every(isActiveJobStatus)) await this.loadHistory(env);
      return filterAndSliceJobs(Object.values(env.jobs), query);
    }, this.lockOptions);
  }

  /** 将指定死信任务重新置为待领取状态。 */
  async requeueDeadLetter(jobId: string): Promise<BackgroundJobRecord | null> {
    return withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      const job = env.jobs[jobId] ?? (await this.readShard(env, this.shard(jobId)))[jobId];
      if (!job || job.status !== 'dead_letter') {
        return null;
      }
      env.jobs[jobId] = job;
      job.status = 'queued';
      job.attempts = 0;
      job.updatedAt = new Date().toISOString();
      delete job.deadLetteredAt;
      delete job.completedAt;
      delete job.workerId;
      delete job.leaseExpiresAt;
      delete job.availableAt;
      bumpVersion(job);
      await this.writeEnvelope(env, { replaced: jobId });
      return cloneJob(job);
    }, this.lockOptions);
  }

  /** 统计仍在排队或执行的任务，供队列容量控制使用。 */
  async countActive(): Promise<number> {
    const env = await this.readEnvelope();
    return Object.values(env.jobs).filter(j => isActiveJobStatus(j.status)).length;
  }

  /** 按终态保留期归档记录，并从主队列移除已归档数据。 */
  async archiveTerminalJobs(options?: JobArchiveOptions): Promise<JobArchiveResult> {
    const { normalCutoffMs, deadLetterCutoffMs } = resolveArchiveCutoffs(options);
    return withFileLock(this.lockPath, async () => {
      const env = await this.readEnvelope();
      await this.loadHistory(env);
      const archived: BackgroundJobRecord[] = [];
      for (const job of Object.values(env.jobs)) {
        if (isJobArchivable(job, normalCutoffMs, deadLetterCutoffMs)) {
          archived.push(cloneJob(job));
        }
      }
      if (archived.length === 0) {
        return { archived: 0, removed: 0, archivedJobIds: [] };
      }
      await options?.onArchive?.(archived.map(cloneJob));
      if (this.lockOptions.archivePath) {
        await mkdir(dirname(this.lockOptions.archivePath), { recursive: true });
        const lines = archived.map(item => JSON.stringify(item)).join('\n') + '\n';
        await appendFile(this.lockOptions.archivePath, lines, 'utf8');
      }
      for (const item of archived) {
        delete env.jobs[item.jobId];
      }
      await this.writeEnvelope(env, { archived });
      return {
        archived: archived.length,
        removed: archived.length,
        archivedJobIds: archived.map(item => item.jobId),
      };
    }, this.lockOptions);
  }

  private shard(id: string): string {
    return sha256(id).slice(0, 2);
  }

  private historyPath(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid job history reference');
    return `${this.filePath}.history.${id}`;
  }

  private async readShard(env: FileJobStoreEnvelope, key: string): Promise<FileJobStoreEnvelope['jobs']> {
    const id = env.history[key];
    return id ? JSON.parse(await readFile(this.historyPath(id), 'utf8')) : {};
  }

  private async loadHistory(env: FileJobStoreEnvelope): Promise<void> {
    for (const key of Object.keys(env.history)) Object.assign(env.jobs, await this.readShard(env, key));
  }

  private async readEnvelope(): Promise<FileJobStoreEnvelope> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, 'utf8'));
      if (!parsed?.jobs || typeof parsed.jobs !== 'object') throw new Error('Invalid job snapshot');
      return { version: 2, jobs: parsed.jobs, history: parsed.history ?? {} };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { version: 2, jobs: {}, history: {} };
    }
  }

  // Publish immutable shards first. A single rename commits all changes, including
  // migration of terminal jobs from v1. Only then may obsolete shards be removed.
  private async writeEnvelope(
    env: FileJobStoreEnvelope,
    { replaced, archived }: { replaced?: string; archived?: BackgroundJobRecord[] } = {},
  ): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const retired: string[] = [];
    const staged: string[] = [];
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      const groups = new Map<string, BackgroundJobRecord[]>();
      for (const job of Object.values(env.jobs)) {
        if (isActiveJobStatus(job.status)) continue;
        const key = this.shard(job.jobId);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(job);
        delete env.jobs[job.jobId];
      }
      // Archive calls already hydrated the full history. Other mutations only
      // need to merge the affected shards, including a replayed dead letter.
      const dirty = new Set(archived?.map(job => this.shard(job.jobId)));
      if (replaced !== undefined && env.history[this.shard(replaced)]) dirty.add(this.shard(replaced));
      for (const key of groups.keys()) {
        if (!archived || !env.history[key]) dirty.add(key);
      }
      for (const key of dirty) {
        const records: FileJobStoreEnvelope['jobs'] = archived ? {} : await this.readShard(env, key);
        if (replaced !== undefined) delete records[replaced];
        for (const job of groups.get(key) ?? []) records[job.jobId] = job;
        if (env.history[key]) retired.push(this.historyPath(env.history[key]));
        delete env.history[key];
        if (!Object.keys(records).length) continue;
        const id = randomUUID();
        const path = this.historyPath(id);
        staged.push(path);
        await writeFile(path, JSON.stringify(records), 'utf8');
        env.history[key] = id;
      }
      await writeFile(temp, JSON.stringify(env), 'utf8');
      await rename(temp, this.filePath);
    } catch (error) {
      await Promise.all([...staged, temp].map(path => unlink(path).catch(() => undefined)));
      throw error;
    }
    await Promise.all(retired.map(path => unlink(path).catch(() => undefined)));
  }
}

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

interface RedisJobIndexEntry {
  jobId: string;
  runId: string;
  status: JobStatus;
  scope?: string;
  createdAtMs: number;
  availableAtMs?: number;
  leaseExpiresAtMs?: number;
  completedAtMs?: number;
}

/** 以 Redis 保存任务及查询索引，并通过锁协调领取和状态迁移。 */
export class RedisJobStore implements JobStore {
  private readonly keyPrefix: string;
  private readonly ttlMs?: number;
  private readonly terminalRetentionMs?: number;
  private readonly deadLetterRetentionMs?: number;
  private readonly lockTtlMs: number;
  private readonly lockTimeoutMs: number;

  constructor(
    private readonly client: RedisLikeClient,
    options: RedisStoreCommonOptions & {
      lockTtlMs?: number;
      lockTimeoutMs?: number;
      terminalRetentionMs?: number;
      deadLetterRetentionMs?: number;
    } = {},
  ) {
    const base = options.prefix ?? 'flico';
    const ns = options.namespace ?? 'default';
    this.keyPrefix = `${base}:jobs:${ns}`;
    this.ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? Math.floor(options.ttlMs) : undefined;
    this.terminalRetentionMs = typeof options.terminalRetentionMs === 'number' && options.terminalRetentionMs > 0
      ? Math.floor(options.terminalRetentionMs)
      : undefined;
    this.deadLetterRetentionMs = typeof options.deadLetterRetentionMs === 'number' && options.deadLetterRetentionMs > 0
      ? Math.floor(options.deadLetterRetentionMs)
      : this.terminalRetentionMs;
    this.lockTtlMs = Math.max(50, Math.floor(options.lockTtlMs ?? 30_000));
    this.lockTimeoutMs = Math.max(100, Math.floor(options.lockTimeoutMs ?? 15_000));
  }

  private usesZsetIndexes(): boolean {
    return typeof this.client.zadd === 'function'
      && typeof this.client.zrem === 'function'
      && typeof this.client.zrange === 'function'
      && typeof this.client.zrangebyscore === 'function';
  }

  private jobKey(jobId: string): string {
    return `${this.keyPrefix}:job:${jobId}`;
  }

  private summaryKey(jobId: string): string {
    return `${this.keyPrefix}:summary:${jobId}`;
  }

  private readyIdxKey(): string {
    return `${this.keyPrefix}:idx:ready`;
  }

  private runningIdxKey(): string {
    return `${this.keyPrefix}:idx:running`;
  }

  private activeIdxKey(): string {
    return `${this.keyPrefix}:idx:active`;
  }

  private terminalIdxKey(): string {
    return `${this.keyPrefix}:idx:terminal`;
  }

  private allIdxKey(): string {
    return `${this.keyPrefix}:idx:all`;
  }

  private runIdxKey(runId: string): string {
    return `${this.keyPrefix}:idx:run:${runId}`;
  }

  private compactIndexKey(): string {
    return `${this.keyPrefix}:index`;
  }

  private resolveRecordTtlMs(job: BackgroundJobRecord): number | undefined {
    if (job.status === 'dead_letter') {
      return this.deadLetterRetentionMs ?? this.ttlMs;
    }
    if (isTerminalJobStatus(job.status)) {
      return this.terminalRetentionMs ?? this.ttlMs;
    }
    return this.ttlMs;
  }

  private async readJob(jobId: string): Promise<BackgroundJobRecord | null> {
    const raw = await this.client.get(this.jobKey(jobId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as BackgroundJobRecord;
    } catch {
      return null;
    }
  }

  private async readJobsByIds(jobIds: string[]): Promise<BackgroundJobRecord[]> {
    if (jobIds.length === 0) return [];
    let raws: Array<string | null>;
    if (typeof this.client.mget === 'function') {
      raws = await this.client.mget(...jobIds.map(id => this.jobKey(id)));
    } else {
      raws = await Promise.all(jobIds.map(id => this.client.get(this.jobKey(id))));
    }
    const jobs: BackgroundJobRecord[] = [];
    for (const raw of raws) {
      if (!raw) continue;
      try {
        jobs.push(JSON.parse(raw) as BackgroundJobRecord);
      } catch {
        // 忽略损坏任务记录
      }
    }
    return jobs;
  }

  private async writeJobRecord(job: BackgroundJobRecord): Promise<void> {
    const payload = JSON.stringify(job);
    const ttl = this.resolveRecordTtlMs(job);
    if (ttl) {
      await this.client.set(this.jobKey(job.jobId), payload, 'PX', ttl);
    } else {
      await this.client.set(this.jobKey(job.jobId), payload);
    }
  }

  private async readCompactIndex(): Promise<Record<string, RedisJobIndexEntry>> {
    const raw = await this.client.get(this.compactIndexKey());
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, RedisJobIndexEntry>;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private async writeCompactIndex(index: Record<string, RedisJobIndexEntry>): Promise<void> {
    const payload = JSON.stringify(index);
    if (this.ttlMs) {
      await this.client.set(this.compactIndexKey(), payload, 'PX', this.ttlMs);
    } else {
      await this.client.set(this.compactIndexKey(), payload);
    }
  }

  private toIndexEntry(job: BackgroundJobRecord): RedisJobIndexEntry {
    const createdAtMs = parseTimestampMs(job.createdAt) ?? Date.now();
    const availableAtMs = parseTimestampMs(job.availableAt);
    const leaseExpiresAtMs = parseTimestampMs(job.leaseExpiresAt);
    const completedAtMs = parseTimestampMs(job.completedAt);
    return {
      jobId: job.jobId,
      runId: job.runId,
      status: job.status,
      ...(job.access?.scope !== undefined ? { scope: job.access.scope } : {}),
      createdAtMs,
      ...(availableAtMs !== undefined ? { availableAtMs } : {}),
      ...(leaseExpiresAtMs !== undefined ? { leaseExpiresAtMs } : {}),
      ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    };
  }

  private async updateIndexesForJob(job: BackgroundJobRecord): Promise<void> {
    if (this.usesZsetIndexes()) {
      const createdAtMs = parseTimestampMs(job.createdAt) ?? Date.now();
      const readyScore = parseTimestampMs(job.availableAt) ?? createdAtMs;
      const leaseScore = parseTimestampMs(job.leaseExpiresAt) ?? (Date.now() + 30_000);
      const completedScore = parseTimestampMs(job.completedAt ?? job.updatedAt) ?? Date.now();

      const summary = JSON.stringify([job.status, job.access?.scope]);
      const ttl = this.resolveRecordTtlMs(job);
      if (ttl) await this.client.set(this.summaryKey(job.jobId), summary, 'PX', ttl);
      else await this.client.set(this.summaryKey(job.jobId), summary);
      await this.client.zadd!(this.allIdxKey(), createdAtMs, job.jobId);
      if (isActiveJobStatus(job.status)) {
        await this.client.zadd!(this.runIdxKey(job.runId), createdAtMs, job.jobId);
      } else {
        await this.client.zrem!(this.runIdxKey(job.runId), job.jobId);
      }
      if (job.status === 'queued') {
        await this.client.zadd!(this.readyIdxKey(), readyScore, job.jobId);
        await this.client.zrem!(this.runningIdxKey(), job.jobId);
        await this.client.zadd!(this.activeIdxKey(), createdAtMs, job.jobId);
        await this.client.zrem!(this.terminalIdxKey(), job.jobId);
      } else if (job.status === 'running') {
        await this.client.zrem!(this.readyIdxKey(), job.jobId);
        await this.client.zadd!(this.runningIdxKey(), leaseScore, job.jobId);
        await this.client.zadd!(this.activeIdxKey(), createdAtMs, job.jobId);
        await this.client.zrem!(this.terminalIdxKey(), job.jobId);
      } else {
        await this.client.zrem!(this.readyIdxKey(), job.jobId);
        await this.client.zrem!(this.runningIdxKey(), job.jobId);
        await this.client.zrem!(this.activeIdxKey(), job.jobId);
        await this.client.zadd!(this.terminalIdxKey(), completedScore, job.jobId);
      }
      if (this.ttlMs && typeof this.client.pexpire === 'function') {
        await this.client.pexpire(this.runIdxKey(job.runId), this.ttlMs);
      }
      return;
    }

    await this.withNamedLock(`${this.keyPrefix}:index-lock`, async () => {
      const index = await this.readCompactIndex();
      index[job.jobId] = this.toIndexEntry(job);
      await this.writeCompactIndex(index);
    });
  }

  private async removeFromIndexes(jobIds: string[], runIds?: string[]): Promise<void> {
    if (jobIds.length === 0) return;
    if (this.usesZsetIndexes()) {
      await this.client.zrem!(this.readyIdxKey(), ...jobIds);
      await this.client.zrem!(this.runningIdxKey(), ...jobIds);
      await this.client.zrem!(this.activeIdxKey(), ...jobIds);
      await this.client.zrem!(this.terminalIdxKey(), ...jobIds);
      await this.client.zrem!(this.allIdxKey(), ...jobIds);
      await this.client.del(...jobIds.map(id => this.summaryKey(id)));
      if (runIds) {
        for (let i = 0; i < jobIds.length; i++) {
          if (runIds[i]) {
            await this.client.zrem!(this.runIdxKey(runIds[i]), jobIds[i]);
          }
        }
      }
      return;
    }

    await this.withNamedLock(`${this.keyPrefix}:index-lock`, async () => {
      const index = await this.readCompactIndex();
      for (const jobId of jobIds) {
        delete index[jobId];
      }
      await this.writeCompactIndex(index);
    });
  }

  /** 保存待执行任务；配置容量限制时，活动任务过多将拒绝本次提交。 */
  async enqueue(job: BackgroundJobRecord, options?: { maxQueueSize?: number }): Promise<void> {
    await this.withLock(async () => {
      if (typeof options?.maxQueueSize === 'number' && options.maxQueueSize > 0) {
        const active = await this.countActive();
        if (active >= options.maxQueueSize) {
          throw new JobQueueFullError();
        }
      }
      const next = cloneJob(job);
      next.version = next.version ?? 1;
      await this.writeJobRecord(next);
      await this.updateIndexesForJob(next);
    });
  }

  /** 领取一个可执行任务并绑定 Worker、租约及递增版本。 */
  async claimNext(workerId: string, leaseTtlMs: number, nowMs = Date.now()): Promise<JobClaimResult> {
    return this.withLock(async () => {
      const deadLettered: BackgroundJobRecord[] = [];
      let claimed: BackgroundJobRecord | null = null;
      const nowIso = new Date(nowMs).toISOString();
      const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();

      let expiredCandidateIds: string[];
      let readyCandidateIds: string[];
      if (this.usesZsetIndexes()) {
        expiredCandidateIds = await this.client.zrangebyscore!(this.runningIdxKey(), '-inf', nowMs, 'LIMIT', 0, 32);
        readyCandidateIds = await this.client.zrangebyscore!(this.readyIdxKey(), '-inf', nowMs, 'LIMIT', 0, 16);
      } else {
        const index = await this.readCompactIndex();
        const entries = Object.values(index);
        expiredCandidateIds = entries
          .filter(e => e.status === 'running' && (e.leaseExpiresAtMs ?? 0) <= nowMs)
          .sort((a, b) => a.createdAtMs - b.createdAtMs || a.jobId.localeCompare(b.jobId))
          .slice(0, 32)
          .map(e => e.jobId);
        readyCandidateIds = entries
          .filter(e => e.status === 'queued' && (e.availableAtMs ?? 0) <= nowMs)
          .sort((a, b) => a.createdAtMs - b.createdAtMs || a.jobId.localeCompare(b.jobId))
          .slice(0, 16)
          .map(e => e.jobId);
      }

      // 1. 仅按索引读取到期 running 任务进行租约回收或死信转移
      for (const candidateId of expiredCandidateIds) {
        const job = await this.readJob(candidateId);
        if (!job) {
          await this.removeFromIndexes([candidateId]);
          continue;
        }
        if (job.status !== 'running') {
          await this.updateIndexesForJob(job);
          continue;
        }
        const leaseMs = parseTimestampMs(job.leaseExpiresAt);
        if (leaseMs !== undefined && leaseMs > nowMs) {
          await this.updateIndexesForJob(job);
          continue;
        }
        if (job.attempts >= job.maxAttempts) {
          job.status = 'dead_letter';
          job.deadLetteredAt = nowIso;
          job.completedAt = nowIso;
          job.updatedAt = nowIso;
          job.lastError = {
            code: 'LEASE_EXPIRED_MAX_ATTEMPTS',
            message: `Job "${job.jobId}" exceeded maxAttempts (${job.maxAttempts}) after worker lease expiration`,
          };
          delete job.workerId;
          delete job.leaseExpiresAt;
          bumpVersion(job);
          await this.writeJobRecord(job);
          await this.updateIndexesForJob(job);
          deadLettered.push(cloneJob(job));
          continue;
        }
        if (!claimed) {
          job.status = 'running';
          job.workerId = workerId;
          job.attempts += 1;
          job.leaseExpiresAt = leaseExpiresAt;
          job.updatedAt = nowIso;
          delete job.availableAt;
          delete job.completedAt;
          bumpVersion(job);
          await this.writeJobRecord(job);
          await this.updateIndexesForJob(job);
          claimed = cloneJob(job);
          break;
        }
      }

      // 2. 若未接管过期任务，按就绪时间索引读取待执行 queued 任务（最多读取命中的 1 条有效任务）
      if (!claimed) {
        for (const candidateId of readyCandidateIds) {
          const job = await this.readJob(candidateId);
          if (!job) {
            await this.removeFromIndexes([candidateId]);
            continue;
          }
          if (job.status !== 'queued') {
            await this.updateIndexesForJob(job);
            continue;
          }
          const availableMs = parseTimestampMs(job.availableAt);
          if (availableMs !== undefined && availableMs > nowMs) {
            await this.updateIndexesForJob(job);
            continue;
          }
          job.status = 'running';
          job.workerId = workerId;
          job.attempts += 1;
          job.leaseExpiresAt = leaseExpiresAt;
          job.updatedAt = nowIso;
          delete job.availableAt;
          delete job.completedAt;
          bumpVersion(job);
          await this.writeJobRecord(job);
          await this.updateIndexesForJob(job);
          claimed = cloneJob(job);
          break;
        }
      }

      return { claimed, deadLettered };
    });
  }

  /** 仅为所有者与预期版本仍匹配的运行中任务续租。 */
  async renewLease(jobId: string, workerId: string, leaseTtlMs: number, expectedVersion?: number): Promise<boolean> {
    return this.withNamedLock(this.jobLockKey(jobId), async () => {
      const job = await this.readJob(jobId);
      if (
        !job
        || job.status !== 'running'
        || job.workerId !== workerId
        || (expectedVersion !== undefined && (job.version ?? 0) !== expectedVersion)
      ) {
        return false;
      }
      const now = Date.now();
      job.leaseExpiresAt = new Date(now + leaseTtlMs).toISOString();
      job.updatedAt = new Date(now).toISOString();
      await this.writeJobRecord(job);
      if (this.usesZsetIndexes()) {
        await this.client.zadd!(this.runningIdxKey(), now + leaseTtlMs, job.jobId);
        if (this.ttlMs) await this.client.pexpire?.(this.runIdxKey(job.runId), this.ttlMs);
      } else {
        await this.updateIndexesForJob(job);
      }
      return true;
    });
  }

  /** 仅允许当前执行者将任务标记完成，旧版本提交不会覆盖新状态。 */
  async complete(jobId: string, workerId: string, expectedVersion?: number): Promise<void> {
    await this.withNamedLock(this.jobLockKey(jobId), async () => {
      const job = await this.readJob(jobId);
      if (
        !job
        || job.status !== 'running'
        || (job.workerId && job.workerId !== workerId)
        || (expectedVersion !== undefined && (job.version ?? 0) !== expectedVersion)
      ) {
        return;
      }
      const nowIso = new Date().toISOString();
      job.status = 'succeeded';
      job.updatedAt = nowIso;
      job.completedAt = nowIso;
      delete job.leaseExpiresAt;
      bumpVersion(job);
      await this.writeJobRecord(job);
      await this.updateIndexesForJob(job);
    });
  }

  /** 记录当前执行者报告的失败，并按错误可重试性决定下一状态。 */
  async fail(
    jobId: string,
    workerId: string,
    error: { code: string; message: string; retryable?: boolean },
    expectedVersion?: number,
  ): Promise<BackgroundJobRecord | null> {
    return this.withNamedLock(this.jobLockKey(jobId), async () => {
      const job = await this.readJob(jobId);
      if (!job) return null;
      if (applyFailTransition(job, workerId, error, Date.now(), expectedVersion)) {
        await this.writeJobRecord(job);
        await this.updateIndexesForJob(job);
      }
      return cloneJob(job);
    });
  }

  /** 将仍在排队或执行的任务改为取消态，清除执行租约。 */
  async cancel(jobId: string): Promise<BackgroundJobRecord | null> {
    return this.withNamedLock(this.jobLockKey(jobId), async () => {
      const job = await this.readJob(jobId);
      if (!job) return null;
      if (job.status === 'queued' || job.status === 'running') {
        const nowIso = new Date().toISOString();
        job.status = 'cancelled';
        job.updatedAt = nowIso;
        job.completedAt = nowIso;
        delete job.leaseExpiresAt;
        bumpVersion(job);
        await this.writeJobRecord(job);
        await this.updateIndexesForJob(job);
      }
      return cloneJob(job);
    });
  }

  /** 取消属于同一运行的后台任务，包括审批恢复任务。 */
  async cancelByRunId(runId: string): Promise<void> {
    let candidateIds: string[];
    if (this.usesZsetIndexes()) {
      candidateIds = await this.client.zrange!(this.runIdxKey(runId), 0, -1);
    } else {
      const index = await this.readCompactIndex();
      candidateIds = Object.values(index)
        .filter(e => e.runId === runId && isActiveJobStatus(e.status))
        .map(e => e.jobId);
    }
    for (const jobId of candidateIds) {
      await this.cancel(jobId);
    }
  }

  /** 按任务 ID 读取记录；不存在时返回 null。 */
  async get(jobId: string): Promise<BackgroundJobRecord | null> {
    const job = await this.readJob(jobId);
    return job ? cloneJob(job) : null;
  }

  async hasActiveJob(runId: string): Promise<boolean> {
    const ids = this.usesZsetIndexes()
      ? await this.client.zrange!(this.runIdxKey(runId), 0, -1)
      : Object.values(await this.readCompactIndex())
        .filter(entry => entry.runId === runId && isActiveJobStatus(entry.status))
        .map(entry => entry.jobId);
    return (await this.readJobsByIds(ids)).some(job => job.runId === runId && isActiveJobStatus(job.status));
  }

  /** 按查询条件筛选任务并返回与存储隔离的记录。 */
  async list(query?: JobListQuery): Promise<BackgroundJobRecord[]> {
    let jobIds: string[];
    if (this.usesZsetIndexes()) {
      const statuses = query?.status ? [query.status].flat() : undefined;
      const key = statuses?.every(isActiveJobStatus) ? this.activeIdxKey() : this.allIdxKey();
      const offset = Math.max(0, Math.floor(query?.offset || 0));
      const limit = query?.limit && query.limit > 0 ? Math.floor(query.limit) : Infinity;
      const batch = Math.min(128, Math.max(1, offset + limit));
      const matches: BackgroundJobRecord[] = [];
      for (let start = 0; matches.length < offset + limit; start += batch) {
        const ids = await this.client.zrevrange!(key, start, start + batch - 1);
        let candidates = ids;
        if (ids.length && this.client.mget && (statuses || query?.scope !== undefined)) {
          const summaries = await this.client.mget(...ids.map(id => this.summaryKey(id)));
          candidates = ids.filter((_, i) => {
            const raw = summaries[i];
            if (!raw) return true; // Older queues only have the full record.
            const [status, scope] = JSON.parse(raw);
            return (!statuses || statuses.includes(status)) && (query?.scope === undefined || scope === query.scope);
          });
        }
        for (const job of await this.readJobsByIds(candidates)) {
          if (statuses && !statuses.includes(job.status)) continue;
          if (query?.scope !== undefined && query.scope !== job.access?.scope) continue;
          matches.push(job);
        }
        if (ids.length < batch) break;
      }
      return matches.slice(offset, offset + limit);
    } else {
      const index = await this.readCompactIndex();
      const allowedStatuses = query?.status
        ? new Set(Array.isArray(query.status) ? query.status : [query.status])
        : undefined;
      jobIds = Object.values(index)
        .filter((entry) => {
          if (allowedStatuses && !allowedStatuses.has(entry.status)) return false;
          if (query?.scope !== undefined && entry.scope !== query.scope) return false;
          return true;
        })
        .sort((a, b) => b.createdAtMs - a.createdAtMs || b.jobId.localeCompare(a.jobId))
        .map(entry => entry.jobId);
    }
    const offset = Math.max(0, Math.floor(query?.offset || 0));
    const limit = query?.limit && query.limit > 0 ? Math.floor(query.limit) : Infinity;
    const jobs: BackgroundJobRecord[] = [];
    const batch = Math.min(128, Math.max(1, offset + limit));
    for (let start = 0; start < jobIds.length && jobs.length < offset + limit; start += batch) {
      jobs.push(...await this.readJobsByIds(jobIds.slice(start, start + batch)));
    }
    return filterAndSliceJobs(jobs, query);
  }

  /** 将指定死信任务重新置为待领取状态。 */
  async requeueDeadLetter(jobId: string): Promise<BackgroundJobRecord | null> {
    return this.withNamedLock(this.jobLockKey(jobId), async () => {
      const job = await this.readJob(jobId);
      if (!job || job.status !== 'dead_letter') {
        return null;
      }
      job.status = 'queued';
      job.attempts = 0;
      job.updatedAt = new Date().toISOString();
      delete job.deadLetteredAt;
      delete job.completedAt;
      delete job.workerId;
      delete job.leaseExpiresAt;
      delete job.availableAt;
      bumpVersion(job);
      await this.writeJobRecord(job);
      await this.updateIndexesForJob(job);
      return cloneJob(job);
    });
  }

  /** 统计仍在排队或执行的任务，供队列容量控制使用。 */
  async countActive(): Promise<number> {
    if (this.usesZsetIndexes() && typeof this.client.zcard === 'function') {
      return this.client.zcard(this.activeIdxKey());
    }
    if (this.usesZsetIndexes()) {
      const ids = await this.client.zrange!(this.activeIdxKey(), 0, -1);
      return ids.length;
    }
    const index = await this.readCompactIndex();
    return Object.values(index).filter(e => isActiveJobStatus(e.status)).length;
  }

  /** 按终态保留期归档记录，并从主队列移除已归档数据。 */
  async archiveTerminalJobs(options?: JobArchiveOptions): Promise<JobArchiveResult> {
    const { normalCutoffMs, deadLetterCutoffMs } = resolveArchiveCutoffs(options);
    const maxCutoff = Math.max(normalCutoffMs, deadLetterCutoffMs);
    return this.withLock(async () => {
      let candidateIds: string[];
      if (this.usesZsetIndexes()) {
        candidateIds = await this.client.zrangebyscore!(this.terminalIdxKey(), '-inf', maxCutoff);
      } else {
        const index = await this.readCompactIndex();
        candidateIds = Object.values(index)
          .filter(e => isTerminalJobStatus(e.status) && (e.completedAtMs ?? e.createdAtMs) <= maxCutoff)
          .map(e => e.jobId);
      }
      if (candidateIds.length === 0) {
        return { archived: 0, removed: 0, archivedJobIds: [] };
      }
      const candidates = await this.readJobsByIds(candidateIds);
      const toArchive = candidates.filter(job => isJobArchivable(job, normalCutoffMs, deadLetterCutoffMs));
      const existingIds = new Set(candidates.map(j => j.jobId));
      const danglingIds = candidateIds.filter(id => !existingIds.has(id));
      if (danglingIds.length > 0) {
        await this.removeFromIndexes(danglingIds);
      }
      if (toArchive.length === 0) {
        return { archived: 0, removed: 0, archivedJobIds: [] };
      }
      await options?.onArchive?.(toArchive.map(cloneJob));
      const archivedIds = toArchive.map(j => j.jobId);
      await this.client.del(...archivedIds.map(id => this.jobKey(id)));
      await this.removeFromIndexes(archivedIds, toArchive.map(j => j.runId));
      return {
        archived: toArchive.length,
        removed: toArchive.length,
        archivedJobIds: archivedIds,
      };
    });
  }

  private jobLockKey(jobId: string): string {
    return `${this.keyPrefix}:job-lock:${jobId}`;
  }

  private withLock<T>(task: () => Promise<T>): Promise<T> {
    return this.withNamedLock(`${this.keyPrefix}:lock`, task);
  }

  private async withNamedLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const token = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;
    let acquired = false;
    while (Date.now() <= deadline) {
      const ok = await this.client.set(lockKey, token, 'PX', this.lockTtlMs, 'NX');
      if (ok === 'OK') {
        acquired = true;
        break;
      }
      await sleep(10);
    }
    if (!acquired) {
      throw new Error('Timed out waiting for Redis job queue lock');
    }
    try {
      return await task();
    } finally {
      if (typeof this.client.eval === 'function') {
        await this.client.eval(RELEASE_LOCK_LUA, 1, lockKey, token).catch(() => undefined);
      } else {
        const current = await this.client.get(lockKey).catch(() => null);
        if (current === token) {
          await this.client.del(lockKey).catch(() => undefined);
        }
      }
    }
  }
}

const JOBS_TABLE = 'flico_ai_jobs';
const JOBS_ARCHIVE_TABLE = 'flico_ai_jobs_archive';

interface JobRow {
  namespace_key: string;
  job_id: string;
  run_id: string;
  status: string;
  worker_id: string | null;
  available_at_ms: number | null;
  lease_expires_at_ms: number | null;
  completed_at_ms: number | null;
  version: number;
  created_at: string;
  updated_at: string;
  payload: string;
}

function lockRowQuery<TBuilder extends { forUpdate?: () => unknown; skipLocked?: () => unknown }>(builder: TBuilder): TBuilder {
  if (typeof builder.forUpdate === 'function') {
    builder.forUpdate();
  }
  if (typeof builder.skipLocked === 'function') {
    builder.skipLocked();
  }
  return builder;
}

/** 以 MySQL 事务和行锁协调共享队列中的任务领取与状态更新。 */
export class MysqlJobStore implements JobStore {
  private readonly namespaceKey: string;
  private readonly tableSetup = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, number>();

  constructor(
    private readonly database: Knex,
    namespace = 'default',
  ) {
    this.namespaceKey = sha256(namespace);
  }

  /** 保存待执行任务；配置容量限制时，活动任务过多将拒绝本次提交。 */
  async enqueue(job: BackgroundJobRecord, options?: { maxQueueSize?: number }): Promise<void> {
    await this.ensureTable();
    const next = cloneJob(job);
    next.version = next.version ?? 1;
    await this.database.transaction(async (trx) => {
      if (typeof options?.maxQueueSize === 'number' && options.maxQueueSize > 0) {
        const active = await this.countActiveWith(trx);
        if (active >= options.maxQueueSize) {
          throw new JobQueueFullError();
        }
      }
      await this.upsertWith(trx, next);
    });
  }

  /** 领取一个可执行任务并绑定 Worker、租约及递增版本。 */
  async claimNext(workerId: string, leaseTtlMs: number, nowMs = Date.now()): Promise<JobClaimResult> {
    await this.ensureTable();
    const nowIso = new Date(nowMs).toISOString();
    const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();

    return this.database.transaction(async (trx) => {
      const deadLettered: BackgroundJobRecord[] = [];
      let claimed: BackgroundJobRecord | null = null;

      // 1. 短事务仅锁定已到期的 running 行（优先 SKIP LOCKED），绝不锁定仍在健康租约期内的活跃行
      const expiredQuery = lockRowQuery(
        trx<JobRow>(JOBS_TABLE)
          .where('namespace_key', this.namespaceKey)
          .where('status', 'running')
          .where('lease_expires_at_ms', '<=', nowMs)
          .orderBy('lease_expires_at_ms', 'asc')
          .limit(16),
      );
      const expiredRows = await expiredQuery.select('payload');

      for (const row of expiredRows) {
        const job = JSON.parse(row.payload) as BackgroundJobRecord;
        if (job.status !== 'running') continue;
        const leaseMs = parseTimestampMs(job.leaseExpiresAt);
        if (leaseMs !== undefined && leaseMs > nowMs) continue;

        if (job.attempts >= job.maxAttempts) {
          job.status = 'dead_letter';
          job.deadLetteredAt = nowIso;
          job.completedAt = nowIso;
          job.updatedAt = nowIso;
          job.lastError = {
            code: 'LEASE_EXPIRED_MAX_ATTEMPTS',
            message: `Job "${job.jobId}" exceeded maxAttempts (${job.maxAttempts}) after worker lease expiration`,
          };
          delete job.workerId;
          delete job.leaseExpiresAt;
          bumpVersion(job);
          await this.upsertWith(trx, job);
          deadLettered.push(cloneJob(job));
          continue;
        }

        if (!claimed) {
          job.status = 'running';
          job.workerId = workerId;
          job.attempts += 1;
          job.leaseExpiresAt = leaseExpiresAt;
          job.updatedAt = nowIso;
          delete job.availableAt;
          delete job.completedAt;
          bumpVersion(job);
          await this.upsertWith(trx, job);
          claimed = cloneJob(job);
          break;
        }
      }

      // 2. 无过期任务接管时，按索引单条锁定一条就绪的 queued 任务（LIMIT 1 + FOR UPDATE SKIP LOCKED）
      if (!claimed) {
        const readyQuery = lockRowQuery(
          trx<JobRow>(JOBS_TABLE)
            .where('namespace_key', this.namespaceKey)
            .where('status', 'queued')
            .where(function () {
              this.whereNull('available_at_ms').orWhere('available_at_ms', '<=', nowMs);
            })
            .orderBy('created_at', 'asc')
            .limit(1),
        );
        const readyRows = await readyQuery.select('payload');
        const row = readyRows[0];
        if (row) {
          const job = JSON.parse(row.payload) as BackgroundJobRecord;
          const availableMs = parseTimestampMs(job.availableAt);
          if (job.status === 'queued' && (availableMs === undefined || availableMs <= nowMs)) {
            job.status = 'running';
            job.workerId = workerId;
            job.attempts += 1;
            job.leaseExpiresAt = leaseExpiresAt;
            job.updatedAt = nowIso;
            delete job.availableAt;
            delete job.completedAt;
            bumpVersion(job);
            await this.upsertWith(trx, job);
            claimed = cloneJob(job);
          }
        }
      }

      return { claimed, deadLettered };
    });
  }

  /** 仅为所有者与预期版本仍匹配的运行中任务续租。 */
  async renewLease(jobId: string, workerId: string, leaseTtlMs: number, expectedVersion?: number): Promise<boolean> {
    await this.ensureTable();
    return this.database.transaction(async (trx) => {
      const row = await trx<JobRow>(JOBS_TABLE)
        .where({ namespace_key: this.namespaceKey, job_id: jobId })
        .forUpdate()
        .first('payload');
      if (!row) return false;
      const job = JSON.parse(row.payload) as BackgroundJobRecord;
      if (
        job.status !== 'running'
        || job.workerId !== workerId
        || (expectedVersion !== undefined && (job.version ?? 0) !== expectedVersion)
      ) {
        return false;
      }
      const now = Date.now();
      job.leaseExpiresAt = new Date(now + leaseTtlMs).toISOString();
      job.updatedAt = new Date(now).toISOString();
      await this.upsertWith(trx, job);
      return true;
    });
  }

  /** 仅允许当前执行者将任务标记完成，旧版本提交不会覆盖新状态。 */
  async complete(jobId: string, workerId: string, expectedVersion?: number): Promise<void> {
    await this.ensureTable();
    await this.database.transaction(async (trx) => {
      const row = await trx<JobRow>(JOBS_TABLE)
        .where({ namespace_key: this.namespaceKey, job_id: jobId })
        .forUpdate()
        .first('payload');
      if (!row) return;
      const job = JSON.parse(row.payload) as BackgroundJobRecord;
      if (
        job.status !== 'running'
        || (job.workerId && job.workerId !== workerId)
        || (expectedVersion !== undefined && (job.version ?? 0) !== expectedVersion)
      ) {
        return;
      }
      const nowIso = new Date().toISOString();
      job.status = 'succeeded';
      job.updatedAt = nowIso;
      job.completedAt = nowIso;
      delete job.leaseExpiresAt;
      bumpVersion(job);
      await this.upsertWith(trx, job);
    });
  }

  /** 记录当前执行者报告的失败，并按错误可重试性决定下一状态。 */
  async fail(
    jobId: string,
    workerId: string,
    error: { code: string; message: string; retryable?: boolean },
    expectedVersion?: number,
  ): Promise<BackgroundJobRecord | null> {
    await this.ensureTable();
    return this.database.transaction(async (trx) => {
      const row = await trx<JobRow>(JOBS_TABLE)
        .where({ namespace_key: this.namespaceKey, job_id: jobId })
        .forUpdate()
        .first('payload');
      if (!row) return null;
      const job = JSON.parse(row.payload) as BackgroundJobRecord;
      if (applyFailTransition(job, workerId, error, Date.now(), expectedVersion)) {
        await this.upsertWith(trx, job);
      }
      return cloneJob(job);
    });
  }

  /** 将仍在排队或执行的任务改为取消态，清除执行租约。 */
  async cancel(jobId: string): Promise<BackgroundJobRecord | null> {
    await this.ensureTable();
    return this.database.transaction(async (trx) => {
      const row = await trx<JobRow>(JOBS_TABLE)
        .where({ namespace_key: this.namespaceKey, job_id: jobId })
        .forUpdate()
        .first('payload');
      if (!row) return null;
      const job = JSON.parse(row.payload) as BackgroundJobRecord;
      if (job.status === 'queued' || job.status === 'running') {
        const nowIso = new Date().toISOString();
        job.status = 'cancelled';
        job.updatedAt = nowIso;
        job.completedAt = nowIso;
        delete job.leaseExpiresAt;
        bumpVersion(job);
        await this.upsertWith(trx, job);
      }
      return cloneJob(job);
    });
  }

  /** 取消属于同一运行的后台任务，包括审批恢复任务。 */
  async cancelByRunId(runId: string): Promise<void> {
    await this.ensureTable();
    await this.database.transaction(async (trx) => {
      const rows = await trx<JobRow>(JOBS_TABLE)
        .where({ namespace_key: this.namespaceKey, run_id: runId })
        .whereIn('status', ['queued', 'running'])
        .forUpdate()
        .select('payload');
      const nowIso = new Date().toISOString();
      for (const row of rows) {
        const job = JSON.parse(row.payload) as BackgroundJobRecord;
        if (job.status === 'queued' || job.status === 'running') {
          job.status = 'cancelled';
          job.updatedAt = nowIso;
          job.completedAt = nowIso;
          delete job.leaseExpiresAt;
          bumpVersion(job);
          await this.upsertWith(trx, job);
        }
      }
    });
  }

  /** 按任务 ID 读取记录；不存在时返回 null。 */
  async get(jobId: string): Promise<BackgroundJobRecord | null> {
    await this.ensureTable();
    const row = await this.database<JobRow>(JOBS_TABLE)
      .where({ namespace_key: this.namespaceKey, job_id: jobId })
      .first('payload');
    return row ? (JSON.parse(row.payload) as BackgroundJobRecord) : null;
  }

  async hasActiveJob(runId: string): Promise<boolean> {
    await this.ensureTable();
    const row = await this.database<JobRow>(JOBS_TABLE)
      .where({ namespace_key: this.namespaceKey, run_id: runId })
      .whereIn('status', ['queued', 'running']).first('job_id');
    return Boolean(row);
  }

  /** 按查询条件筛选任务并返回与存储隔离的记录。 */
  async list(query?: JobListQuery): Promise<BackgroundJobRecord[]> {
    await this.ensureTable();
    const builder = this.database<JobRow>(JOBS_TABLE).where('namespace_key', this.namespaceKey);
    if (query?.status) {
      const statuses = Array.isArray(query.status) ? query.status : [query.status];
      builder.whereIn('status', statuses);
    }
    if (query?.scope !== undefined) {
      builder.whereRaw("BINARY JSON_UNQUOTE(JSON_EXTRACT(payload, '$.access.scope')) = BINARY ?", [query.scope]);
    }
    builder.orderBy('created_at', 'desc').orderBy('job_id', 'desc');
    if (query?.limit && query.limit > 0) builder.limit(Math.floor(query.limit));
    if (query?.offset && query.offset > 0) builder.offset(Math.floor(query.offset));
    const rows = await builder.select('payload');
    return rows.map(r => JSON.parse(r.payload) as BackgroundJobRecord);
  }

  /** 将指定死信任务重新置为待领取状态。 */
  async requeueDeadLetter(jobId: string): Promise<BackgroundJobRecord | null> {
    await this.ensureTable();
    return this.database.transaction(async (trx) => {
      const row = await trx<JobRow>(JOBS_TABLE)
        .where({ namespace_key: this.namespaceKey, job_id: jobId })
        .forUpdate()
        .first('payload');
      if (!row) return null;
      const job = JSON.parse(row.payload) as BackgroundJobRecord;
      if (job.status !== 'dead_letter') return null;
      job.status = 'queued';
      job.attempts = 0;
      job.updatedAt = new Date().toISOString();
      delete job.deadLetteredAt;
      delete job.completedAt;
      delete job.workerId;
      delete job.leaseExpiresAt;
      delete job.availableAt;
      bumpVersion(job);
      await this.upsertWith(trx, job);
      return cloneJob(job);
    });
  }

  /** 统计仍在排队或执行的任务，供队列容量控制使用。 */
  async countActive(): Promise<number> {
    await this.ensureTable();
    return this.countActiveWith(this.database);
  }

  /** 按终态保留期归档记录，并从主队列移除已归档数据。 */
  async archiveTerminalJobs(options?: JobArchiveOptions): Promise<JobArchiveResult> {
    await this.ensureTable();
    await this.ensureArchiveTable();
    const { normalCutoffMs, deadLetterCutoffMs } = resolveArchiveCutoffs(options);
    const archivedIds: string[] = [];

    await this.database.transaction(async (trx) => {
      const normalRows = await trx<JobRow>(JOBS_TABLE)
        .where('namespace_key', this.namespaceKey)
        .whereIn('status', ['succeeded', 'failed', 'cancelled'])
        .where('completed_at_ms', '<=', normalCutoffMs)
        .orderBy('completed_at_ms', 'asc')
        .limit(200)
        .forUpdate()
        .select('payload');

      const deadRows = await trx<JobRow>(JOBS_TABLE)
        .where('namespace_key', this.namespaceKey)
        .where('status', 'dead_letter')
        .where('completed_at_ms', '<=', deadLetterCutoffMs)
        .orderBy('completed_at_ms', 'asc')
        .limit(200)
        .forUpdate()
        .select('payload');

      const records: BackgroundJobRecord[] = [...normalRows, ...deadRows]
        .map(row => JSON.parse(row.payload) as BackgroundJobRecord)
        .filter(job => isJobArchivable(job, normalCutoffMs, deadLetterCutoffMs));

      if (records.length === 0) {
        return;
      }

      const archivedAt = new Date().toISOString();
      for (const job of records) {
        await trx.raw(
          `INSERT INTO ${JOBS_ARCHIVE_TABLE}
            (namespace_key, job_id, run_id, status, created_at, completed_at, archived_at, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
            status = VALUES(status),
            archived_at = VALUES(archived_at),
            payload = VALUES(payload)`,
          [
            this.namespaceKey,
            job.jobId,
            job.runId,
            job.status,
            job.createdAt,
            job.completedAt ?? job.updatedAt,
            archivedAt,
            JSON.stringify(job),
          ],
        );
      }

      await options?.onArchive?.(records.map(cloneJob));
      const ids = records.map(r => r.jobId);
      await trx<JobRow>(JOBS_TABLE)
        .where('namespace_key', this.namespaceKey)
        .whereIn('job_id', ids)
        .del();
      archivedIds.push(...ids);
    });

    return {
      archived: archivedIds.length,
      removed: archivedIds.length,
      archivedJobIds: archivedIds,
    };
  }

  private async countActiveWith(db: Knex | Knex.Transaction): Promise<number> {
    const res = await db<JobRow>(JOBS_TABLE)
      .where('namespace_key', this.namespaceKey)
      .whereIn('status', ['queued', 'running'])
      .count('* as cnt');
    const first = (Array.isArray(res) ? res[0] : res) as unknown as Record<string, unknown> | undefined;
    const val = first?.cnt ?? first?.['count(*)'];
    if (val !== undefined) {
      return Number(val) || 0;
    }
    return Array.isArray(res) ? res.length : 0;
  }

  private async upsertWith(db: Knex | Knex.Transaction, job: BackgroundJobRecord): Promise<void> {
    const availableAtMs = parseTimestampMs(job.availableAt) ?? null;
    const leaseExpiresAtMs = parseTimestampMs(job.leaseExpiresAt) ?? null;
    const completedAtMs = isTerminalJobStatus(job.status)
      ? (parseTimestampMs(job.completedAt ?? job.updatedAt) ?? Date.now())
      : null;
    const version = job.version ?? 1;

    await (db.raw as (sql: string, bindings: unknown[]) => Promise<unknown>)(
      `INSERT INTO ${JOBS_TABLE}
        (namespace_key, job_id, run_id, status, worker_id, available_at_ms, lease_expires_at_ms, completed_at_ms, version, created_at, updated_at, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        run_id = VALUES(run_id),
        status = VALUES(status),
        worker_id = VALUES(worker_id),
        available_at_ms = VALUES(available_at_ms),
        lease_expires_at_ms = VALUES(lease_expires_at_ms),
        completed_at_ms = VALUES(completed_at_ms),
        version = VALUES(version),
        updated_at = VALUES(updated_at),
        payload = VALUES(payload)`,
      [
        this.namespaceKey,
        job.jobId,
        job.runId,
        job.status,
        job.workerId ?? null,
        availableAtMs,
        leaseExpiresAtMs,
        completedAtMs,
        version,
        job.createdAt,
        job.updatedAt,
        JSON.stringify(job),
      ],
    );
  }

  // 同表并发初始化共享一次 DDL。失败后由下一次访问退避重试，归档表独立恢复。
  private initializeTable(table: string, sql: string): Promise<void> {
    const existing = this.tableSetup.get(table);
    if (existing) return existing;
    const failures = this.failures.get(table) ?? 0;
    const pending = Promise.resolve().then(async () => {
      if (failures) {
        const delay = Math.min(5000, 100 * 2 ** Math.min(failures - 1, 6));
        await new Promise(resolve => setTimeout(resolve, delay));
      }
      await this.database.raw(sql);
      this.failures.delete(table);
    }).catch(error => {
      this.tableSetup.delete(table);
      this.failures.set(table, failures + 1);
      throw error;
    });
    this.tableSetup.set(table, pending);
    return pending;
  }

  private ensureTable(): Promise<void> {
    return this.initializeTable(JOBS_TABLE, `
      CREATE TABLE IF NOT EXISTS ${JOBS_TABLE} (
        namespace_key VARCHAR(64) NOT NULL,
        job_id VARCHAR(128) NOT NULL,
        run_id VARCHAR(128) NOT NULL DEFAULT '',
        status VARCHAR(32) NOT NULL,
        worker_id VARCHAR(128) NULL,
        available_at_ms BIGINT NULL,
        lease_expires_at_ms BIGINT NULL,
        completed_at_ms BIGINT NULL,
        version INT NOT NULL DEFAULT 1,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        payload LONGTEXT NOT NULL,
        PRIMARY KEY (namespace_key, job_id),
        KEY idx_ready (namespace_key, status, available_at_ms, created_at),
        KEY idx_lease (namespace_key, status, lease_expires_at_ms),
        KEY idx_run (namespace_key, run_id, status),
        KEY idx_page (namespace_key, created_at, job_id),
        KEY idx_status_page (namespace_key, status, created_at, job_id),
        KEY idx_terminal (namespace_key, status, completed_at_ms)
      )
    `);
  }

  private ensureArchiveTable(): Promise<void> {
    return this.initializeTable(JOBS_ARCHIVE_TABLE, `
      CREATE TABLE IF NOT EXISTS ${JOBS_ARCHIVE_TABLE} (
        namespace_key VARCHAR(64) NOT NULL,
        job_id VARCHAR(128) NOT NULL,
        run_id VARCHAR(128) NOT NULL DEFAULT '',
        status VARCHAR(32) NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        completed_at VARCHAR(40) NOT NULL,
        archived_at VARCHAR(40) NOT NULL,
        payload LONGTEXT NOT NULL,
        PRIMARY KEY (namespace_key, job_id),
        KEY idx_archived_at (namespace_key, archived_at)
      )
    `);
  }
}

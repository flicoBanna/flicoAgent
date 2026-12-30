import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AiRuntimeJobsOptions, RoutingTaskType } from '../../../config/bootstrap-options';
import { ConfigService } from '../../../config/config.service';
import type { AgentRunAccess } from '../../contracts';
import {
  type BackgroundJobRecord,
  InMemoryJobStore,
  JOB_STORE,
  type JobArchiveOptions,
  type JobArchiveResult,
  type JobListQuery,
  JobQueueFullError,
  type JobStore,
} from '../jobs/job-store';
import { LeaseLostError, RunLeaseService } from './run-lease.service';

const DEFAULT_MAX_CONCURRENT_RUNS = 4;
const DEFAULT_MAX_QUEUED_RUNS = 100;
const DEFAULT_JOB_POLL_INTERVAL_MS = 100;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_DELAY_MS = 200;

/** 后台任务提交参数；审批恢复任务额外携带审批 ID 和决定。 */
export interface EnqueueRunJobInput {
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
}

/** 调度器与编排器的边界：执行任务，并分别处理失败和死信。 */
export interface JobExecutionHandler {
  execute: (job: BackgroundJobRecord, signal: AbortSignal) => Promise<void>;
  onError?: (job: BackgroundJobRecord, error: unknown, signal: AbortSignal) => Promise<{ retryable?: boolean } | void>;
  onDeadLetter?: (job: BackgroundJobRecord) => Promise<void>;
}

/** 从共享队列领取任务，以租约和版本控制执行权，并管理本机并发上限。 */
@Injectable()
export class RunSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly jobStore: JobStore;
  private pollTimer?: NodeJS.Timeout;
  private abortDrainTimer?: NodeJS.Timeout;
  private archiveTimer?: NodeJS.Timeout;
  private handler?: JobExecutionHandler;
  private readonly activeRunIds = new Set<string>();
  private readonly locallyCancelledRunIds = new Set<string>();
  private runningCount = 0;
  private draining = false;
  private disposed = false;

  constructor(
    private readonly leaseService: RunLeaseService,
    @Optional() private readonly config?: ConfigService,
    @Optional() @Inject(JOB_STORE) jobStore?: JobStore,
  ) {
    this.jobStore = jobStore ?? new InMemoryJobStore();
  }

  /** 应用初始化后启动队列轮询。 */
  onModuleInit(): void {
    this.startPolling();
  }

  /** 应用关闭时停止调度并取消本机执行。 */
  onModuleDestroy(): void {
    this.dispose();
  }

  /** 暴露当前队列存储，供审批入队失败时核对任务是否实际创建。 */
  getJobStore(): JobStore {
    return this.jobStore;
  }

  /** 绑定编排器提供的执行、错误与死信回调。 */
  configureHandler(handler: JobExecutionHandler): void {
    this.handler = handler;
  }

  /** 解析并发、队列容量、重试和归档配置，并为非法值回退默认值。 */
  private resolveJobOptions(): Required<Omit<AiRuntimeJobsOptions, 'terminalRetentionMs' | 'deadLetterRetentionMs' | 'archiveIntervalMs'>> & Pick<AiRuntimeJobsOptions, 'terminalRetentionMs' | 'deadLetterRetentionMs' | 'archiveIntervalMs'> {
    const raw = this.config?.get<AiRuntimeJobsOptions>('ai.runtime.jobs');
    return {
      maxConcurrentRuns: typeof raw?.maxConcurrentRuns === 'number' && raw.maxConcurrentRuns >= 1
        ? Math.floor(raw.maxConcurrentRuns)
        : DEFAULT_MAX_CONCURRENT_RUNS,
      maxQueuedRuns: typeof raw?.maxQueuedRuns === 'number' && raw.maxQueuedRuns >= 1
        ? Math.floor(raw.maxQueuedRuns)
        : DEFAULT_MAX_QUEUED_RUNS,
      pollIntervalMs: typeof raw?.pollIntervalMs === 'number' && raw.pollIntervalMs >= 10
        ? Math.floor(raw.pollIntervalMs)
        : DEFAULT_JOB_POLL_INTERVAL_MS,
      maxAttempts: typeof raw?.maxAttempts === 'number' && raw.maxAttempts >= 1
        ? Math.floor(raw.maxAttempts)
        : DEFAULT_MAX_ATTEMPTS,
      retryDelayMs: typeof raw?.retryDelayMs === 'number' && raw.retryDelayMs >= 0
        ? Math.floor(raw.retryDelayMs)
        : DEFAULT_RETRY_DELAY_MS,
      retryOnFailure: raw?.retryOnFailure === true,
      ...(typeof raw?.terminalRetentionMs === 'number' && raw.terminalRetentionMs >= 0
        ? { terminalRetentionMs: Math.floor(raw.terminalRetentionMs) }
        : {}),
      ...(typeof raw?.deadLetterRetentionMs === 'number' && raw.deadLetterRetentionMs >= 0
        ? { deadLetterRetentionMs: Math.floor(raw.deadLetterRetentionMs) }
        : {}),
      ...(typeof raw?.archiveIntervalMs === 'number' && raw.archiveIntervalMs >= 50
        ? { archiveIntervalMs: Math.floor(raw.archiveIntervalMs) }
        : {}),
    };
  }

  /** 同时检查错误可重试性、全局重试开关和任务剩余尝试次数。 */
  willRetryOnFailure(job: BackgroundJobRecord, retryable: boolean): boolean {
    return Boolean(retryable && this.resolveJobOptions().retryOnFailure && job.attempts < job.maxAttempts);
  }

  /** 启动领取任务和可选归档定时器；重复调用不会创建额外轮询。 */
  startPolling(): void {
    if (this.disposed || this.pollTimer) {
      return;
    }
    const opts = this.resolveJobOptions();
    this.pollTimer = setInterval(() => {
      this.scheduleDrain();
    }, opts.pollIntervalMs);
    this.pollTimer.unref?.();

    if (!this.archiveTimer && (opts.terminalRetentionMs !== undefined || opts.archiveIntervalMs !== undefined)) {
      const intervalMs = opts.archiveIntervalMs ?? 60_000;
      this.archiveTimer = setInterval(() => {
        void this.archiveTerminalJobs().catch(() => undefined);
      }, intervalMs);
      this.archiveTimer.unref?.();
    }
  }

  /** 停止队列轮询和归档定时器，不直接改变持久化任务状态。 */
  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.archiveTimer) {
      clearInterval(this.archiveTimer);
      this.archiveTimer = undefined;
    }
  }

  /** 将终态任务按保留期归档；存储未提供归档能力时返回空结果。 */
  async archiveTerminalJobs(options?: JobArchiveOptions): Promise<JobArchiveResult> {
    if (typeof this.jobStore.archiveTerminalJobs !== 'function') {
      return { archived: 0, removed: 0, archivedJobIds: [] };
    }
    const opts = this.resolveJobOptions();
    return this.jobStore.archiveTerminalJobs({
      retentionMs: options?.retentionMs ?? opts.terminalRetentionMs,
      deadLetterRetentionMs: options?.deadLetterRetentionMs ?? opts.deadLetterRetentionMs,
      ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      ...(options?.onArchive ? { onArchive: options.onArchive } : {}),
    });
  }

  /** 持久化任务后唤醒调度；队列容量不足转换为可重试的 429。 */
  async enqueueJob(input: EnqueueRunJobInput): Promise<BackgroundJobRecord> {
    const opts = this.resolveJobOptions();
    const now = new Date().toISOString();
    const job: BackgroundJobRecord = {
      jobId: input.kind === 'resume' && input.approvalId ? `${input.runId}:resume:${input.approvalId}` : input.runId,
      runId: input.runId,
      kind: input.kind,
      agent: input.agent,
      input: input.input,
      threadId: input.threadId,
      ...(input.checkpointId !== undefined ? { checkpointId: input.checkpointId } : {}),
      ...(input.threadEnabled !== undefined ? { threadEnabled: input.threadEnabled } : {}),
      ...(input.access ? { access: structuredClone(input.access) } : {}),
      ...(input.runOptions ? { runOptions: structuredClone(input.runOptions) } : {}),
      ...(input.approved !== undefined ? { approved: input.approved } : {}),
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      status: 'queued',
      attempts: 0,
      maxAttempts: opts.maxAttempts,
      retryDelayMs: opts.retryDelayMs,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await this.jobStore.enqueue(job, { maxQueueSize: opts.maxQueuedRuns });
    } catch (error) {
      if (error instanceof JobQueueFullError) {
        throw Object.assign(
          new HttpException('Background run queue is full, retry later', HttpStatus.TOO_MANY_REQUESTS),
          { status: HttpStatus.TOO_MANY_REQUESTS },
        );
      }
      throw error;
    }

    this.startPolling();
    if (this.runningCount < opts.maxConcurrentRuns) {
      this.scheduleDrain();
    }
    return job;
  }

  /** 取消指定运行对应的队列任务，并记录本机取消以避免重复写失败状态。 */
  async cancelByRunId(runId: string): Promise<void> {
    if (this.activeRunIds.has(runId)) {
      this.locallyCancelledRunIds.add(runId);
    }
    if (typeof this.jobStore.cancelByRunId === 'function') {
      await this.jobStore.cancelByRunId(runId);
      return;
    }
    const jobs = await this.jobStore.list({ status: ['queued', 'running'] });
    for (const job of jobs) {
      if (job.runId === runId) {
        await this.jobStore.cancel(job.jobId).catch(() => undefined);
      }
    }
  }

  /** 检查运行是否还有排队或执行中的持久化任务，用于孤儿判定。 */
  async hasRecoverableJob(runId: string): Promise<boolean> {
    if (this.jobStore.hasActiveJob) return this.jobStore.hasActiveJob(runId);
    const jobs = await this.jobStore.list({ status: ['queued', 'running'] });
    return jobs.some(job => job.runId === runId);
  }

  /** 按状态、租户和分页条件读取持久化任务。 */
  listJobs(query?: JobListQuery): Promise<BackgroundJobRecord[]> {
    return this.jobStore.list(query);
  }

  /** 仅列出达到重试上限的死信任务。 */
  listDeadLetters(query?: Omit<JobListQuery, 'status'>): Promise<BackgroundJobRecord[]> {
    return this.jobStore.list({ ...query, status: 'dead_letter' });
  }

  /** 将死信重新排队，并唤醒本机调度以尝试领取。 */
  async replayDeadLetter(jobId: string): Promise<BackgroundJobRecord | null> {
    const requeued = await this.jobStore.requeueDeadLetter(jobId);
    if (requeued) {
      this.startPolling();
      this.scheduleDrain();
    }
    return requeued;
  }

  /** 在并发额度内领取可执行任务；防止同一实例重入领取循环。 */
  private failures = 0;
  private retryAt = 0;

  private scheduleDrain(): void {
    if (this.disposed || this.draining || !this.handler || Date.now() < this.retryAt) return;
    void this.drainNow().then(() => {
      this.failures = 0;
      this.retryAt = 0;
    }, error => {
      const base = Math.max(100, this.resolveJobOptions().pollIntervalMs);
      const delay = Math.ceil(Math.min(30000, base * 2 ** Math.min(this.failures++, 9) * (1 + Math.random())));
      this.retryAt = Date.now() + delay;
      console.error('[RunScheduler] Queue drain failed', { failures: this.failures, delay }, error);
    });
  }

  async drainNow(): Promise<void> {
    if (this.disposed || this.draining || !this.handler) {
      return;
    }
    this.draining = true;
    try {
      const { maxConcurrentRuns } = this.resolveJobOptions();
      const leaseTtlMs = this.leaseService.resolveRunLeaseTtlMs();
      const workerId = this.leaseService.getWorkerId();

      while (!this.disposed && this.runningCount < maxConcurrentRuns) {
        const { claimed, deadLettered } = await this.jobStore.claimNext(workerId, leaseTtlMs);
        for (const dead of deadLettered) {
          await this.handler.onDeadLetter?.(dead).catch(() => undefined);
        }
        if (!claimed) {
          break;
        }
        this.runningCount++;
        this.launchClaimedJob(claimed, workerId, leaseTtlMs);
      }
    } finally {
      this.draining = false;
    }
  }

  /** 为已领取任务建立取消和续租流程；本地截止时间独立于续租请求检查，防止网络故障后旧 Worker 继续运行。 */
  private launchClaimedJob(job: BackgroundJobRecord, workerId: string, leaseTtlMs: number): void {
    const controller = new AbortController();
    this.activeRunIds.add(job.runId);
    this.leaseService.registerController(job.runId, controller);
    const { retryOnFailure, pollIntervalMs } = this.resolveJobOptions();
    const claimVersion = typeof job.version === 'number' && job.version > 0 ? job.version : Math.max(1, job.attempts);
    let leaseLost = false;
    let renewInFlight = false;
    let leaseDeadline = Date.parse(job.leaseExpiresAt ?? '') || Date.now() + leaseTtlMs;
    const watchdog = setInterval(() => {
      if (Date.now() >= leaseDeadline && !controller.signal.aborted) {
        leaseLost = true;
        controller.abort(new LeaseLostError(job.runId, workerId, claimVersion));
      }
    }, Math.max(10, Math.floor(leaseTtlMs / 10)));
    watchdog.unref?.();

    const renewIntervalMs = Math.max(50, Math.floor(leaseTtlMs / 3));
    const renewTimer = setInterval(() => {
      if (renewInFlight || leaseLost || this.disposed) {
        return;
      }
      renewInFlight = true;
      const renewedAt = Date.now();
      void this.jobStore.renewLease(job.jobId, workerId, leaseTtlMs, claimVersion)
        .then((renewed) => {
          if (renewed && !leaseLost && Date.now() < leaseDeadline) leaseDeadline = renewedAt + leaseTtlMs;
          if (!renewed && !this.disposed) {
            leaseLost = true;
            clearInterval(renewTimer);
            if (!controller.signal.aborted) {
              controller.abort(new LeaseLostError(
                job.runId,
                workerId,
                claimVersion,
                `Job "${job.jobId}" lost lease ownership`,
              ));
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          renewInFlight = false;
        });
    }, renewIntervalMs);
    renewTimer.unref?.();

    void (async () => {
      try {
        try { await this.handler!.execute(job, controller.signal); }
        finally { clearInterval(watchdog); }
        if (!this.disposed && !leaseLost && !(controller.signal.reason instanceof LeaseLostError)) {
          await this.jobStore.complete(job.jobId, workerId, claimVersion).catch(() => undefined);
        }
      } catch (error) {
        // 若当前工作进程正在停机（this.disposed === true），不得将任务标记为用户取消或失败，
        // 保留运行态并在租约到期后由存活副本自动接管。
        if (this.disposed) {
          return;
        }
        // 租约丢失后严禁修改 Trace/Job 状态，防止覆盖新接管 Worker 的运行状态
        if (leaseLost || error instanceof LeaseLostError || controller.signal.reason instanceof LeaseLostError) {
          return;
        }
        // 已在本进程 cancelByRunId 中标记取消的活跃任务，无需再写入 fail/Trace，避免并发写锁竞争
        if (controller.signal.aborted && this.locallyCancelledRunIds.has(job.runId)) {
          return;
        }
        const errorInfo = await this.handler?.onError?.(job, error, controller.signal).catch(() => undefined);
        const shouldRetry = Boolean(
          retryOnFailure
          && !controller.signal.aborted
          && (errorInfo?.retryable ?? true),
        );
        const failed = await this.jobStore.fail(job.jobId, workerId, {
          code: controller.signal.aborted ? 'JOB_CANCELLED' : 'JOB_FAILED',
          message: error instanceof Error ? error.message : String(error),
          retryable: shouldRetry,
        }, claimVersion).catch(() => null);
        if (failed?.status === 'dead_letter') {
          await this.handler?.onDeadLetter?.(failed).catch(() => undefined);
        }
      } finally {
        clearInterval(renewTimer);
        this.activeRunIds.delete(job.runId);
        this.locallyCancelledRunIds.delete(job.runId);
        this.leaseService.stopRunLease(job.runId);
        this.leaseService.deleteController(job.runId);
        this.runningCount--;
        if (!this.disposed) {
          if (!controller.signal.aborted) {
            this.scheduleDrain();
          } else if (!this.abortDrainTimer) {
            this.abortDrainTimer = setTimeout(() => {
              this.abortDrainTimer = undefined;
              this.scheduleDrain();
            }, Math.min(25, pollIntervalMs));
            this.abortDrainTimer.unref?.();
          }
        }
      }
    })().catch(error => console.error('[RunScheduler] Job cleanup failed', error));
  }

  /** 停止调度并取消活跃执行；关闭期间保留任务供其他实例在租约到期后接管。 */
  dispose(): void {
    this.disposed = true;
    this.stopPolling();
    if (this.abortDrainTimer) {
      clearTimeout(this.abortDrainTimer);
      this.abortDrainTimer = undefined;
    }
    this.activeRunIds.clear();
    this.locallyCancelledRunIds.clear();
  }
}

/** 为无确定性业务标识的任务生成独立 ID。 */
export function createJobId(): string {
  return randomUUID();
}

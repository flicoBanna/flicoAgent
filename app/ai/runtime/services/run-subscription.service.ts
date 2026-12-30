import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '../../../config/config.service';
import type { AgentRunAccess, PendingApproval, RunResult, RunStatus, RunSummary, TraceRun } from '../../contracts';

const DEFAULT_REMOTE_SUBSCRIBE_POLL_MS = 250;
const MIN_REMOTE_SUBSCRIBE_POLL_MS = 20;
const TERMINAL_STATUSES = new Set<RunStatus>(['succeeded', 'failed', 'cancelled', 'interrupted']);

/** 供订阅方消费的运行事件，包含可用于断线续传的可选 ID。 */
export interface RunSubscriptionEvent {
  id?: string;
  event: 'start' | 'step' | 'status' | 'warning' | 'done';
  data: unknown;
}

interface RunSubscriber {
  dispatch: (event: RunSubscriptionEvent) => void;
  ensurePolling: () => void;
  close: () => void;
}

/** 清理运行内部状态，只返回公共响应允许展示的字段。 */
export function sanitizePublicRunDetail(run: TraceRun): RunResult & RunSummary {
  const {
    scope: _scope,
    workerId: _workerId,
    fencingToken: _fencingToken,
    lastJobId: _lastJobId,
    lastJobVersion: _lastJobVersion,
    leaseExpiresAt: _lease,
    admissionReservation: _admission, quotaSettlements: _settlements, quotaContext: _quotaContext,
    quotaBilled: _quotaBilled,
    continuation: _continuation,
    executionCheckpoint: _executionCheckpoint,
    definitionSnapshot: _definitionSnapshot,
    ...rest
  } = run;
  return {
    ...rest,
    status: rest.status ?? 'succeeded',
  };
}

/** 合并本机通知与持久化轮询，为订阅方提供可重放且去重的运行事件。 */
@Injectable()
export class RunSubscriptionService {
  private readonly subscribers = new Map<string, Set<RunSubscriber>>();
  private readonly subscriptionTimers = new Set<NodeJS.Timeout>();

  constructor(@Optional() private readonly config?: ConfigService) {}

  resolveRemoteSubscribePollMs(): number {
    const configured = this.config?.get<number>('ai.runtime.remoteSubscribePollMs');
    return typeof configured === 'number' && Number.isFinite(configured) && configured >= MIN_REMOTE_SUBSCRIBE_POLL_MS
      ? Math.floor(configured)
      : DEFAULT_REMOTE_SUBSCRIBE_POLL_MS;
  }

  /** 从指定步骤游标重放，并根据运行归属选择本机通知或轮询；返回取消订阅函数。 */
  async subscribe(params: {
    run: TraceRun;
    after: number;
    access?: AgentRunAccess;
    workerId: string;
    findRun: (runId: string, access?: AgentRunAccess) => Promise<TraceRun | null>;
    isLocallyActive: (runId: string) => boolean | Promise<boolean>;
    listener: (event: RunSubscriptionEvent) => void;
  }): Promise<() => void> {
    const { run, after, access, findRun, isLocallyActive, listener } = params;
    const runId = run.runId;
    const status = run.status ?? 'succeeded';
    let sentStepCount = Math.max(0, after);
    let lastStatus: RunStatus = status;
    let lastApprovalId: string | undefined = run.approval?.id;
    let closed = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let polling = false;
    let revision = 0;

    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        this.subscriptionTimers.delete(pollTimer);
        pollTimer = undefined;
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      stopPolling();
      const listeners = this.subscribers.get(runId);
      listeners?.delete(subscriber);
      if (listeners && listeners.size === 0) {
        this.subscribers.delete(runId);
      }
    };

    const startPolling = () => {
      if (closed || pollTimer) return;
      const pollMs = this.resolveRemoteSubscribePollMs();
      pollTimer = setInterval(() => {
        if (closed || polling) return;
        polling = true;
        void (async () => {
          try {
            const observed = revision;
            const localActive = await isLocallyActive(runId);
            if (localActive && lastStatus === 'running') {
              return;
            }
            const latest = await findRun(runId, access);
            // 查询期间本机可能已接管并发出新事件，丢弃过期快照。
            if (observed !== revision) return;
            if (!latest || closed) {
              cleanup();
              return;
            }
            for (let index = sentStepCount; index < latest.steps.length; index++) {
              const sequence = index + 1;
              dispatch({ id: String(sequence), event: 'step', data: { sequence, step: latest.steps[index] } });
            }
            const latestStatus = latest.status ?? 'succeeded';
            if (latestStatus !== lastStatus || latest.approval?.id !== lastApprovalId) {
              dispatch({
                id: `${sentStepCount}:status:${latestStatus}`,
                event: 'status',
                data: {
                  status: latestStatus,
                  ...(latest.approval ? { approval: latest.approval } : {}),
                  ...(latest.failure ? { failure: latest.failure } : {}),
                },
              });
            }
            if (TERMINAL_STATUSES.has(latestStatus)) {
              dispatch({
                id: `${sentStepCount}:done`,
                event: 'done',
                data: { success: true, data: sanitizePublicRunDetail(latest) },
              });
            }
          } catch {
            // 忽略单次共享存储轮询瞬时错误，下个周期重试
          } finally {
            polling = false;
          }
        })();
      }, pollMs);
      pollTimer.unref?.();
      this.subscriptionTimers.add(pollTimer);
    };

    const dispatch = (event: RunSubscriptionEvent) => {
      if (closed) return;
      if (event.event === 'step') {
        const payload = event.data as { sequence?: number } | undefined;
        const seq = typeof payload?.sequence === 'number' ? payload.sequence : sentStepCount + 1;
        if (seq <= sentStepCount) return;
        revision++;
        sentStepCount = seq;
        listener({ ...event, id: event.id ?? String(seq) });
        return;
      }
      if (event.event === 'status') {
        const payload = event.data as { status?: RunStatus; approval?: PendingApproval } | undefined;
        const nextStatus = payload?.status;
        const nextApprovalId = payload?.approval?.id;
        if (nextStatus && nextStatus === lastStatus && nextApprovalId === lastApprovalId) {
          return;
        }
        if (nextStatus) {
          revision++;
          lastStatus = nextStatus;
          lastApprovalId = nextApprovalId;
        }
        listener({ ...event, id: event.id ?? `${sentStepCount}:status:${nextStatus ?? lastStatus}` });
        return;
      }
      if (event.event === 'done') {
        cleanup();
        listener({ ...event, id: event.id ?? `${sentStepCount}:done` });
        return;
      }
      listener(event);
    };

    const subscriber: RunSubscriber = {
      dispatch,
      ensurePolling: startPolling,
      close: cleanup,
    };

    listener({ id: `${sentStepCount}:start`, event: 'start', data: { runId: run.runId, status } });

    for (let index = 0; index < run.steps.length; index++) {
      const sequence = index + 1;
      if (sequence > after) {
        sentStepCount = sequence;
        listener({ id: String(sequence), event: 'step', data: { sequence, step: run.steps[index] } });
      }
    }

    if (TERMINAL_STATUSES.has(status)) {
      listener({
        id: `${sentStepCount}:done`,
        event: 'done',
        data: { success: true, data: sanitizePublicRunDetail(run) },
      });
      return () => undefined;
    }

    if (status === 'waiting_approval' && run.approval) {
      listener({
        id: `${sentStepCount}:status:${status}`,
        event: 'status',
        data: { status, approval: run.approval },
      });
    }

    let set = this.subscribers.get(runId);
    if (!set) {
      set = new Set();
      this.subscribers.set(runId, set);
    }
    set.add(subscriber);

    // 本机执行时仅核对控制器，丢失所有权后自动转读共享 Trace。
    startPolling();

    return cleanup;
  }

  ensureSubscribersPolling(runId: string): void {
    const listeners = this.subscribers.get(runId);
    if (!listeners?.size) {
      return;
    }
    for (const subscriber of [...listeners]) {
      try {
        subscriber.ensurePolling();
      } catch {
        // 忽略单个监听方异常
      }
    }
  }

  /** 向当前运行的本机订阅者派发事件，隔离单个监听器异常。 */
  notifySubscribers(runId: string, event: RunSubscriptionEvent): void {
    const listeners = this.subscribers.get(runId);
    if (!listeners?.size) {
      return;
    }
    for (const subscriber of [...listeners]) {
      try {
        subscriber.dispatch(event);
      } catch {
        // 忽略单个监听方写入异常
      }
    }
  }

  /** 停止订阅轮询并清空本机监听器，供应用关闭时清理。 */
  dispose(): void {
    for (const listeners of this.subscribers.values()) {
      for (const subscriber of listeners) subscriber.close();
    }
    for (const timer of this.subscriptionTimers) {
      clearInterval(timer);
    }
    this.subscriptionTimers.clear();
    this.subscribers.clear();
  }
}

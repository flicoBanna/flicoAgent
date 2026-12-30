import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type { QuotaLimits, RoutingTaskType } from '../../../config/bootstrap-options';
import { ConfigService } from '../../../config/config.service';
import type { AgentDefinition, AgentLoopMode } from '../../agent/agent.interface';
import { AgentScannerService } from '../../agent/agent-scanner.service';
import {
  AgentRunAccess,
  AuxiliaryModelCallRecord,
  BudgetAlert,
  CacheHitInfo,
  Citation,
  ExecutionResult,
  LlmMessage,
  LlmUserContent,
  PendingApproval,
  RoutingDecision,
  RunContinuation,
  RunExecutionCheckpoint,
  RunFailure,
  RunResult,
  RunStatus,
  RunSummary,
  RuntimeEvent,
  Step,
  TraceRun,
} from '../../contracts';
import type { QuotaReservation } from '../../governance/quota.interface';
import { QuotaService } from '../../governance/quota.service';
import { GuardrailService } from '../../guardrail/guardrail.service';
import { redactValueGraph } from '../../guardrail/internal/pii-redactor';
import { CheckpointService } from '../../memory/checkpoint.service';
import {
  computeScopedCheckpointId,
  extractConstraintsFromMessages,
  isScopedCheckpointKey,
} from '../../memory/internal/token-budget';
import { LongTermMemoryService, type LongTermFactExtractor } from '../../memory/long-term-memory.service';
import { ThreadService, type MemorySummarizer } from '../../memory/thread.service';
import type { OtelTraceContext } from '../../observability/observability.interface';
import { TelemetryService } from '../../observability/telemetry.service';
import { collectCitations } from '../../rag/citations';
import { resolveRagOptions } from '../../rag/internal/load-rag-config';
import { normalizeRagFilters } from '../../rag/internal/metadata-filter';
import type { RagFilter } from '../../rag/rag.interface';
import { RetrieverService } from '../../rag/retriever.service';
import { SkillScannerService } from '../../skill/skill-scanner.service';
import { ThreadCheckpoint, TraceListQuery } from '../../store/store.interface';
import { ExecutorService } from '../../tool/executor.service';
import { computeStableToolCallId } from '../../tool/tool-ledger';
import { ToolRegistryService } from '../../tool/tool-registry.service';
import {
  calculateUsageCost,
  isTokenUsage,
  resolveModelPricing,
  summarizeRunCost,
  summarizeTokenUsage,
  summarizeTokenUsageByPurpose,
} from '../../trace/token-usage';
import { TraceService } from '../../trace/trace.service';
import { RuntimeHookRegistry, type RuntimeLifecycleHooks } from '../hooks/runtime-hooks';
import {
  adaptInputForModel,
  fitMessagesToContextBudget,
  resolveContextBudgetOptions,
} from '../internal/context-budget';
import { type ApprovalResumePolicy, resolveApprovalResumePolicy, validateApprovalResumeCompatibility } from '../internal/definition-version';
import { resolveMaxIterations, resolveToolConcurrency } from '../internal/load-runtime-config';
import {
  mapTextParts,
  normalizeAgentInput,
  summarizeContentForCheckpoint,
} from '../internal/multimodal';
import {
  BudgetNearLimitException,
  type RoutingBudgetContext,
} from '../internal/model-routing';
import {
  TaskCostBudgetTracker,
  TaskCostLimitExceededError,
} from '../internal/task-cost-budget';
import {
  buildStructuredOutputInstruction,
  validateStructuredOutput,
} from '../internal/structured-output';
import {
  JOB_STORE,
  type BackgroundJobRecord,
  type JobArchiveOptions,
  type JobArchiveResult,
  type JobListQuery,
  type JobStore,
} from '../jobs/job-store';
import { LangChainPlannerService } from '../langchain/langchain-planner.service';
import { AdaptedStructuredTool, SkillToolAdapter } from '../langchain/skill-tool.adapter';
import { RunApprovalService } from '../services/run-approval.service';
import { type ReservedQuotaDelta, RunBillingService } from '../services/run-billing.service';
import { LeaseLostError, RunLeaseService } from '../services/run-lease.service';
import { RunSchedulerService } from '../services/run-scheduler.service';
import {
  RunSubscriptionService,
  type RunSubscriptionEvent,
  sanitizePublicRunDetail,
} from '../services/run-subscription.service';
import {
  type AgentGraphExtension,
  type GraphNodeCheckpoint,
  createAgentGraph,
  defaultAgentGraph,
} from './agent.graph';
import type { GraphStep } from './agent.state';

export type { RunSubscriptionEvent } from '../services/run-subscription.service';

const DELEGATE_TOOL = 'agent-delegate';
const TERMINAL_STATUSES = new Set<RunStatus>(['succeeded', 'failed', 'cancelled', 'interrupted']);

interface DelegationBudget {
  remainingModelCalls: number;
  maxDepth: number;
  remainingChildRuns: number;
  allowedAgents?: string[];
}

interface RunOwnership {
  workerId: string;
  fencingToken: number;
}

function isOwnedBy(record: Pick<TraceRun, 'workerId' | 'fencingToken'>, ownership?: RunOwnership): boolean {
  if (!ownership) return true;
  if (record.workerId !== ownership.workerId) return false;
  if (typeof record.fencingToken === 'number' && record.fencingToken !== ownership.fencingToken) {
    return false;
  }
  return true;
}

function isLeaseLostError(error: unknown, signal?: AbortSignal): boolean {
  if (error instanceof LeaseLostError || signal?.reason instanceof LeaseLostError) {
    return true;
  }
  return error instanceof Error && (error as { code?: string }).code === 'LEASE_LOST';
}

function isQuotaExceededError(error: unknown): error is Error & { code?: string; status?: number } {
  if (!error || typeof error !== 'object') return false;
  const errObj = error as { code?: unknown; status?: unknown; getResponse?: () => unknown };
  if (
    errObj.code === 'QUOTA_EXCEEDED'
    || errObj.code === 'TASK_COST_LIMIT_EXCEEDED'
    || errObj.code === 'BUDGET_NEAR_LIMIT'
  ) return true;
  if (errObj.status === HttpStatus.TOO_MANY_REQUESTS) {
    const resp = typeof errObj.getResponse === 'function' ? errObj.getResponse() : undefined;
    if (
      resp
      && typeof resp === 'object'
      && (
        (resp as { code?: unknown }).code === 'QUOTA_EXCEEDED'
        || (resp as { code?: unknown }).code === 'TASK_COST_LIMIT_EXCEEDED'
        || (resp as { code?: unknown }).code === 'BUDGET_NEAR_LIMIT'
      )
    ) {
      return true;
    }
  }
  return false;
}

export interface AgentRunRuntimeOptions {
  taskType?: RoutingTaskType;
  maxCost?: number;
  maxTokens?: number;
  cacheBypass?: boolean;
}

function serializeObservation(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  const serialized = JSON.stringify(value);
  return serialized === undefined ? String(value) : serialized;
}

function withStatus<T extends HttpException>(error: T, status: number): T & { status: number } {
  return Object.assign(error, { status });
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && (error.name === 'AbortError' || (error as { code?: string }).code === 'ABORT_ERR');
}

function summarizeModelDuration(steps: Step[]): number {
  let total = 0;
  for (const step of steps) {
    if (typeof step.modelDurationMs === 'number' && Number.isFinite(step.modelDurationMs) && step.modelDurationMs >= 0) {
      total += Math.round(step.modelDurationMs);
    }
  }
  return total;
}

export function toRunSummary(run: TraceRun): RunSummary {
  return {
    runId: run.runId,
    agent: run.agent,
    threadId: run.threadId,
    status: run.status ?? 'succeeded',
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.usage ? { usage: run.usage } : {}),
    ...(run.usageByPurpose ? { usageByPurpose: run.usageByPurpose } : {}),
    ...(run.cost ? { cost: run.cost } : {}),
    ...(typeof run.modelDurationMs === 'number' ? { modelDurationMs: run.modelDurationMs } : {}),
    ...(run.failure ? { failure: run.failure } : {}),
    ...(run.approval ? { approval: run.approval } : {}),
    ...(run.definitionVersion ? { definitionVersion: run.definitionVersion } : {}),
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.rootRunId ? { rootRunId: run.rootRunId } : {}),
  };
}

export function toPublicRunDetail(run: TraceRun): RunResult & RunSummary {
  return sanitizePublicRunDetail(run);
}

@Injectable()
export class LangGraphOrchestratorService implements OnModuleInit, OnModuleDestroy {
  private readonly adapter: SkillToolAdapter;
  private readonly leaseService: RunLeaseService;
  private readonly billingService: RunBillingService;
  private readonly subscriptionService: RunSubscriptionService;
  private readonly approvalService: RunApprovalService;
  private readonly schedulerService: RunSchedulerService;
  private readonly hookRegistry: RuntimeHookRegistry;

  constructor(
    private readonly agents: AgentScannerService,
    private readonly skills: SkillScannerService,
    private readonly tools: ToolRegistryService,
    private readonly planner: LangChainPlannerService,
    private readonly executor: ExecutorService,
    private readonly trace: TraceService,
    private readonly threadService: ThreadService,
    private readonly checkpointService: CheckpointService,
    private readonly guardrail: GuardrailService,
    private readonly config: ConfigService,
    @Optional() private readonly quotaService?: QuotaService,
    @Optional() private readonly telemetry?: TelemetryService,
    @Optional() private readonly longTermMemory?: LongTermMemoryService,
    @Optional() leaseService?: RunLeaseService,
    @Optional() billingService?: RunBillingService,
    @Optional() subscriptionService?: RunSubscriptionService,
    @Optional() approvalService?: RunApprovalService,
    @Optional() schedulerService?: RunSchedulerService,
    @Optional() hookRegistry?: RuntimeHookRegistry,
    @Optional() @Inject(JOB_STORE) jobStore?: JobStore,
    @Optional() private readonly retriever?: RetrieverService,
  ) {
    this.adapter = new SkillToolAdapter(this.skills, this.tools);
    if (typeof this.trace?.load === 'function') {
      this.telemetry?.bindTraceLoader?.(runId => this.trace.load(runId));
    }
    this.leaseService = leaseService ?? new RunLeaseService(this.trace, this.config);
    this.billingService = billingService ?? new RunBillingService(
      this.config,
      this.trace,
      this.agents,
      this.quotaService,
      this.telemetry,
    );
    this.subscriptionService = subscriptionService ?? new RunSubscriptionService(this.config);
    this.approvalService = approvalService ?? new RunApprovalService(
      this.skills,
      this.tools,
      this.executor,
      this.trace,
      this.config,
    );
    this.schedulerService = schedulerService ?? new RunSchedulerService(this.leaseService, this.config, jobStore);
    this.hookRegistry = hookRegistry ?? new RuntimeHookRegistry(this.config);

    this.schedulerService.configureHandler({
      execute: (job, signal) => this.executeBackgroundJob(job, signal),
      onError: async (job, error, signal) => {
        const retryable = !isAbortError(error, signal) && !isLeaseLostError(error, signal) && !isQuotaExceededError(error);
        if (!isLeaseLostError(error, signal)) {
          if (this.schedulerService.willRetryOnFailure(job, retryable)) {
            await this.markRunPendingRetry(job.runId);
          } else {
            await this.finalizeRunError(job.runId, error, signal);
          }
        }
        return { retryable };
      },
      onDeadLetter: async (job) => {
        await this.handleDeadLetterJob(job);
      },
    });
    this.schedulerService.startPolling();
  }

  onModuleInit(): void {
    this.validateConfiguredWorkflows();
  }

  validateConfiguredWorkflows(): void {
    const configuredExtensions = this.config.get<Record<string, AgentGraphExtension>>('ai.runtime.graphExtensions');
    if (configuredExtensions) {
      for (const [extName, ext] of Object.entries(configuredExtensions)) {
        if (!ext || typeof ext !== 'object') {
          throw new Error(`Invalid ai.runtime.graphExtensions["${extName}"] configuration`);
        }
      }
    }
    const registeredAgents = typeof this.agents?.list === 'function' ? this.agents.list() : [];
    for (const agent of registeredAgents) {
      const extension = this.resolveAgentGraphExtension(agent);
      if (extension || agent.workflow || agent.graphExtension) {
        createAgentGraph({
          mode: agent.mode,
          ...(agent.outputSchema ? { outputSchema: agent.outputSchema } : {}),
          ...(extension ? { graphExtension: extension } : {}),
        });
      }
    }
  }

  private resolveAgentGraphExtension(agent: Pick<AgentDefinition, 'name' | 'workflow' | 'graphExtension'>): AgentGraphExtension | undefined {
    if (agent.graphExtension) {
      return agent.graphExtension;
    }
    if (agent.workflow) {
      const configured = this.config.get<Record<string, AgentGraphExtension>>('ai.runtime.graphExtensions')?.[agent.workflow];
      if (!configured) {
        throw new Error(`Agent "${agent.name}" references unknown workflow extension "${agent.workflow}"`);
      }
      return configured;
    }
    return undefined;
  }

  get pendingQuotaRuns(): Set<string> {
    return this.billingService.pendingQuotaRuns;
  }

  registerHook(hook: RuntimeLifecycleHooks): () => void {
    return this.hookRegistry.register(hook);
  }

  listJobs(query?: JobListQuery): Promise<BackgroundJobRecord[]> {
    return this.schedulerService.listJobs(query);
  }

  listDeadLetters(query?: Omit<JobListQuery, 'status'>): Promise<BackgroundJobRecord[]> {
    return this.schedulerService.listDeadLetters(query);
  }

  replayDeadLetter(jobId: string): Promise<BackgroundJobRecord | null> {
    return this.schedulerService.replayDeadLetter(jobId);
  }

  archiveTerminalJobs(options?: JobArchiveOptions): Promise<JobArchiveResult> {
    return this.schedulerService.archiveTerminalJobs(options);
  }

  async reconcilePendingQuota(runId?: string): Promise<void> {
    return this.billingService.reconcilePendingQuota(runId);
  }

  async run(
    agentName: string,
    input: unknown,
    emitOrThreadId?: ((event: RuntimeEvent) => void | Promise<void>) | string,
    rawThreadId?: string,
    access?: AgentRunAccess,
    externalSignal?: AbortSignal,
    runOptions?: AgentRunRuntimeOptions,
  ): Promise<RunResult> {
    if (externalSignal?.aborted) {
      const abortErr = new Error('Agent execution aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const startedAtMs = Date.now();
    const { emit, requestedThreadId } = this.resolveRunParams(emitOrThreadId, rawThreadId);
    const { agent, threadId } = this.prepareAgentAccess(agentName, requestedThreadId, access);
    const threadEnabled = this.threadService.isThreadEnabled();
    const checkpointId = this.computeCheckpointId(access?.scope, threadId);
    if (requestedThreadId && threadEnabled) {
      await this.assertThreadAccessById(checkpointId, access?.scope, access?.agents);
    }
    const admissionReservation = await this.billingService.assertQuotaAdmission(agentName, access);

    const quotaAccess = this.extractQuotaAccess(access);
    const definitionSnapshot = this.approvalService.captureSnapshot(agent);
    const definitionVersion = this.approvalService.toVersionInfo(definitionSnapshot);
    const workerId = this.leaseService.getWorkerId();
    const run = await this.trace.createRun(agentName, input, threadId, { scope: access?.scope }, {
      status: 'running',
      workerId,
      fencingToken: 1,
      leaseExpiresAt: this.leaseService.nextLeaseExpiresAt(),
      definitionSnapshot,
      ...(definitionVersion ? { definitionVersion } : {}),
      ...(quotaAccess ? { quotaContext: quotaAccess } : {}),
    });
    const ownership: RunOwnership | undefined = run.workerId === workerId
      ? { workerId, fencingToken: run.fencingToken ?? 1 }
      : undefined;

    const budget = this.createDelegationBudget(agent, access);
    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    this.leaseService.registerController(run.runId, controller);
    if (ownership) {
      this.leaseService.startRunLease(run.runId, undefined, undefined, { fencingToken: ownership.fencingToken });
    } else {
      this.leaseService.startRunLease(run.runId);
    }
    try {
      await this.hookRegistry.emit('beforeRun', {
        runId: run.runId,
        agent: agentName,
        threadId,
        input,
        access,
      });
      await emit?.({ type: 'start', runId: run.runId });
      const execute = () => this.executeRun(
        agent,
        run,
        budget,
        [agentName],
        emit,
        controller.signal,
        access?.ragFilter,
        quotaAccess,
        undefined,
        access?.agents,
        ownership,
        admissionReservation,
        access,
        runOptions,
      );
      const result = threadEnabled && typeof this.checkpointService?.runTurn === 'function'
        ? await this.checkpointService.runTurn(checkpointId, execute)
        : await execute();
      await this.hookRegistry.emit('afterRun', {
        runId: run.runId,
        agent: agentName,
        threadId,
        result,
        durationMs: Math.max(0, Date.now() - startedAtMs),
      });
      return result;
    } catch (error) {
      await this.hookRegistry.emit('onRunError', {
        runId: run.runId,
        agent: agentName,
        threadId,
        error,
        aborted: isAbortError(error, controller.signal),
      });
      await this.finalizeRunError(run.runId, error, controller.signal, emit, ownership).catch(() => undefined);
      throw error;
    } finally {
      if (admissionReservation && !admissionReservation.settled) {
        await this.quotaService?.settleReservation(admissionReservation, {}).catch(() => undefined);
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      this.leaseService.stopRunLease(run.runId);
      this.leaseService.deleteController(run.runId);
      this.subscriptionService.ensureSubscribersPolling(run.runId);
    }
  }

  async submit(
    agentName: string,
    input: unknown,
    threadId?: string,
    access?: AgentRunAccess,
    runOptions?: AgentRunRuntimeOptions,
  ): Promise<RunSummary> {
    const { agent, threadId: resolvedThreadId } = this.prepareAgentAccess(agentName, threadId, access);
    const threadEnabled = this.threadService.isThreadEnabled();
    const checkpointId = this.computeCheckpointId(access?.scope, resolvedThreadId);
    if (threadId && threadEnabled) {
      await this.assertThreadAccessById(checkpointId, access?.scope, access?.agents);
    }
    const admissionReservation = await this.billingService.assertQuotaAdmission(agentName, access);

    const quotaAccess = this.extractQuotaAccess(access);
    const definitionSnapshot = this.approvalService.captureSnapshot(agent);
    const definitionVersion = this.approvalService.toVersionInfo(definitionSnapshot);

    let run: TraceRun;
    try {
      run = await this.trace.createRun(agentName, input, resolvedThreadId, { scope: access?.scope }, {
        status: 'queued',
        ...(admissionReservation ? { admissionReservation } : {}),
        workerId: this.leaseService.getWorkerId(),
        fencingToken: 0,
        leaseExpiresAt: this.leaseService.nextLeaseExpiresAt(),
        definitionSnapshot,
        ...(definitionVersion ? { definitionVersion } : {}),
        ...(quotaAccess ? { quotaContext: quotaAccess } : {}),
      });
    } catch (err) {
      await this.quotaService?.settleReservation(admissionReservation, {}).catch(() => undefined);
      throw err;
    }

    try {
      await this.schedulerService.enqueueJob({
        runId: run.runId,
        kind: 'run',
        agent: agentName,
        input,
        threadId: resolvedThreadId,
        checkpointId,
        threadEnabled,
        access,
        ...(runOptions ? { runOptions } : {}),
      });
    } catch (error) {
      await this.quotaService?.settleReservation(admissionReservation, {}).catch(() => undefined);
      await this.trace.updateRun(run.runId, (record) => {
        delete record.admissionReservation;
        record.status = 'failed';
        record.failure = { code: 'QUEUE_REJECTED', message: error instanceof Error ? error.message : 'Queue rejected' };
        delete record.leaseExpiresAt;
        delete record.executionCheckpoint;
      }).catch(() => undefined);
      throw error;
    }

    this.leaseService.startRunLease(run.runId, id => {
      void this.schedulerService.cancelByRunId(id);
    });

    return toRunSummary(run);
  }

  async find(runId: string, access?: AgentRunAccess): Promise<TraceRun | null> {
    const loaded = await this.trace.load(runId);
    if (!loaded) {
      return null;
    }
    if (access && !this.canAccessRun(loaded, access)) {
      return null;
    }
    const reconciled = await this.leaseService.reconcileOrphanStatus(
      loaded,
      id => this.schedulerService.hasRecoverableJob(id),
      record => this.billingService.reserveUnbilledQuotaDelta(record),
      (updated, delta) => this.billingService.flushReservedQuotaDelta(updated, delta),
    );
    const settled = await this.billingService.reconcileUnbilledQuotaIfNeeded(reconciled);
    this.telemetry?.syncObservedRun?.(settled);
    return settled;
  }

  async list(query: TraceListQuery): Promise<TraceRun[]> {
    const runs = await this.trace.list(query);
    const reconciled: TraceRun[] = [];
    for (const run of runs) {
      const latest = await this.leaseService.reconcileOrphanStatus(
        run,
        id => this.schedulerService.hasRecoverableJob(id),
        record => this.billingService.reserveUnbilledQuotaDelta(record),
        (updated, delta) => this.billingService.flushReservedQuotaDelta(updated, delta),
      );
      const settled = await this.billingService.reconcileUnbilledQuotaIfNeeded(latest);
      this.telemetry?.syncObservedRun?.(settled);
      reconciled.push(settled);
    }
    return reconciled;
  }

  async cancel(runId: string, access?: AgentRunAccess): Promise<RunSummary> {
    const existing = await this.find(runId, access);
    if (!existing) {
      throw withStatus(new NotFoundException(`Run "${runId}" does not exist`), HttpStatus.NOT_FOUND);
    }
    const status = existing.status ?? 'succeeded';
    if (TERMINAL_STATUSES.has(status)) {
      throw withStatus(new ConflictException(`Run "${runId}" is already in terminal status "${status}"`), HttpStatus.CONFLICT);
    }

    await this.schedulerService.cancelByRunId(runId);
    this.leaseService.abortRun(runId);
    this.leaseService.stopRunLease(runId);

    let previousStatus: RunStatus = status;
    let hadContinuation = Boolean(existing.continuation);
    let reservedQuota: ReservedQuotaDelta | null = null;
    const agentModel = this.agents.get(existing.agent)?.model;
    const updated = await this.trace.updateRun(runId, (record) => {
      previousStatus = record.status ?? 'succeeded';
      hadContinuation = Boolean(record.continuation);
      if (TERMINAL_STATUSES.has(previousStatus)) {
        throw withStatus(
          new ConflictException(`Run "${runId}" is already in terminal status "${previousStatus}"`),
          HttpStatus.CONFLICT,
        );
      }
      reservedQuota = this.billingService.reserveUnbilledQuotaDelta(record, agentModel);
      record.status = 'cancelled';
      delete record.approval;
      delete record.continuation;
      delete record.executionCheckpoint;
      delete record.leaseExpiresAt;
    });
    await this.billingService.flushReservedQuotaDelta(updated, reservedQuota);
    if (previousStatus === 'waiting_approval' || (previousStatus === 'queued' && hadContinuation)) {
      this.telemetry?.recordWaitingRunCancelled({
        runId: existing.runId,
        agent: existing.agent,
        scope: existing.scope,
      });
    }
    this.subscriptionService.notifySubscribers(runId, { event: 'status', data: { status: 'cancelled' } });
    this.subscriptionService.notifySubscribers(runId, { event: 'done', data: { success: true, data: toPublicRunDetail(updated) } });
    return toRunSummary(updated);
  }

  async decide(
    runId: string,
    approvalId: string,
    approved: boolean,
    access?: AgentRunAccess,
    options?: { versionPolicy?: ApprovalResumePolicy },
  ): Promise<RunSummary> {
    if (access && access.approve !== true) {
      throw withStatus(new ForbiddenException('Caller is not permitted to approve runs'), HttpStatus.FORBIDDEN);
    }

    const existing = await this.find(runId, access);
    if (!existing) {
      throw withStatus(new NotFoundException(`Run "${runId}" does not exist`), HttpStatus.NOT_FOUND);
    }
    if (existing.status !== 'waiting_approval' || !existing.approval || !existing.continuation) {
      throw withStatus(new ConflictException(`Run "${runId}" is not waiting for approval`), HttpStatus.CONFLICT);
    }
    if (existing.approval.id !== approvalId) {
      throw withStatus(new ConflictException('Approval ID is invalid or already decided'), HttpStatus.CONFLICT);
    }

    const agent = this.agents.get(existing.agent);
    if (!agent) {
      throw withStatus(new ConflictException(`Agent "${existing.agent}" is no longer registered`), HttpStatus.CONFLICT);
    }
    if (access?.agents && !access.agents.includes(agent.name)) {
      throw withStatus(new ForbiddenException(`Agent "${agent.name}" is unavailable to this caller`), HttpStatus.FORBIDDEN);
    }

    const claimed = await this.approvalService.claimApprovalDecision({
      runId,
      approvalId,
      approved,
      existing,
      currentAgent: agent,
      workerId: this.leaseService.getWorkerId(),
      leaseExpiresAt: this.leaseService.nextLeaseExpiresAt(),
      options,
    });

    try {
      await this.hookRegistry.emit('beforeApprovalResume', {
        runId,
        agent: agent.name,
        approvalId,
        approved,
        policy: claimed.policy,
        pinnedDigest: claimed.pinnedDigest,
        currentDigest: claimed.currentDigest,
        drift: claimed.drift,
      });

      this.telemetry?.notifyApprovalClaimed?.(runId);
      this.leaseService.startRunLease(runId, id => {
        void this.schedulerService.cancelByRunId(id);
      });
      this.subscriptionService.notifySubscribers(runId, {
        event: 'step',
        data: { sequence: claimed.updated.steps.length, step: claimed.approvalStep },
      });
      this.subscriptionService.notifySubscribers(runId, { event: 'status', data: { status: 'queued' } });

      await this.schedulerService.enqueueJob({
        runId,
        kind: 'resume',
        agent: agent.name,
        input: existing.input,
        threadId: existing.threadId,
        checkpointId: claimed.continuation.checkpointId,
        threadEnabled: claimed.continuation.threadEnabled,
        access,
        approved,
        approvalId,
      });

    } catch (error) {
      const jobId = `${runId}:resume:${approvalId}`;
      const job = await this.schedulerService.getJobStore().get(jobId);
      if (!job) {
        this.leaseService.stopRunLease(runId);
        await this.trace.updateRun(runId, record => {
          if (record.status !== 'queued' || record.resumeAudit?.at(-1)?.approvalId !== approvalId) return;
          record.status = 'waiting_approval';
          record.approval = existing.approval;
          record.resumeAudit = existing.resumeAudit;
          record.steps = record.steps.filter(step => !(step.type === 'approval' && (step.output as { approvalId?: string })?.approvalId === approvalId));
          delete record.workerId;
          delete record.leaseExpiresAt;
        });
        throw error;
      }
    }
    return toRunSummary(claimed.updated);
  }

  async subscribe(
    runId: string,
    after: number,
    access: AgentRunAccess | undefined,
    listener: (event: RunSubscriptionEvent) => void,
  ): Promise<() => void> {
    const run = await this.find(runId, access);
    if (!run) {
      throw withStatus(new NotFoundException(`Run "${runId}" does not exist`), HttpStatus.NOT_FOUND);
    }

    return this.subscriptionService.subscribe({
      run,
      after,
      access,
      workerId: this.leaseService.getWorkerId(),
      findRun: (id, acc) => this.find(id, acc),
      isLocallyActive: id => this.leaseService.isLocallyActive(id),
      listener,
    });
  }

  async *runStream(
    agentName: string,
    input: unknown,
    threadId?: string,
    access?: AgentRunAccess,
    signal?: AbortSignal,
  ): AsyncIterable<RuntimeEvent> {
    const queue: RuntimeEvent[] = [];
    let resolveNext: (() => void) | null = null;
    let finished = false;
    let error: unknown = null;

    const emit = (event: RuntimeEvent) => {
      queue.push(event);
      if (resolveNext) {
        resolveNext();
        resolveNext = null;
      }
    };

    const task = this.run(agentName, input, emit, threadId, access, signal)
      .then(() => {
        finished = true;
        if (resolveNext) {
          resolveNext();
          resolveNext = null;
        }
      })
      .catch((err) => {
        error = err;
        finished = true;
        if (resolveNext) {
          resolveNext();
          resolveNext = null;
        }
      });

    while (!finished || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          resolveNext = resolve;
        });
      }
      while (queue.length > 0) {
        yield queue.shift()!;
      }
    }

    await task;
    if (error) {
      throw error;
    }
  }

  getGraph(mode: AgentLoopMode = 'react', graphExtension?: AgentGraphExtension): {
    nodes: Array<{ id: string; name: string }>;
    edges: Array<{ source: string; target: string; conditional: boolean }>;
  } {
    const drawable = (mode === 'react' && !graphExtension ? defaultAgentGraph : createAgentGraph({ mode, graphExtension })).getGraph();
    const nodes = Object.keys(drawable.nodes).map((id) => ({
      id,
      name: drawable.nodes[id]?.name || id,
    }));
    const edges = drawable.edges.map((e) => ({
      source: e.source,
      target: e.target,
      conditional: Boolean(e.conditional),
    }));
    return { nodes, edges };
  }

  onModuleDestroy(): void {
    this.billingService.dispose();
    this.schedulerService.dispose();
    this.subscriptionService.dispose();
    this.leaseService.dispose();
  }

  private async executeBackgroundJob(job: BackgroundJobRecord, signal: AbortSignal): Promise<void> {
    const claimVersion = typeof job.version === 'number' && job.version > 0 ? job.version : Math.max(1, job.attempts);
    let admissionReservation: QuotaReservation | undefined;
    let waitingLease: { signal: AbortSignal; stop: () => void } | undefined;
    const stopWaiting = () => waitingLease?.stop();
    try {
      if (job.kind === 'resume') {
        const started = await this.markRunning(job.runId, true, { jobId: job.jobId, version: claimVersion });
        if (!started || !started.continuation) {
          return;
        }
        const ownership: RunOwnership = {
          workerId: started.workerId ?? this.leaseService.getWorkerId(),
          fencingToken: started.fencingToken ?? 1,
        };
        const currentAgent = this.agents.get(started.agent);
        if (!currentAgent) {
          throw withStatus(new ConflictException(`Agent "${started.agent}" is no longer registered`), HttpStatus.CONFLICT);
        }
        const policy = (started.resumeAudit?.at(-1)?.policy as ApprovalResumePolicy | undefined)
          ?? resolveApprovalResumePolicy(this.config);
        const compatibility = validateApprovalResumeCompatibility({
          snapshot: started.continuation.definitionSnapshot ?? started.definitionSnapshot,
          currentAgent, currentSnapshot: this.approvalService.captureSnapshot(currentAgent),
          pendingToolCalls: started.continuation.toolCalls ?? [], pendingIndex: started.continuation.pendingIndex ?? 0,
          policy, validateInput: (name, schema, input) => this.executor.validateInput(name, schema, input),
          resolveCapability: (name, permissions) => this.executor.resolveCapability(name, permissions),
        });
        if (!compatibility.compatible) throw new ConflictException(compatibility.message);
        const effectiveAgent = compatibility.effectiveAgent;
        await this.resumeFromContinuation(
          effectiveAgent,
          started,
          started.continuation,
          Boolean(job.approved),
          signal,
          ownership,
        );
        return;
      }

      const agent = this.agents.get(job.agent);
      if (!agent) {
        throw withStatus(new NotFoundException(`Agent "${job.agent}" is not registered`), HttpStatus.NOT_FOUND);
      }
      const started = await this.markRunning(job.runId, true, { jobId: job.jobId, version: claimVersion });
      if (!started) {
        return;
      }
      const ownership: RunOwnership = {
        workerId: started.workerId ?? this.leaseService.getWorkerId(),
        fencingToken: started.fencingToken ?? 1,
      };
      // 等待前序轮次时仍在共享记录保留凭据。仅当前所有者可在实际执行前取走。
      const pending = started.admissionReservation;
      if (pending && (pending.expiresAt ?? Infinity) > Date.now()) {
        waitingLease = await this.quotaService?.maintainReservation(pending);
        signal.addEventListener('abort', stopWaiting, { once: true });
        signal.throwIfAborted();
      }
      const takeAdmission = async () => {
        if (!pending) return undefined;
        signal.throwIfAborted();
        waitingLease?.signal.throwIfAborted();
        await this.trace.updateRun(job.runId, record => {
          if (!isOwnedBy(record, ownership) || record.status !== 'running'
            || record.admissionReservation?.id !== pending.id) {
            throw new LeaseLostError(job.runId, ownership.workerId, ownership.fencingToken);
          }
          delete record.admissionReservation;
        });
        signal.removeEventListener('abort', stopWaiting);
        admissionReservation = pending;
        delete started.admissionReservation;
        return pending;
      };
      if (started.executionCheckpoint) {
        const task = async () => this.resumeFromExecutionCheckpoint(
          agent,
          started,
          started.executionCheckpoint!,
          signal,
          ownership,
          await takeAdmission(),
        );
        if (started.executionCheckpoint.threadEnabled && started.executionCheckpoint.checkpointId && typeof this.checkpointService?.runTurn === 'function') {
          await this.checkpointService.runTurn(started.executionCheckpoint.checkpointId, task);
        } else {
          await task();
        }
        return;
      }

      const budget = this.createDelegationBudget(agent, job.access);
      const quotaAccess = this.extractQuotaAccess(job.access);
      const task = async () => this.executeRun(
        agent,
        started,
        budget,
        [job.agent],
        undefined,
        signal,
        job.access?.ragFilter,
        quotaAccess,
        undefined,
        job.access?.agents,
        ownership,
        await takeAdmission(),
        job.access,
        job.runOptions,
      );
      if (job.threadEnabled && job.checkpointId && typeof this.checkpointService?.runTurn === 'function') {
        await this.checkpointService.runTurn(job.checkpointId, task);
      } else {
        await task();
      }
    } finally {
      signal.removeEventListener('abort', stopWaiting);
      stopWaiting();
      if (admissionReservation && !admissionReservation.settled) {
        await this.quotaService?.settleReservation(admissionReservation, {}).catch(() => undefined);
      }
      this.subscriptionService.ensureSubscribersPolling(job.runId);
    }
  }

  private async handleDeadLetterJob(job: BackgroundJobRecord): Promise<void> {
    if (typeof this.trace?.updateRun !== 'function') {
      return;
    }
    let reservedQuota: ReservedQuotaDelta | null = null;
    const updated = await this.trace.updateRun(job.runId, (record) => {
      const status = record.status ?? 'running';
      if (TERMINAL_STATUSES.has(status) || status === 'waiting_approval') {
        return;
      }
      reservedQuota = this.billingService.reserveUnbilledQuotaDelta(record);
      record.status = 'interrupted';
      record.failure = {
        code: 'RUN_DEAD_LETTERED',
        message: job.lastError?.message ?? 'Background job moved to dead-letter queue',
      };
      delete record.leaseExpiresAt;
      delete record.continuation;
      delete record.executionCheckpoint;
    }).catch(() => null);
    if (updated) {
      await this.billingService.flushReservedQuotaDelta(updated, reservedQuota);
      this.subscriptionService.notifySubscribers(job.runId, {
        event: 'status',
        data: { status: updated.status, ...(updated.failure ? { failure: updated.failure } : {}) },
      });
      this.subscriptionService.notifySubscribers(job.runId, {
        event: 'done',
        data: { success: true, data: toPublicRunDetail(updated) },
      });
    }
  }

  private async markRunning(
    runId: string,
    allowReclaim = false,
    jobClaim?: { jobId: string; version: number },
  ): Promise<TraceRun | null> {
    const workerId = this.leaseService.getWorkerId();
    const leaseExpiresAt = this.leaseService.nextLeaseExpiresAt();
    let claimed = false;
    let assignedFencing = 0;
    const updated = await this.trace.updateRun(runId, (record) => {
      claimed = false;
      if (TERMINAL_STATUSES.has(record.status ?? 'running') && record.status !== 'interrupted' && record.status !== 'failed') {
        return;
      }
      if (
        jobClaim
        && record.lastJobId === jobClaim.jobId
        && typeof record.lastJobVersion === 'number'
        && jobClaim.version < record.lastJobVersion
      ) {
        return;
      }
      const leaseMs = record.leaseExpiresAt ? Date.parse(record.leaseExpiresAt) : Number.NaN;
      const leaseExpired = !Number.isFinite(leaseMs) || leaseMs <= Date.now();
      const canClaimQueued = record.status === 'queued' && (!record.workerId || record.workerId === workerId || allowReclaim || leaseExpired);
      const canReclaimRunning = allowReclaim && record.status === 'running' && (record.workerId === workerId || leaseExpired);
      const canReclaimInterrupted = allowReclaim && (record.status === 'interrupted' || record.status === 'failed');
      if (canClaimQueued || canReclaimRunning || canReclaimInterrupted) {
        const nextFencing = (record.fencingToken ?? 0) + 1;
        record.status = 'running';
        record.workerId = workerId;
        record.fencingToken = nextFencing;
        if (jobClaim) {
          record.lastJobId = jobClaim.jobId;
          record.lastJobVersion = jobClaim.version;
        }
        record.leaseExpiresAt = leaseExpiresAt;
        delete record.failure;
        assignedFencing = nextFencing;
        claimed = true;
      }
    });
    if (!claimed || updated.status !== 'running') {
      return null;
    }
    this.leaseService.startRunLease(runId, id => {
      void this.schedulerService.cancelByRunId(id);
    }, undefined, { fencingToken: assignedFencing });
    this.subscriptionService.notifySubscribers(runId, { event: 'status', data: { status: 'running' } });
    return updated;
  }

  private extractQuotaAccess(access?: AgentRunAccess): {
    keyId?: string;
    userId?: string;
    accessQuota?: QuotaLimits;
  } | undefined {
    const hasQuotaAccess = Boolean(
      access && (access.keyId !== undefined || access.userId !== undefined || access.quota !== undefined),
    );
    return hasQuotaAccess
      ? { keyId: access!.keyId, userId: access!.userId, accessQuota: access!.quota }
      : undefined;
  }

  private prepareAgentAccess(
    agentName: string,
    requestedThreadId?: string,
    access?: AgentRunAccess,
  ): { agent: AgentDefinition; threadId: string } {
    const agent = this.agents.get(agentName);
    if (!agent) {
      throw withStatus(new NotFoundException(`Agent "${agentName}" is not registered`), HttpStatus.NOT_FOUND);
    }
    if (agent.delegationOnly || (access?.agents && !access.agents.includes(agentName))) {
      throw withStatus(new ForbiddenException(`Agent "${agentName}" cannot be run directly by this caller`), HttpStatus.FORBIDDEN);
    }

    const threadId = this.threadService.ensureThread(requestedThreadId);
    if (access?.scope === undefined && this.threadService.isThreadEnabled()) {
      if (isScopedCheckpointKey(threadId)) {
        throw new BadRequestException('Invalid threadId');
      }
    }
    return { agent, threadId };
  }

  private createDelegationBudget(agent: AgentDefinition, access?: AgentRunAccess): DelegationBudget | undefined {
    if (!agent.delegates?.length) {
      return undefined;
    }
    return {
      remainingModelCalls: this.delegationLimit('maxModelCalls', resolveMaxIterations(this.config) + 10, 1),
      maxDepth: this.delegationLimit('maxDepth', 2, 0),
      remainingChildRuns: this.delegationLimit('maxChildRuns', 4, 0),
      allowedAgents: access?.agents?.slice(),
    };
  }

  private computeCheckpointId(scope: string | undefined, threadId: string): string {
    return computeScopedCheckpointId(scope, threadId);
  }

  private canAccessRun(run: TraceRun, access: AgentRunAccess): boolean {
    if (run.scope !== access.scope) {
      return false;
    }
    if (access.agents && !access.agents.includes(run.agent)) {
      return false;
    }
    return true;
  }

  private async markRunPendingRetry(runId: string): Promise<void> {
    this.leaseService.stopRunLease(runId);
    if (typeof this.trace?.updateRun !== 'function') {
      return;
    }
    await this.trace.updateRun(runId, (record) => {
      if (TERMINAL_STATUSES.has(record.status ?? 'running')) {
        return;
      }
      record.status = 'queued';
      delete record.leaseExpiresAt;
    }).catch(() => undefined);
  }

  private async finalizeRunError(
    runId: string,
    error: unknown,
    signal: AbortSignal,
    emit?: (event: RuntimeEvent) => void | Promise<void>,
    ownership?: RunOwnership,
  ): Promise<void> {
    if (isLeaseLostError(error, signal)) {
      return;
    }
    if (typeof this.trace?.updateRun !== 'function') {
      return;
    }
    if (isAbortError(error, signal)) {
      let transitioned = false;
      let ownershipLost = false;
      let reservedQuota: ReservedQuotaDelta | null = null;
      const cancelled = await this.trace.updateRun(runId, (record) => {
        if (!isOwnedBy(record, ownership)) {
          ownershipLost = true;
          return;
        }
        reservedQuota = this.billingService.reserveUnbilledQuotaDelta(record);
        if (TERMINAL_STATUSES.has(record.status ?? 'running')) {
          return;
        }
        record.status = 'cancelled';
        delete record.approval;
        delete record.continuation;
        delete record.executionCheckpoint;
        delete record.leaseExpiresAt;
        transitioned = true;
      });
      if (ownershipLost) {
        return;
      }
      await this.billingService.flushReservedQuotaDelta(cancelled, reservedQuota);
      if (transitioned) {
        await Promise.resolve(emit?.({ type: 'status', status: 'cancelled' })).catch(() => undefined);
        this.subscriptionService.notifySubscribers(runId, { event: 'status', data: { status: 'cancelled' } });
        this.subscriptionService.notifySubscribers(runId, { event: 'done', data: { success: true, data: toPublicRunDetail(cancelled) } });
      }
      return;
    }

    const failure: RunFailure = error instanceof TaskCostLimitExceededError
      ? { code: 'TASK_COST_LIMIT_EXCEEDED', message: error.message }
      : error instanceof BudgetNearLimitException
        ? { code: 'BUDGET_NEAR_LIMIT', message: error.message }
        : error instanceof ForbiddenException
          ? { code: 'FORBIDDEN', message: error.message }
          : isQuotaExceededError(error)
            ? { code: error.code ?? 'QUOTA_EXCEEDED', message: error.message }
            : { code: 'MODEL_FAILED', message: 'Agent execution failed' };
    let transitionedToFailed = false;
    let ownershipLost = false;
    let reservedQuota: ReservedQuotaDelta | null = null;
    const updated = await this.trace.updateRun(runId, (record) => {
      if (!isOwnedBy(record, ownership)) {
        ownershipLost = true;
        return;
      }
      reservedQuota = this.billingService.reserveUnbilledQuotaDelta(record);
      if (TERMINAL_STATUSES.has(record.status ?? 'running')) {
        return;
      }
      record.status = 'failed';
      record.failure = failure;
      delete record.approval;
      delete record.continuation;
      delete record.executionCheckpoint;
      delete record.leaseExpiresAt;
      transitionedToFailed = true;
    });
    if (ownershipLost) {
      return;
    }
    await this.billingService.flushReservedQuotaDelta(updated, reservedQuota);
    if (transitionedToFailed) {
      await Promise.resolve(emit?.({ type: 'status', status: 'failed', failure })).catch(() => undefined);
      this.subscriptionService.notifySubscribers(runId, { event: 'status', data: { status: 'failed', failure } });
      this.subscriptionService.notifySubscribers(runId, { event: 'done', data: { success: true, data: toPublicRunDetail(updated) } });
    } else if (updated.status === 'cancelled') {
      this.subscriptionService.notifySubscribers(runId, { event: 'status', data: { status: 'cancelled' } });
      this.subscriptionService.notifySubscribers(runId, { event: 'done', data: { success: true, data: toPublicRunDetail(updated) } });
    }
  }

  private async executeRun(
    agent: AgentDefinition,
    run: TraceRun,
    budget: DelegationBudget | undefined,
    ancestry: string[],
    emit?: (event: RuntimeEvent) => void | Promise<void>,
    signal?: AbortSignal,
    accessRagFilter?: RagFilter | readonly RagFilter[],
    quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits },
    parentOtel?: { context?: OtelTraceContext; parentSpanId?: string },
    allowedAgents?: readonly string[],
    ownership?: RunOwnership,
    admissionReservation?: QuotaReservation,
    access?: AgentRunAccess,
    runOptions?: AgentRunRuntimeOptions,
    sharedTaskCostBudget?: TaskCostBudgetTracker,
  ): Promise<RunResult> {
    const { input, threadId } = run;
    const agentName = agent.name;
    const isDelegated = Boolean(run.parentRunId);
    const threadEnabled = !isDelegated && this.threadService.isThreadEnabled();
    const otelContext = this.telemetry?.startRunContext({
      runId: run.runId,
      agent: agentName,
      threadId,
      scope: run.scope,
      parentContext: parentOtel?.context,
      parentSpanId: parentOtel?.parentSpanId,
      delegationDepth: run.delegationDepth,
    });

    const normalizedInput = await normalizeAgentInput(input);
    const guardrailRejection = await this.handleGuardrail(run, emit, normalizedInput.plainText, otelContext);
    if (guardrailRejection) {
      this.telemetry?.finishRunContext(otelContext, {
        status: 'succeeded',
        inputPreview: normalizedInput.plainText,
        outputPreview: guardrailRejection.output,
        delegationDepth: run.delegationDepth,
      });
      if (typeof this.trace.updateRun === 'function') {
        const done = await this.trace.updateRun(run.runId, (record) => {
          if (record.status === 'cancelled') {
            return;
          }
          record.status = 'succeeded';
          delete record.continuation;
          delete record.approval;
          delete record.leaseExpiresAt;
        });
        this.leaseService.stopRunLease(run.runId);
        this.subscriptionService.notifySubscribers(run.runId, { event: 'status', data: { status: done.status ?? 'succeeded' } });
        this.subscriptionService.notifySubscribers(run.runId, { event: 'done', data: { success: true, data: toPublicRunDetail(done) } });
      }
      return { ...guardrailRejection, status: 'succeeded' };
    }

    const checkpointId = this.computeCheckpointId(run.scope, threadId);
    const { checkpoint, contextMessages } = await this.loadHistoricalContext(
      threadEnabled,
      checkpointId,
      run.scope,
      allowedAgents,
    );

    let userMessageContent: LlmUserContent = normalizedInput.content;
    let userPlainText = normalizedInput.plainText;
    let userCheckpointText = normalizedInput.checkpointText;
    if (typeof this.guardrail?.inspectInput === 'function') {
      if (typeof userMessageContent === 'string') {
        const inspectedInput = this.guardrail.inspectInput(userMessageContent);
        if (inspectedInput.safe && inspectedInput.redacted) {
          userMessageContent = inspectedInput.value;
          userPlainText = inspectedInput.value;
          userCheckpointText = inspectedInput.value;
        }
      } else {
        userMessageContent = mapTextParts(userMessageContent, (text) => {
          const inspected = this.guardrail.inspectInput(text);
          return inspected.safe && inspected.redacted ? inspected.value : text;
        });
        const inspectedPlain = this.guardrail.inspectInput(userPlainText);
        if (inspectedPlain.safe && inspectedPlain.redacted) {
          userPlainText = inspectedPlain.value;
        }
        userCheckpointText = summarizeContentForCheckpoint(userMessageContent);
      }
    }

    const memoryMessages: LlmMessage[] = [];
    const effectiveUserId = quotaAccess?.userId;
    if (!isDelegated && effectiveUserId && this.longTermMemory?.shouldInjectInSystemPrompt()) {
      const relevantFacts = await this.longTermMemory
        .retrieveRelevantFacts(run.scope, effectiveUserId, userPlainText)
        .catch(() => []);
      const memorySystemMsg = this.longTermMemory.buildMemorySystemMessage(relevantFacts);
      if (memorySystemMsg) {
        memoryMessages.push(memorySystemMsg);
      }
    }

    const retrieveTool = resolveRagOptions(this.config).tool.name || 'retrieve';
    const citationInstructions = '使用知识库片段作为依据时，在对应的正文陈述后原样插入该片段的 citation 标记。只引用本轮检索且用于回答的证据。';
    const promptParts: string[] = [];
    if (agent.prompt) promptParts.push(agent.prompt);
    if (agent.tools.includes(retrieveTool)) promptParts.push(citationInstructions);
    if (agent.outputSchema) promptParts.push(buildStructuredOutputInstruction(agent.outputSchema));
    const prompt = promptParts.length ? promptParts.join('\n\n') : undefined;
    const messages = this.buildInitialMessages(
      prompt,
      [...memoryMessages, ...contextMessages],
      userMessageContent,
    );
    const maxIterations = resolveMaxIterations(this.config);

    const quotaLimitsForTask = this.quotaService
      ? (await this.quotaService.getQuotaStatus({
        scope: run.scope,
        keyId: quotaAccess?.keyId,
        userId: quotaAccess?.userId,
        agent: agentName,
        accessQuota: quotaAccess?.accessQuota,
      }).catch(() => undefined))?.limits
      : quotaAccess?.accessQuota;

    const taskCostBudget = sharedTaskCostBudget ?? TaskCostBudgetTracker.createEffective({
      config: this.config,
      quotaLimits: quotaLimitsForTask,
      agentLimits: {
        maxCostPerTask: agent.maxCostPerTask,
        maxCostPerRun: agent.maxCostPerRun,
        maxTokensPerTask: agent.maxTokensPerTask,
        maxTokensPerRun: agent.maxTokensPerRun,
      },
      requestLimits: {
        maxCost: runOptions?.maxCost,
        maxTokens: runOptions?.maxTokens,
      },
    });

    return this.runGraphLifecycle({
      agent,
      run,
      steps: [...run.steps],
      initialState: {
        messages,
        iteration: 0,
        maxIterations,
        steps: [],
      },
      startFromExecute: false,
      budget,
      ancestry,
      threadEnabled,
      checkpointId,
      checkpoint,
      checkpointUpdatedAt: checkpoint?.updatedAt ?? 0,
      userInputText: userCheckpointText,
      userPlainText,
      retrieveTool,
      accessRagFilter,
      quotaAccess,
      allowedAgents,
      otelContext,
      emit,
      signal,
      ownership,
      admissionReservation,
      access,
      taskType: runOptions?.taskType ?? agent.taskType,
      cacheBypass: runOptions?.cacheBypass,
      taskCostBudget,
    });
  }

  private async resumeFromExecutionCheckpoint(
    agent: AgentDefinition,
    run: TraceRun,
    execCp: RunExecutionCheckpoint,
    signal: AbortSignal | undefined,
    ownership: RunOwnership,
    admissionReservation?: QuotaReservation,
  ): Promise<RunResult> {
    const retrieveTool = resolveRagOptions(this.config).tool.name || 'retrieve';
    const budget: DelegationBudget | undefined = execCp.budget
      ? {
        remainingModelCalls: execCp.budget.remainingModelCalls,
        maxDepth: execCp.budget.maxDepth,
        remainingChildRuns: execCp.budget.remainingChildRuns,
        ...(execCp.budget.allowedAgents ? { allowedAgents: [...execCp.budget.allowedAgents] } : {}),
      }
      : undefined;
    const ancestry = execCp.ancestry?.length ? [...execCp.ancestry] : [agent.name];
    const otelContext = this.telemetry?.startRunContext({
      runId: run.runId,
      agent: agent.name,
      threadId: run.threadId,
      scope: run.scope,
      delegationDepth: run.delegationDepth,
      ...(execCp.otel ? { resumeFrom: execCp.otel } : {}),
    });
    const resumedInputText = execCp.userInputText ?? this.normalizeInputText(run.input);
    const resumedPlainText = execCp.userPlainText ?? resumedInputText;
    const threadEnabled = Boolean(execCp.threadEnabled);
    const checkpointId = execCp.checkpointId ?? this.computeCheckpointId(run.scope, run.threadId);
    const checkpoint = threadEnabled && typeof this.checkpointService?.load === 'function'
      ? await this.checkpointService.load(checkpointId).catch(() => null)
      : null;

    return this.runGraphLifecycle({
      agent,
      run,
      steps: [...run.steps],
      initialState: {
        messages: execCp.messages,
        iteration: execCp.iteration,
        maxIterations: execCp.maxIterations,
        ...(execCp.toolCalls ? { toolCalls: execCp.toolCalls } : {}),
        executionResults: execCp.executionResults ?? [],
        resumeIndex: execCp.resumeIndex ?? 0,
        taskPlan: execCp.taskPlan ?? [],
        taskIndex: execCp.taskIndex ?? 0,
        previousDraft: execCp.previousDraft,
        reflectionRevisions: execCp.reflectionRevisions ?? 0,
        finalAnswer: execCp.finalAnswer,
        structuredOutput: execCp.structuredOutput,
        outputRepairRetries: execCp.outputRepairRetries ?? 0,
        outputValidationDone: Boolean(execCp.outputValidationDone),
        outputValidationError: execCp.outputValidationError,
        isMaxIterationError: Boolean(execCp.isMaxIterationError),
        custom: execCp.custom ?? {},
        steps: [],
      },
      startFromExecute: execCp.nextNode === 'execute',
      startNode: execCp.nextNode,
      budget,
      ancestry,
      threadEnabled,
      checkpointId,
      checkpoint,
      checkpointUpdatedAt: execCp.checkpointUpdatedAt ?? (checkpoint?.updatedAt ?? 0),
      userInputText: resumedInputText,
      userPlainText: resumedPlainText,
      retrieveTool,
      accessRagFilter: execCp.ragFilter,
      quotaAccess: execCp.quotaAccess,
      otelContext,
      emit: undefined,
      signal,
      ownership,
      admissionReservation,
      taskType: execCp.taskType ?? agent.taskType,
      taskCostBudget: TaskCostBudgetTracker.fromSnapshot(execCp.taskCostBudget),
    });
  }

  private async resumeFromContinuation(
    agent: AgentDefinition,
    run: TraceRun,
    continuation: RunContinuation,
    approved: boolean,
    signal?: AbortSignal,
    ownership?: RunOwnership,
  ): Promise<RunResult> {
    const retrieveTool = resolveRagOptions(this.config).tool.name || 'retrieve';
    const budget: DelegationBudget | undefined = continuation.budget
      ? { ...continuation.budget }
      : undefined;
    const ancestry = continuation.ancestry?.length ? [...continuation.ancestry] : [agent.name];

    const otelContext = this.telemetry?.startRunContext({
      runId: run.runId,
      agent: agent.name,
      threadId: run.threadId,
      scope: run.scope,
      delegationDepth: run.delegationDepth,
      ...(continuation.otel ? { resumeFrom: continuation.otel } : {}),
    });
    const resumedInputText = continuation.userInputText ?? this.normalizeInputText(run.input);
    const resumedPlainText = continuation.userPlainText ?? resumedInputText;

    return this.runGraphLifecycle({
      agent,
      run,
      steps: [...run.steps],
      initialState: {
        messages: continuation.messages,
        iteration: continuation.iteration,
        maxIterations: continuation.maxIterations,
        toolCalls: continuation.toolCalls,
        executionResults: continuation.executionResults,
        resumeIndex: continuation.pendingIndex,
        approvedCallId: approved ? continuation.pendingCallId : undefined,
        rejectedCallId: approved ? undefined : continuation.pendingCallId,
        taskPlan: continuation.taskPlan ?? [],
        taskIndex: continuation.taskIndex ?? 0,
        previousDraft: continuation.previousDraft,
        reflectionRevisions: continuation.reflectionRevisions ?? 0,
        steps: [],
      },
      startFromExecute: true,
      budget,
      ancestry,
      threadEnabled: Boolean(continuation.threadEnabled),
      checkpointId: continuation.checkpointId ?? this.computeCheckpointId(run.scope, run.threadId),
      checkpoint: null,
      checkpointUpdatedAt: continuation.checkpointUpdatedAt ?? 0,
      userInputText: resumedInputText,
      userPlainText: resumedPlainText,
      retrieveTool,
      accessRagFilter: continuation.ragFilter,
      quotaAccess: continuation.quotaAccess,
      otelContext,
      emit: undefined,
      signal,
      ownership,
      taskType: continuation.taskType ?? agent.taskType,
      taskCostBudget: TaskCostBudgetTracker.fromSnapshot(continuation.taskCostBudget),
    });
  }

  private async persistExecutionCheckpoint(
    runId: string,
    ownership: RunOwnership | undefined,
    snapshot: GraphNodeCheckpoint,
    meta: {
      budget?: DelegationBudget;
      ancestry: string[];
      checkpointId: string;
      checkpointUpdatedAt: number;
      threadEnabled: boolean;
      userInputText: string;
      userPlainText: string;
      quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits };
      ragFilter?: RagFilter | RagFilter[];
      otelContext?: OtelTraceContext;
      taskCostBudget?: TaskCostBudgetTracker;
      taskType?: RoutingTaskType;
    },
  ): Promise<void> {
    if (typeof this.trace?.updateRun !== 'function') {
      return;
    }
    const execCheckpoint: RunExecutionCheckpoint = {
      nextNode: snapshot.nextNode,
      iteration: snapshot.iteration,
      maxIterations: snapshot.maxIterations,
      messages: snapshot.messages,
      ...(snapshot.toolCalls ? {
        toolCalls: snapshot.toolCalls.map(call => ({
          id: call.id,
          ...(call.stableCallId ? { stableCallId: call.stableCallId } : {}),
          name: call.name,
          args: call.args,
        })),
      } : {}),
      executionResults: snapshot.executionResults,
      resumeIndex: snapshot.resumeIndex,
      taskPlan: snapshot.taskPlan,
      taskIndex: snapshot.taskIndex,
      ...(snapshot.previousDraft !== undefined ? { previousDraft: snapshot.previousDraft } : {}),
      reflectionRevisions: snapshot.reflectionRevisions,
      ...(snapshot.finalAnswer !== undefined ? { finalAnswer: snapshot.finalAnswer } : {}),
      ...(snapshot.structuredOutput !== undefined ? { structuredOutput: snapshot.structuredOutput } : {}),
      outputRepairRetries: snapshot.outputRepairRetries,
      outputValidationDone: snapshot.outputValidationDone,
      ...(snapshot.outputValidationError ? { outputValidationError: snapshot.outputValidationError } : {}),
      isMaxIterationError: snapshot.isMaxIterationError,
      custom: snapshot.custom,
      ...(meta.budget ? {
        budget: {
          remainingModelCalls: meta.budget.remainingModelCalls,
          maxDepth: meta.budget.maxDepth,
          remainingChildRuns: meta.budget.remainingChildRuns,
          ...(meta.budget.allowedAgents ? { allowedAgents: [...meta.budget.allowedAgents] } : {}),
        },
      } : {}),
      ancestry: [...meta.ancestry],
      checkpointId: meta.checkpointId,
      checkpointUpdatedAt: meta.checkpointUpdatedAt,
      threadEnabled: meta.threadEnabled,
      userInputText: meta.userInputText,
      userPlainText: meta.userPlainText,
      ...(meta.quotaAccess ? { quotaAccess: { ...meta.quotaAccess } } : {}),
      ...(meta.ragFilter ? { ragFilter: meta.ragFilter } : {}),
      ...(meta.taskCostBudget ? { taskCostBudget: meta.taskCostBudget.toSnapshot() } : {}),
      ...(meta.taskType ? { taskType: meta.taskType } : {}),
      ...(meta.otelContext ? {
        otel: {
          traceId: meta.otelContext.traceId,
          rootSpanId: meta.otelContext.resumed && meta.otelContext.parentSpanId ? meta.otelContext.parentSpanId : meta.otelContext.spanId,
          sampled: meta.otelContext.sampled,
          startedAtMs: meta.otelContext.startedAtMs,
        },
      } : {}),
      updatedAt: new Date().toISOString(),
    };

    let ownershipLost = false;
    await this.trace.updateRun(runId, (record) => {
      if (!isOwnedBy(record, ownership) || TERMINAL_STATUSES.has(record.status ?? 'running') || record.status === 'waiting_approval') {
        ownershipLost = true;
        return;
      }
      record.executionCheckpoint = execCheckpoint;
    });
    if (ownershipLost) {
      throw new LeaseLostError(runId, ownership?.workerId, ownership?.fencingToken);
    }
  }

  private async runGraphLifecycle(params: {
    agent: AgentDefinition;
    run: TraceRun;
    steps: Step[];
    initialState: Record<string, unknown>;
    startFromExecute: boolean;
    startNode?: string;
    budget: DelegationBudget | undefined;
    ancestry: string[];
    threadEnabled: boolean;
    checkpointId: string;
    checkpoint: ThreadCheckpoint | null;
    checkpointUpdatedAt: number;
    userInputText: string;
    userPlainText: string;
    retrieveTool: string;
    accessRagFilter?: RagFilter | readonly RagFilter[];
    quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits };
    allowedAgents?: readonly string[];
    otelContext?: OtelTraceContext;
    emit?: (event: RuntimeEvent) => void | Promise<void>;
    signal?: AbortSignal;
    ownership?: RunOwnership;
    admissionReservation?: QuotaReservation;
    access?: AgentRunAccess;
    taskType?: RoutingTaskType;
    cacheBypass?: boolean;
    taskCostBudget?: TaskCostBudgetTracker;
  }): Promise<RunResult> {
    const {
      agent, run, steps, initialState, startFromExecute, startNode, budget, ancestry,
      threadEnabled, checkpointId, checkpoint, checkpointUpdatedAt, userInputText, userPlainText,
      retrieveTool, accessRagFilter, quotaAccess, otelContext, emit, signal, ownership,
      access, taskType, cacheBypass, taskCostBudget,
    } = params;
    let openAdmissionReservation = params.admissionReservation;
    let lastRouting: RoutingDecision | undefined;
    let lastCache: CacheHitInfo | undefined;
    const budgetWarnings: BudgetAlert[] = taskCostBudget?.warnings ? [...taskCostBudget.warnings] : [];
    const agentName = agent.name;
    const isDelegated = Boolean(run.parentRunId);
    const inheritedRagFilters = normalizeRagFilters(accessRagFilter);
    const effectiveRagFilters = normalizeRagFilters([...inheritedRagFilters, agent.ragFilter]);
    const delegateSpanMeta = new Map<string, { spanId: string; startTimeMs: number }>();

    const structuredTools = this.adapter.adaptForAgent(
      agent.skills.filter(name => name !== DELEGATE_TOOL),
      agent.tools.filter(name => name !== DELEGATE_TOOL),
      { runId: run.runId, agent: agentName },
    );

    const targets = [...new Set(agent.delegates)].filter(name => !ancestry.includes(name)
      && (!budget?.allowedAgents || budget.allowedAgents.includes(name)));
    if (budget && budget.remainingChildRuns > 0 && targets.length && ancestry.length <= budget.maxDepth) {
      structuredTools.push(new AdaptedStructuredTool(
        DELEGATE_TOOL,
        'Delegate a text task to a declared sub-agent and wait for its result.',
        {
          type: 'object',
          properties: { agent: { type: 'string', enum: targets }, input: { type: 'string' } },
          required: ['agent', 'input'],
          additionalProperties: false,
        },
        args => this.delegate(agent, run, budget, ancestry, args, signal, effectiveRagFilters, otelContext, delegateSpanMeta, quotaAccess, access, taskCostBudget),
      ));
    }

    const bufferOutputForGuardrail = typeof this.guardrail?.requiresOutputBuffering === 'function'
      && this.guardrail.requiresOutputBuffering();
    let streamedFinalDelta = false;
    const onDelta = emit && !bufferOutputForGuardrail ? async (content: string) => {
      streamedFinalDelta = true;
      await emit({ type: 'delta', content });
    } : undefined;
    const resetDelta = emit && !bufferOutputForGuardrail ? async () => {
      streamedFinalDelta = false;
      await emit({ type: 'delta_reset' });
    } : undefined;

    const agentLlmOptions = {
      ...(agent.temperature !== undefined ? { temperature: agent.temperature } : {}),
      ...(agent.maxTokens !== undefined ? { maxTokens: agent.maxTokens } : {}),
      ...(agent.topP !== undefined ? { topP: agent.topP } : {}),
      ...(agent.timeoutMs !== undefined ? { timeoutMs: agent.timeoutMs } : {}),
      ...(agent.timeout !== undefined ? { timeout: agent.timeout } : {}),
    };

    const toolConcurrency = agent.toolConcurrency ?? resolveToolConcurrency(this.config);
    const graphExtension = this.resolveAgentGraphExtension(agent);
    const checkpointRagFilter = inheritedRagFilters.length === 1
      ? inheritedRagFilters[0]
      : (inheritedRagFilters.length > 1 ? inheritedRagFilters : undefined);

    const graph = createAgentGraph({
      planner: this.planner,
      executor: this.executor,
      allowed: { skills: agent.skills, tools: agent.tools },
      toolConcurrency,
      requiresApproval: (call) => {
        if (call.name === DELEGATE_TOOL) {
          return false;
        }
        return this.executor.willRequireApproval(call.name, call.args, agent, isDelegated);
      },
      runId: run.runId,
      agentName,
      agentModel: agent.model,
      agentFallbacks: agent.fallbacks,
      ...(Object.keys(agentLlmOptions).length ? { agentLlmOptions } : {}),
      ...(taskType ? { taskType } : {}),
      ...(agent.outputSchema ? { outputSchema: agent.outputSchema } : {}),
      ...(agent.maxOutputRetries !== undefined ? { maxOutputRetries: agent.maxOutputRetries } : {}),
      mode: agent.mode,
      maxReflectionRevisions: agent.maxReflectionRevisions,
      ...(graphExtension ? { graphExtension } : {}),
      signal,
      startFromExecute,
      ...(startNode && startNode !== '__end__' ? { startNode } : {}),
      onDelta,
      resetDelta,
      prepareModelInput: (messages, tools, _stage, modelKeyOverride) => {
        const policy = resolveContextBudgetOptions(this.config, agent, modelKeyOverride);
        if (!policy.enabled) {
          return { messages };
        }
        return fitMessagesToContextBudget(messages, tools, {
          maxContextTokens: policy.maxContextTokens,
          outputReserveTokens: policy.outputReserveTokens,
          maxToolResultTokens: policy.maxToolResultTokens,
        });
      },
      prepareForModel: (modelKey, resolved, messages, tools) => {
        const policy = resolveContextBudgetOptions(
          this.config,
          { model: modelKey, maxTokens: resolved.params.maxTokens ?? agent.maxTokens },
          modelKey,
        );
        const adapted = adaptInputForModel(messages, tools, {
          policy,
          capabilities: resolved.capabilities,
        });
        return {
          messages: adapted.messages,
          tools: adapted.tools,
          compacted: adapted.compacted,
          multimodalDegraded: adapted.multimodalDegraded,
          toolCallingDegraded: adapted.toolCallingDegraded,
          breakdown: adapted.breakdown,
        };
      },
      maintainModelBudget: reservation => this.quotaService?.maintainReservation(reservation),
      beforeTaskCostCheck: async (ctx) => {
        const needsQuotaStatus = Boolean(
          this.quotaService?.isEnabled({
            scope: run.scope,
            keyId: quotaAccess?.keyId,
            userId: quotaAccess?.userId,
            agent: agentName,
            accessQuota: quotaAccess?.accessQuota,
          }),
        );
        if (!taskCostBudget && !needsQuotaStatus) {
          return undefined;
        }
        const effectiveModel = ctx.model ?? agent.model;
        const pricing = resolveModelPricing(this.config, effectiveModel);
        let taskEval: ReturnType<TaskCostBudgetTracker['assertBeforeCall']> | undefined;
        if (taskCostBudget) {
          taskEval = taskCostBudget.assertBeforeCall({
            estimatedPromptTokens: ctx.estimatedPromptTokens,
            pricing,
            requestedMaxTokens: ctx.maxTokens ?? agent.maxTokens,
          });
        }
        let dailyUtil = 0;
        let dailySpent: number | undefined;
        let dailyLimit: number | undefined;
        if (needsQuotaStatus && this.quotaService) {
          const status = await this.quotaService.getQuotaStatus({
            scope: run.scope,
            keyId: quotaAccess?.keyId,
            userId: quotaAccess?.userId,
            agent: agentName,
            accessQuota: quotaAccess?.accessQuota,
          }).catch(() => undefined);
          if (status?.enabled) {
            const costLimit = status.limits.dailyCost;
            const tokenLimit = status.limits.dailyTokens;
            const costUsed = status.used.cost + (status.reserved?.cost ?? 0);
            const tokenUsed = status.used.tokens + (status.reserved?.tokens ?? 0);
            const costRatio = costLimit && costLimit > 0 ? costUsed / costLimit : 0;
            const tokenRatio = tokenLimit && tokenLimit > 0 ? tokenUsed / tokenLimit : 0;
            if (costRatio >= tokenRatio && costLimit) {
              dailyUtil = costRatio;
              dailySpent = costUsed;
              dailyLimit = costLimit;
            } else if (tokenLimit) {
              dailyUtil = tokenRatio;
              dailySpent = tokenUsed;
              dailyLimit = tokenLimit;
            }
          }
        }
        const taskUtil = taskEval?.utilization ?? 0;
        let budgetContext: RoutingBudgetContext | undefined;
        if (taskUtil > 0 || dailyUtil > 0) {
          const useTask = taskUtil >= dailyUtil && Boolean(taskEval);
          budgetContext = useTask
            ? {
              utilization: taskEval!.utilization,
              source: taskEval!.source,
              spent: taskEval!.spent,
              limit: taskEval!.limit,
              currency: taskEval!.currency,
              warningThresholdRatio: taskCostBudget?.warningRatio,
              action: taskCostBudget?.nearLimitAction,
            }
            : {
              utilization: dailyUtil,
              source: 'daily_quota',
              spent: dailySpent,
              limit: dailyLimit,
            };
        }
        return {
          ...(taskEval?.cappedMaxTokens !== undefined ? { maxTokens: taskEval.cappedMaxTokens } : {}),
          ...(budgetContext ? { budgetContext } : {}),
        };
      },
      afterTaskCostRecord: async (ctx) => {
        if (ctx.routing) lastRouting = ctx.routing;
        if (ctx.cache) lastCache = ctx.cache;
        if (ctx.budgetWarning) {
          budgetWarnings.push(ctx.budgetWarning);
          taskCostBudget?.recordWarning(ctx.budgetWarning);
          await Promise.resolve(emit?.({ type: 'warning', warning: ctx.budgetWarning })).catch(() => undefined);
          this.subscriptionService.notifySubscribers(run.runId, { event: 'warning', data: ctx.budgetWarning });
        }
        if (taskCostBudget && !ctx.cache?.hit && isTokenUsage(ctx.usage)) {
          const pricing = resolveModelPricing(this.config, ctx.model ?? agent.model);
          const callCost = pricing ? calculateUsageCost(ctx.usage, pricing) : undefined;
          taskCostBudget.recordActualCall(ctx.usage, callCost);
        }
      },
      resolveCacheContext: async (ctx) => {
        if (!this.planner.getCacheService?.()?.isEnabled() || cacheBypass) {
          return cacheBypass ? { bypass: true } : undefined;
        }
        const kbVersion = this.retriever
          ? await this.retriever.getKnowledgeBaseVersion().catch(() => undefined)
          : undefined;
        return {
          scope: run.scope,
          access,
          permissions: {
            userId: quotaAccess?.userId,
            keyId: quotaAccess?.keyId,
            agent: agentName,
            agents: params.allowedAgents,
            skills: agent.skills,
            tools: agent.tools,
            ragFilter: effectiveRagFilters,
          },
          ...(kbVersion ? { kbVersion } : {}),
          allowSemantic: !ctx.hasTools,
        };
      },
      beforeModelBudgetReserve: async (ctx) => {
        const reuse = isDelegated ? undefined : openAdmissionReservation;
        if (!isDelegated) {
          openAdmissionReservation = undefined;
        }
        return this.billingService.reserveModelCallBudget({
          scope: run.scope,
          agent: agentName,
          quotaAccess,
          model: ctx.model ?? agent.model,
          estimatedPromptTokens: ctx.estimatedPromptTokens,
          maxTokens: ctx.maxTokens ?? agent.maxTokens,
          reuseReservation: reuse,
        });
      },
      afterModelBudgetSettle: async (reservation, actual) => {
        await this.billingService.settleModelCallBudget({
          runId: run.runId,
          agent: agentName,
          model: actual.model ?? agent.model,
          usage: actual.usage,
          reservation,
        });
      },
      onNodeCheckpoint: snapshot => this.persistExecutionCheckpoint(run.runId, ownership, snapshot, {
        budget,
        ancestry,
        checkpointId,
        checkpointUpdatedAt,
        threadEnabled,
        userInputText,
        userPlainText,
        quotaAccess,
        ragFilter: checkpointRagFilter,
        otelContext,
        taskCostBudget,
        taskType,
      }),
      onBeforeModelCall: ctx => this.hookRegistry.emit('beforeModelCall', {
        runId: run.runId,
        agent: agentName,
        stage: ctx.stage,
        iteration: ctx.iteration,
        messages: ctx.messages,
        tools: ctx.tools,
        model: ctx.model,
        breakdown: ctx.breakdown,
      }),
      onAfterModelCall: ctx => this.hookRegistry.emit('afterModelCall', {
        runId: run.runId,
        agent: agentName,
        stage: ctx.stage,
        iteration: ctx.iteration,
        model: ctx.model,
        usage: ctx.usage,
        durationMs: ctx.durationMs,
        hasToolCalls: ctx.hasToolCalls,
      }),
      onBeforeToolCall: ctx => this.hookRegistry.emit('beforeToolCall', {
        runId: run.runId,
        agent: agentName,
        iteration: ctx.iteration,
        call: ctx.call,
      }),
      onAfterToolCall: ctx => this.hookRegistry.emit('afterToolCall', {
        runId: run.runId,
        agent: agentName,
        iteration: ctx.iteration,
        call: ctx.call,
        result: ctx.result,
        durationMs: ctx.durationMs,
      }),
      takeModelCall: budget ? () => {
        if (budget.remainingModelCalls <= 0) {
          return false;
        }
        budget.remainingModelCalls--;
        return true;
      } : undefined,
      executeCall: (call, options) => {
        if (call.name === DELEGATE_TOOL) {
          return this.delegate(agent, run, budget, ancestry, call.args, signal, effectiveRagFilters, otelContext, delegateSpanMeta, quotaAccess, access, taskCostBudget);
        }
        const stableCallId = call.stableCallId
          ?? computeStableToolCallId(options?.iteration ?? 0, options?.callIndex ?? 0, call.name, call.args);
        const idempotencyKey = `${run.runId}:${stableCallId}`;
        return this.executor.execute(
          call.name,
          call.args,
          {
            runId: run.runId,
            agent: agentName,
            toolCallId: call.id,
            parentRunId: run.parentRunId,
            scope: run.scope,
            ...(effectiveRagFilters.length ? { ragFilter: effectiveRagFilters } : {}),
            signal,
            idempotencyKey,
          },
          agent,
          isDelegated,
          { approved: options?.approved, checkApproval: !isDelegated },
        );
      },
      recordStep: async (step: GraphStep) => {
        if (
          bufferOutputForGuardrail
          && (step.type === 'plan' || step.type === 'final')
          && typeof this.guardrail?.inspectOutput === 'function'
        ) {
          if (typeof step.output === 'string') {
            const inspected = this.guardrail.inspectOutput(step.output);
            if (!inspected.safe || inspected.redacted) {
              step = {
                ...step,
                output: inspected.value,
                ...(inspected.redacted ? { redacted: true } : {}),
              };
            }
          } else if (step.output && typeof step.output === 'object') {
            const outObj = step.output as { type?: unknown; output?: unknown };
            if (outObj.type === 'final' && typeof outObj.output === 'string') {
              const inspected = this.guardrail.inspectOutput(outObj.output);
              if (!inspected.safe || inspected.redacted) {
                step = {
                  ...step,
                  output: { ...outObj, output: inspected.value },
                  ...(inspected.redacted ? { redacted: true } : {}),
                };
              }
            }
          }
        }
        if (step.type === 'final' && typeof step.output === 'string') {
          const citations = collectCitations(step.output, steps, retrieveTool);
          if (citations.length) step = { ...step, citations };
        }
        const delegateMeta = step.name === DELEGATE_TOOL && step.childRunId
          ? delegateSpanMeta.get(step.childRunId)
          : undefined;
        await this.recordStep(run.runId, steps, step, emit, {
          otelContext,
          retrieveToolName: retrieveTool,
          spanId: delegateMeta?.spanId,
          startTimeMs: delegateMeta?.startTimeMs,
          ownership,
        });
      },
    });

    const maxIterations = Number(initialState.maxIterations ?? resolveMaxIterations(this.config));
    let finalState: Awaited<ReturnType<typeof graph.invoke>>;
    if (startNode === '__end__') {
      finalState = {
        messages: (initialState.messages as LlmMessage[]) ?? [],
        iteration: Number(initialState.iteration ?? 0),
        maxIterations,
        tools: structuredTools,
        toolCalls: initialState.toolCalls as never,
        executionResults: (initialState.executionResults as ExecutionResult[]) ?? [],
        resumeIndex: Number(initialState.resumeIndex ?? 0),
        approvedCallId: initialState.approvedCallId as string | undefined,
        rejectedCallId: initialState.rejectedCallId as string | undefined,
        pendingApproval: undefined,
        taskPlan: (initialState.taskPlan as string[]) ?? [],
        taskIndex: Number(initialState.taskIndex ?? 0),
        previousDraft: initialState.previousDraft as string | undefined,
        reflectionRevisions: Number(initialState.reflectionRevisions ?? 0),
        finalAnswer: initialState.finalAnswer as string | undefined,
        structuredOutput: initialState.structuredOutput,
        outputRepairRetries: Number(initialState.outputRepairRetries ?? 0),
        outputValidationDone: Boolean(initialState.outputValidationDone),
        outputValidationError: initialState.outputValidationError as { code: string; message: string } | undefined,
        isMaxIterationError: Boolean(initialState.isMaxIterationError),
        custom: (initialState.custom as Record<string, unknown>) ?? {},
        steps: [],
      };
    } else {
      try {
        finalState = await graph.invoke(
          {
            ...initialState,
            tools: structuredTools,
          },
          {
            recursionLimit: Math.max(100, (maxIterations + 1) * 10),
          },
        );
      } catch (error) {
        this.telemetry?.finishRunContext(otelContext, {
          status: isAbortError(error, signal) ? 'cancelled' : 'failed',
          usage: summarizeTokenUsage(steps, run.auxiliaryCalls),
          modelDurationMs: summarizeModelDuration(steps),
          errorCode: isAbortError(error, signal) ? 'RUN_CANCELLED' : (isQuotaExceededError(error) ? 'QUOTA_EXCEEDED' : 'MODEL_FAILED'),
          errorMessage: error instanceof Error ? error.message : String(error),
          inputPreview: userPlainText,
          delegationDepth: run.delegationDepth,
        });
        throw error;
      }
    }

    if (openAdmissionReservation && !openAdmissionReservation.settled) {
      await this.quotaService?.settleReservation(openAdmissionReservation, {}).catch(() => undefined);
      openAdmissionReservation = undefined;
    }

    if (finalState.pendingApproval) {
      const pending = finalState.pendingApproval;
      const approval: PendingApproval = {
        id: pending.id,
        kind: pending.kind,
        name: pending.name,
        input: pending.input,
      };
      await this.hookRegistry.emit('beforeApprovalPause', {
        runId: run.runId,
        agent: agentName,
        approval,
      });
      const existingAux = run.auxiliaryCalls ?? [];
      const usage = summarizeTokenUsage(steps, existingAux);
      const usageByPurpose = summarizeTokenUsageByPurpose(steps, existingAux);
      const modelDurationMs = summarizeModelDuration(steps);
      const definitionSnapshot = run.definitionSnapshot ?? this.approvalService.captureSnapshot(agent);
      const definitionVersion = run.definitionVersion ?? this.approvalService.toVersionInfo(definitionSnapshot);
      const continuation: RunContinuation = {
        iteration: finalState.iteration,
        maxIterations: finalState.maxIterations,
        messages: finalState.messages,
        toolCalls: (finalState.toolCalls ?? []).map(call => ({
          id: call.id,
          ...(call.stableCallId ? { stableCallId: call.stableCallId } : {}),
          name: call.name,
          args: call.args,
        })),
        executionResults: finalState.executionResults ?? [],
        pendingIndex: pending.index,
        pendingKind: pending.kind,
        pendingCallId: pending.callId,
        taskPlan: finalState.taskPlan,
        taskIndex: finalState.taskIndex,
        previousDraft: finalState.previousDraft,
        reflectionRevisions: finalState.reflectionRevisions,
        checkpointUpdatedAt,
        checkpointId,
        threadEnabled,
        userInputText,
        userPlainText,
        definitionSnapshot,
        ...(quotaAccess ? { quotaAccess: { ...quotaAccess } } : {}),
        ...(otelContext ? {
          otel: {
            traceId: otelContext.traceId,
            rootSpanId: otelContext.resumed && otelContext.parentSpanId ? otelContext.parentSpanId : otelContext.spanId,
            sampled: otelContext.sampled,
            startedAtMs: otelContext.startedAtMs,
            ...(usage ? { reportedUsage: { ...usage } } : {}),
          },
        } : {}),
        ...(budget ? { budget: { ...budget } } : {}),
        ancestry,
        ...(inheritedRagFilters.length === 1
          ? { ragFilter: inheritedRagFilters[0] }
          : (inheritedRagFilters.length > 1 ? { ragFilter: inheritedRagFilters } : {})),
        ...(taskCostBudget ? { taskCostBudget: taskCostBudget.toSnapshot() } : {}),
        ...(taskType ? { taskType } : {}),
      };

      let pausedQuotaDelta: ReservedQuotaDelta | null = null;
      let ownershipLost = false;
      const pausedRecord = await this.trace.updateRun(run.runId, (record) => {
        if (!isOwnedBy(record, ownership)) {
          ownershipLost = true;
          return;
        }
        if (quotaAccess && !record.quotaContext) {
          record.quotaContext = { ...quotaAccess };
        }
        pausedQuotaDelta = this.billingService.reserveUnbilledQuotaDelta(record, agent.model, quotaAccess);
        if (record.status === 'cancelled') {
          return;
        }
        record.status = 'waiting_approval';
        record.approval = approval;
        record.continuation = continuation;
        record.definitionSnapshot = definitionSnapshot;
        if (definitionVersion) record.definitionVersion = definitionVersion;
        record.modelDurationMs = modelDurationMs;
        if (usage) record.usage = usage;
        if (usageByPurpose) record.usageByPurpose = usageByPurpose;
        delete record.leaseExpiresAt;
        delete record.executionCheckpoint;
      });
      if (ownershipLost) {
        this.leaseService.stopRunLease(run.runId);
        throw new LeaseLostError(run.runId, ownership?.workerId, ownership?.fencingToken);
      }
      await this.billingService.flushReservedQuotaDelta(pausedRecord, pausedQuotaDelta);
      this.leaseService.stopRunLease(run.runId);
      if (pausedRecord.status === 'cancelled') {
        this.subscriptionService.notifySubscribers(run.runId, { event: 'status', data: { status: 'cancelled' } });
        this.subscriptionService.notifySubscribers(run.runId, { event: 'done', data: { success: true, data: toPublicRunDetail(pausedRecord) } });
        return toPublicRunDetail(pausedRecord);
      }
      await emit?.({ type: 'status', status: 'waiting_approval', approval });
      this.subscriptionService.notifySubscribers(run.runId, { event: 'status', data: { status: 'waiting_approval', approval } });
      this.telemetry?.finishRunContext(otelContext, {
        status: 'waiting_approval',
        approvalId: approval.id,
        usage,
        modelDurationMs,
        inputPreview: userPlainText,
        delegationDepth: run.delegationDepth,
      });

      return {
        runId: run.runId,
        status: 'waiting_approval',
        approval,
        output: '',
        steps,
        threadId: run.threadId,
        ...(usage ? { usage } : {}),
        ...(usageByPurpose ? { usageByPurpose } : {}),
        ...(definitionVersion ? { definitionVersion } : {}),
        modelDurationMs,
      };
    }

    let finalOutput = finalState.finalAnswer ?? '';
    let structuredOutput = finalState.structuredOutput;
    let outputFailure: RunFailure | undefined = finalState.outputValidationError;
    let outputBlockedByGuardrail = false;
    let outputRedactedByGuardrail = false;

    if (typeof this.guardrail?.inspectOutput === 'function') {
      const inspectedOutput = this.guardrail.inspectOutput(finalOutput);
      if (!inspectedOutput.safe) {
        outputBlockedByGuardrail = true;
        finalOutput = inspectedOutput.value;
        structuredOutput = undefined;
        outputFailure = undefined;
      } else if (inspectedOutput.redacted) {
        outputRedactedByGuardrail = true;
        if (structuredOutput !== undefined) {
          let blockedStructuredReason: string | undefined;
          let redactedJson: string | undefined;

          if (typeof this.guardrail.inspectOutputValue === 'function') {
            const inspectedStructured = this.guardrail.inspectOutputValue(structuredOutput);
            if (!inspectedStructured.safe) {
              blockedStructuredReason = inspectedStructured.reason ?? inspectedOutput.value;
            } else if (inspectedStructured.redacted) {
              redactedJson = JSON.stringify(inspectedStructured.value);
            } else {
              redactedJson = inspectedOutput.value;
            }
          } else {
            const fallbackRedacted = this.redactStructuredWithInspectOutput(structuredOutput);
            if (!fallbackRedacted.safe) {
              blockedStructuredReason = fallbackRedacted.reason ?? inspectedOutput.value;
            } else if (fallbackRedacted.redacted) {
              redactedJson = JSON.stringify(fallbackRedacted.value);
            } else {
              redactedJson = inspectedOutput.value;
            }
          }

          if (blockedStructuredReason !== undefined) {
            outputBlockedByGuardrail = true;
            outputRedactedByGuardrail = false;
            finalOutput = blockedStructuredReason;
            structuredOutput = undefined;
            outputFailure = undefined;
          } else {
            const candidateJson = redactedJson ?? inspectedOutput.value;
            const recheck = agent.outputSchema
              ? validateStructuredOutput(agent.outputSchema, candidateJson)
              : (() => {
                try {
                  const parsed = JSON.parse(candidateJson);
                  return { valid: true as const, value: parsed, serialized: JSON.stringify(parsed) };
                } catch (err) {
                  return { valid: false as const, reason: err instanceof Error ? err.message : 'invalid JSON' };
                }
              })();
            if (recheck.valid) {
              structuredOutput = recheck.value;
              finalOutput = recheck.serialized;
            } else {
              structuredOutput = undefined;
              finalOutput = candidateJson;
              outputFailure = {
                code: 'INVALID_STRUCTURED_OUTPUT',
                message: `Structured output failed outputSchema validation after guardrail redaction: ${recheck.reason}`,
              };
            }
          }
        } else {
          finalOutput = inspectedOutput.value;
        }
      }
    }

    const lastStep = steps.at(-1);
    let citations: Citation[] = [];
    if (outputBlockedByGuardrail) {
      const guardStep: Step = {
        type: 'guardrail',
        iteration: Math.max(1, finalState.iteration || 1),
        output: finalOutput,
        timestamp: new Date().toISOString(),
      };
      await this.recordStep(run.runId, steps, guardStep, emit, { otelContext, retrieveToolName: retrieveTool });
    } else {
      citations = lastStep?.type === 'final' && !outputRedactedByGuardrail
        ? lastStep.citations ?? []
        : collectCitations(finalOutput, steps, retrieveTool);
      if (lastStep?.type !== 'final') {
        await this.recordFinalStep(
          run.runId,
          steps,
          finalState.iteration,
          finalOutput,
          citations,
          emit,
          otelContext,
          retrieveTool,
          outputFailure,
          outputRedactedByGuardrail,
        );
      } else if (outputRedactedByGuardrail || (outputFailure && !lastStep.error)) {
        lastStep.output = finalOutput;
        if (outputRedactedByGuardrail) lastStep.redacted = true;
        if (outputFailure && !lastStep.error) lastStep.error = outputFailure;
        if (citations.length) lastStep.citations = citations;
        else delete lastStep.citations;
      }
    }

    if (!streamedFinalDelta) {
      await this.emitOutput(finalOutput, emit);
    }

    const finalStatus: RunStatus = outputFailure ? 'failed' : 'succeeded';
    const preFinishAuxCalls: AuxiliaryModelCallRecord[] = [];

    if (!outputFailure) {
      await this.persistCheckpointSafely(
        threadEnabled,
        Boolean(startNode || startFromExecute),
        checkpoint,
        checkpointId,
        checkpointUpdatedAt,
        userInputText,
        finalOutput,
        {
          publicThreadId: run.threadId,
          scope: run.scope,
          agent: agentName,
        },
        params.allowedAgents,
        {
          runId: run.runId,
          quotaAccess,
          otelContext,
          collector: preFinishAuxCalls,
          ownership,
        },
      );
    }

    if (ownership && typeof this.trace.load === 'function') {
      const preCommit = await this.trace.load(run.runId);
      if (!preCommit || !isOwnedBy(preCommit, ownership)) {
        this.leaseService.stopRunLease(run.runId);
        throw new LeaseLostError(run.runId, ownership.workerId, ownership.fencingToken);
      }
    }

    const combinedAuxCalls = [...(run.auxiliaryCalls ?? []), ...preFinishAuxCalls];
    const initialUsage = summarizeTokenUsage(steps, combinedAuxCalls);
    const initialCost = summarizeRunCost(
      steps,
      model => resolveModelPricing(this.config, model),
      agent.model,
      combinedAuxCalls,
    );
    const initialUsageByPurpose = summarizeTokenUsageByPurpose(steps, combinedAuxCalls);
    const modelDurationMs = summarizeModelDuration(steps);
    const hasStructuredOutput = structuredOutput !== undefined;
    let completionQuotaDelta: ReservedQuotaDelta | null = null;
    let finalOwnershipLost = false;
    let saved = await this.trace.updateRun(run.runId, (record) => {
      if (!isOwnedBy(record, ownership)) {
        finalOwnershipLost = true;
        return;
      }
      if (quotaAccess && !record.quotaContext) {
        record.quotaContext = { ...quotaAccess };
      }
      if (preFinishAuxCalls.length > 0) {
        record.auxiliaryCalls = [...(record.auxiliaryCalls ?? []), ...preFinishAuxCalls];
      }
      completionQuotaDelta = this.billingService.reserveUnbilledQuotaDelta(record, agent.model, quotaAccess);
      if (record.status === 'cancelled') {
        return;
      }
      record.status = finalStatus;
      record.output = finalOutput;
      if (outputRedactedByGuardrail || outputFailure) {
        const lastSavedStep = record.steps.at(-1);
        if (lastSavedStep?.type === 'final') {
          lastSavedStep.output = finalOutput;
          if (outputRedactedByGuardrail) lastSavedStep.redacted = true;
          if (outputFailure && !lastSavedStep.error) lastSavedStep.error = outputFailure;
        }
      }
      if (hasStructuredOutput) record.structuredOutput = structuredOutput;
      else delete record.structuredOutput;
      record.modelDurationMs = modelDurationMs;
      if (record.usage) record.usage = record.usage;
      else if (initialUsage) record.usage = initialUsage;
      if (record.cost) record.cost = record.cost;
      else if (initialCost) record.cost = initialCost;
      else delete record.cost;
      if (record.usageByPurpose) record.usageByPurpose = record.usageByPurpose;
      else if (initialUsageByPurpose) record.usageByPurpose = initialUsageByPurpose;
      if (taskCostBudget) record.taskCostBudget = taskCostBudget.toSnapshot();
      if (lastRouting) record.routing = lastRouting;
      if (budgetWarnings.length) record.budgetWarnings = [...budgetWarnings];
      if (lastCache) record.cache = lastCache;
      if (citations.length) record.citations = citations;
      else delete record.citations;
      delete record.approval;
      delete record.continuation;
      delete record.executionCheckpoint;
      if (outputFailure) record.failure = outputFailure;
      else delete record.failure;
      delete record.leaseExpiresAt;
    });
    if (finalOwnershipLost) {
      this.leaseService.stopRunLease(run.runId);
      throw new LeaseLostError(run.runId, ownership?.workerId, ownership?.fencingToken);
    }
    const willExtractLongTermMemory = Boolean(
      !isDelegated
      && !outputBlockedByGuardrail
      && !outputFailure
      && quotaAccess?.userId
      && this.longTermMemory?.isEnabled(),
    );
    const shouldNotifyImmediately = saved.status !== 'cancelled' && !willExtractLongTermMemory;
    if (shouldNotifyImmediately) {
      if (outputFailure) {
        await emit?.({ type: 'status', status: 'failed', failure: outputFailure });
      }
      this.subscriptionService.notifySubscribers(run.runId, {
        event: 'status',
        data: {
          status: finalStatus,
          ...(outputFailure ? { failure: outputFailure } : {}),
        },
      });
      this.subscriptionService.notifySubscribers(run.runId, { event: 'done', data: { success: true, data: toPublicRunDetail(saved) } });
    }

    await this.billingService.flushReservedQuotaDelta(saved, completionQuotaDelta);
    this.leaseService.stopRunLease(run.runId);
    if (saved.status === 'cancelled') {
      this.telemetry?.finishRunContext(otelContext, {
        status: 'cancelled',
        usage: saved.usage ?? initialUsage,
        cost: saved.cost ?? initialCost,
        modelDurationMs,
        errorCode: 'RUN_CANCELLED',
        inputPreview: userPlainText,
        delegationDepth: run.delegationDepth,
      });
      this.subscriptionService.notifySubscribers(run.runId, { event: 'status', data: { status: 'cancelled' } });
      this.subscriptionService.notifySubscribers(run.runId, { event: 'done', data: { success: true, data: toPublicRunDetail(saved) } });
      return toPublicRunDetail(saved);
    }

    if (willExtractLongTermMemory) {
      const extractor: LongTermFactExtractor | undefined = typeof this.planner?.chat === 'function'
        ? async (extractMessages, opts) => {
          const startedAt = Date.now();
          const res = await this.planner.chat(extractMessages, {
            model: opts.model,
            purpose: 'memory_extraction',
            ...(opts.signal ? { signal: opts.signal } : {}),
          });
          await this.billingService.recordAuxiliaryModelCall({
            runId: run.runId,
            agent: agentName,
            scope: run.scope,
            purpose: 'memory_extraction',
            model: res.model ?? opts.model,
            usage: res.usage,
            durationMs: Math.max(0, Date.now() - startedAt),
            quotaAccess,
            otelContext,
            preFinish: false,
          });
          return res.output;
        }
        : undefined;
      await this.longTermMemory!.scheduleExtraction({
        scope: run.scope,
        userId: quotaAccess!.userId!,
        userText: userPlainText,
        assistantOutput: finalOutput,
        threadId: run.threadId,
        runId: run.runId,
        extractor,
      });
      const refreshed = await this.trace.load(run.runId).catch(() => null);
      if (refreshed) {
        saved = refreshed;
      }
    }

    const finalUsage = saved.usage ?? initialUsage;
    const finalCost = saved.cost ?? initialCost;
    const finalUsageByPurpose = saved.usageByPurpose ?? initialUsageByPurpose;

    this.telemetry?.finishRunContext(otelContext, {
      status: finalStatus,
      usage: initialUsage,
      cost: initialCost,
      modelDurationMs,
      ...(outputFailure ? { errorCode: outputFailure.code, errorMessage: outputFailure.message } : {}),
      inputPreview: userPlainText,
      outputPreview: finalOutput,
      delegationDepth: run.delegationDepth,
    });

    if (!shouldNotifyImmediately) {
      if (outputFailure) {
        await emit?.({ type: 'status', status: 'failed', failure: outputFailure });
      }
      this.subscriptionService.notifySubscribers(run.runId, {
        event: 'status',
        data: {
          status: finalStatus,
          ...(outputFailure ? { failure: outputFailure } : {}),
        },
      });
      this.subscriptionService.notifySubscribers(run.runId, { event: 'done', data: { success: true, data: toPublicRunDetail(saved) } });
    }

    return {
      runId: run.runId,
      status: finalStatus,
      ...(outputFailure ? { failure: outputFailure } : {}),
      output: finalOutput,
      ...(hasStructuredOutput ? { structuredOutput } : {}),
      steps,
      threadId: run.threadId,
      ...(finalUsage ? { usage: finalUsage } : {}),
      ...(finalUsageByPurpose ? { usageByPurpose: finalUsageByPurpose } : {}),
      ...(finalCost ? { cost: finalCost } : {}),
      ...(saved.taskCostBudget ? { taskCostBudget: saved.taskCostBudget } : {}),
      ...(saved.routing ? { routing: saved.routing } : {}),
      ...(saved.budgetWarnings?.length ? { budgetWarnings: saved.budgetWarnings } : {}),
      ...(saved.cache ? { cache: saved.cache } : {}),
      ...(saved.definitionVersion ? { definitionVersion: saved.definitionVersion } : {}),
      modelDurationMs,
      ...(citations.length ? { citations } : {}),
    };
  }

  private delegationLimit(key: string, fallback: number, minimum: number): number {
    const value = this.config.get<number>(`ai.runtime.delegation.${key}`);
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : fallback;
  }

  private async delegate(
    parent: AgentDefinition,
    run: TraceRun,
    budget: DelegationBudget | undefined,
    ancestry: string[],
    args: unknown,
    signal?: AbortSignal,
    accessRagFilter?: RagFilter | readonly RagFilter[],
    parentOtelContext?: OtelTraceContext,
    delegateSpanMeta?: Map<string, { spanId: string; startTimeMs: number }>,
    quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits },
    access?: AgentRunAccess,
    taskCostBudget?: TaskCostBudgetTracker,
  ): Promise<ExecutionResult> {
    const failure = (code: string, message: string, childRunId?: string): ExecutionResult => ({
      type: 'tool',
      name: DELEGATE_TOOL,
      ...(childRunId ? { childRunId } : {}),
      error: { code, message },
    });
    const request = args as { agent?: unknown; input?: unknown } | null;
    if (typeof request?.agent !== 'string' || typeof request.input !== 'string' || !request.input.trim()) {
      return failure('DELEGATE_INVALID_INPUT', 'Delegation requires an agent name and non-empty text input');
    }
    const child = this.agents.get(request.agent);
    if (!budget || !child || !parent.delegates?.includes(child.name)
      || (budget.allowedAgents && !budget.allowedAgents.includes(child.name))) {
      return failure('DELEGATE_NOT_ALLOWED', 'The requested sub-agent is unavailable to this Agent');
    }
    if (ancestry.includes(child.name)) {
      return failure('DELEGATE_CYCLE', 'Delegation would revisit an ancestor');
    }
    if (ancestry.length > budget.maxDepth) {
      return failure('DELEGATE_DEPTH_EXCEEDED', 'Delegation depth limit reached');
    }
    if (budget.remainingModelCalls <= 0) {
      return failure('DELEGATE_BUDGET_EXCEEDED', 'Agent tree reached its model call budget');
    }
    if (budget.remainingChildRuns <= 0) {
      return failure('DELEGATE_BUDGET_EXCEEDED', 'Agent tree reached its child run budget');
    }
    budget.remainingChildRuns--;

    const childRun = await this.trace.createRun(child.name, request.input, this.threadService.createThread(), {
      scope: run.scope,
      parentRunId: run.runId,
      rootRunId: run.rootRunId ?? run.runId,
      delegationDepth: ancestry.length,
    }, {
      status: 'running',
      workerId: this.leaseService.getWorkerId(),
      leaseExpiresAt: this.leaseService.nextLeaseExpiresAt(),
      ...(quotaAccess ? { quotaContext: { ...quotaAccess } } : {}),
    });
    this.leaseService.startRunLease(childRun.runId);
    const delegateSpanId = parentOtelContext ? this.telemetry?.allocateSpanId() : undefined;
    if (delegateSpanId && delegateSpanMeta) {
      delegateSpanMeta.set(childRun.runId, { spanId: delegateSpanId, startTimeMs: Date.now() });
    }
    try {
      const result = await this.executeRun(
        child,
        childRun,
        budget,
        [...ancestry, child.name],
        undefined,
        signal,
        accessRagFilter,
        quotaAccess,
        parentOtelContext ? { context: parentOtelContext, parentSpanId: delegateSpanId } : undefined,
        undefined,
        undefined,
        undefined,
        access,
        undefined,
        taskCostBudget,
      );
      const lastStep = result.steps.at(-1);
      if (lastStep?.error || lastStep?.type === 'guardrail') {
        return failure(
          lastStep.error?.code ?? 'DELEGATE_GUARDRAIL',
          lastStep.error?.message ?? result.output,
          childRun.runId,
        );
      }
      return {
        type: 'tool',
        name: DELEGATE_TOOL,
        childRunId: childRun.runId,
        output: { agent: child.name, runId: childRun.runId, output: result.output },
      };
    } catch (error) {
      const isTaskCostErr = error instanceof TaskCostLimitExceededError;
      const isQuotaErr = isQuotaExceededError(error);
      const errCode = isTaskCostErr
        ? 'TASK_COST_LIMIT_EXCEEDED'
        : (isQuotaErr ? (error.code ?? 'QUOTA_EXCEEDED') : 'DELEGATE_FAILED');
      const errMsg = (isTaskCostErr || isQuotaErr) && error instanceof Error ? error.message : 'Sub-agent execution failed';
      await this.trace.addStep(childRun.runId, {
        type: 'final',
        iteration: 1,
        output: errMsg,
        error: { code: errCode, message: errMsg },
        timestamp: new Date().toISOString(),
      }).catch(() => undefined);
      let childQuotaDelta: ReservedQuotaDelta | null = null;
      const failedChild = await this.trace.updateRun(childRun.runId, (record) => {
        childQuotaDelta = this.billingService.reserveUnbilledQuotaDelta(record, child.model, quotaAccess);
        record.status = 'failed';
        record.failure = { code: errCode, message: errMsg };
        delete record.leaseExpiresAt;
      }).catch(() => null);
      if (failedChild) {
        await this.billingService.flushReservedQuotaDelta(failedChild, childQuotaDelta).catch(() => undefined);
      }
      if (isQuotaErr) {
        throw error;
      }
      return failure('DELEGATE_FAILED', 'Sub-agent execution failed', childRun.runId);
    } finally {
      this.leaseService.stopRunLease(childRun.runId);
    }
  }

  private resolveRunParams(
    emitOrThreadId?: ((event: RuntimeEvent) => void | Promise<void>) | string,
    rawThreadId?: string,
  ): {
    emit?: (event: RuntimeEvent) => void | Promise<void>;
    requestedThreadId?: string;
  } {
    const emit = typeof emitOrThreadId === 'function' ? emitOrThreadId : undefined;
    const requestedThreadId = typeof emitOrThreadId === 'string' ? emitOrThreadId : rawThreadId;
    return { emit, requestedThreadId };
  }

  private normalizeInputText(input: unknown): string {
    return typeof input === 'string' ? input : serializeObservation(input);
  }

  private async handleGuardrail(
    run: TraceRun,
    emit?: (event: RuntimeEvent) => void | Promise<void>,
    plainTextOverride?: string,
    otelContext?: OtelTraceContext,
  ): Promise<RunResult | null> {
    const { input, threadId } = run;
    const checkText = plainTextOverride !== undefined
      ? plainTextOverride
      : (typeof input === 'string'
        ? input
        : (typeof input === 'object' && input !== null ? JSON.stringify(input) : String(input ?? '')));
    const guardrailCheck = this.guardrail.check(checkText);

    if (guardrailCheck.safe) {
      return null;
    }

    const steps: Step[] = [];
    const rejectionOutput = guardrailCheck.reason || '输入内容触发安全规则，已被拦截。';
    const guardStep: Step = {
      type: 'guardrail',
      iteration: 1,
      output: rejectionOutput,
      timestamp: new Date().toISOString(),
    };
    await this.recordStep(run.runId, steps, guardStep, emit, { otelContext });
    await this.emitOutput(rejectionOutput, emit);
    return { runId: run.runId, output: rejectionOutput, steps, threadId };
  }

  private redactStructuredWithInspectOutput<T>(
    value: T,
    maxDepth?: number,
  ): { safe: boolean; reason?: string; value: T; redacted: boolean } {
    let blockedReason: string | undefined;
    const processed = redactValueGraph(
      value,
      (raw) => {
        if (blockedReason !== undefined) {
          return { value: raw, changed: false };
        }
        const res = this.guardrail.inspectOutput(raw);
        if (!res.safe) {
          blockedReason = res.value;
          return { value: res.value, changed: true };
        }
        return { value: res.value, changed: res.redacted };
      },
      { maxDepth },
    );

    if (blockedReason !== undefined) {
      return { safe: false, reason: blockedReason, value: processed.value, redacted: false };
    }
    return { safe: true, value: processed.value, redacted: processed.redacted };
  }

  private assertCheckpointAccess(
    checkpoint: ThreadCheckpoint | null,
    expectedScope: string | undefined,
    allowedAgents?: readonly string[],
  ): void {
    if (!checkpoint) {
      return;
    }
    if (checkpoint.scope !== undefined && checkpoint.scope !== expectedScope) {
      throw withStatus(
        new ForbiddenException('Thread belongs to another scope and cannot be accessed'),
        HttpStatus.FORBIDDEN,
      );
    }
    if (allowedAgents) {
      if (checkpoint.agent && !allowedAgents.includes(checkpoint.agent)) {
        throw withStatus(
          new ForbiddenException(`Thread belongs to agent "${checkpoint.agent}" which is unavailable to this caller`),
          HttpStatus.FORBIDDEN,
        );
      }
      if (Array.isArray(checkpoint.agents) && checkpoint.agents.some(name => !allowedAgents.includes(name))) {
        throw withStatus(
          new ForbiddenException('Thread contains history from an agent unavailable to this caller'),
          HttpStatus.FORBIDDEN,
        );
      }
    }
  }

  private async assertThreadAccessById(
    checkpointId: string,
    expectedScope: string | undefined,
    allowedAgents?: readonly string[],
  ): Promise<void> {
    if (typeof this.checkpointService?.load !== 'function') {
      return;
    }
    const existing = await this.checkpointService.load(checkpointId);
    this.assertCheckpointAccess(existing, expectedScope, allowedAgents);
  }

  private async loadHistoricalContext(
    threadEnabled: boolean,
    threadId: string,
    expectedScope?: string,
    allowedAgents?: readonly string[],
  ): Promise<{
    checkpoint: ThreadCheckpoint | null;
    contextMessages: LlmMessage[];
  }> {
    const checkpoint = threadEnabled ? await this.checkpointService.load(threadId) : null;
    this.assertCheckpointAccess(checkpoint, expectedScope, allowedAgents);
    const rawMessages = Array.isArray(checkpoint?.messages) ? checkpoint.messages : [];
    const historicalMessages = checkpoint ? this.threadService.truncate(rawMessages) : [];
    const droppedByTruncate = rawMessages.length > historicalMessages.length
      ? rawMessages.slice(0, rawMessages.length - historicalMessages.length)
      : [];
    const mergedPinned = droppedByTruncate.length > 0
      ? extractConstraintsFromMessages(droppedByTruncate, checkpoint?.pinnedConstraints ?? [])
      : checkpoint?.pinnedConstraints;
    const contextMessages = checkpoint
      ? this.threadService.buildContextMessages({
        ...checkpoint,
        threadId,
        messages: historicalMessages,
        ...(mergedPinned?.length ? { pinnedConstraints: mergedPinned } : {}),
        updatedAt: checkpoint.updatedAt ?? Date.now(),
      })
      : [];
    return { checkpoint, contextMessages };
  }

  private buildInitialMessages(
    agentPrompt?: string,
    contextMessages: LlmMessage[] = [],
    userInputContent: LlmUserContent = '',
  ): LlmMessage[] {
    const messages: LlmMessage[] = [];
    if (agentPrompt) {
      messages.push({ role: 'system', content: agentPrompt });
    }
    messages.push(...contextMessages);
    messages.push({
      role: 'user',
      content: userInputContent,
    });
    return messages;
  }

  private async recordFinalStep(
    runId: string,
    steps: Step[],
    iteration: number,
    output: string,
    citations: Citation[],
    emit?: (event: RuntimeEvent) => void | Promise<void>,
    otelContext?: OtelTraceContext,
    retrieveToolName?: string,
    error?: { code: string; message: string },
    redacted?: boolean,
  ): Promise<void> {
    const finalStep: GraphStep = {
      type: 'final',
      node: 'plan',
      iteration,
      output,
      ...(citations.length ? { citations } : {}),
      ...(redacted ? { redacted: true } : {}),
      ...(error ? { error } : {}),
      timestamp: new Date().toISOString(),
    };
    await this.recordStep(runId, steps, finalStep, emit, { otelContext, retrieveToolName });
  }

  private async persistCheckpointSafely(
    threadEnabled: boolean,
    isResumed: boolean,
    initialCheckpoint: ThreadCheckpoint | null,
    checkpointId: string,
    expectedUpdatedAt: number,
    userInputText: string,
    finalOutput: string,
    metadata?: { publicThreadId?: string; scope?: string; agent?: string },
    allowedAgents?: readonly string[],
    billingCtx?: {
      runId: string;
      quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits };
      otelContext?: OtelTraceContext;
      collector: AuxiliaryModelCallRecord[];
      ownership?: RunOwnership;
    },
  ): Promise<void> {
    if (!threadEnabled) {
      return;
    }
    const summarizer: MemorySummarizer = async (summaryMessages, options) => {
      const startedAt = Date.now();
      if (typeof this.planner?.chat === 'function') {
        const res = await this.planner.chat(summaryMessages, {
          model: options.model,
          purpose: 'summary',
        });
        if (billingCtx) {
          await this.billingService.recordAuxiliaryModelCall({
            runId: billingCtx.runId,
            agent: metadata?.agent ?? 'default',
            scope: metadata?.scope,
            purpose: 'summary',
            model: res.model ?? options.model,
            usage: res.usage,
            durationMs: Math.max(0, Date.now() - startedAt),
            quotaAccess: billingCtx.quotaAccess,
            otelContext: billingCtx.otelContext,
            collector: billingCtx.collector,
            preFinish: true,
          });
        }
        return res.output;
      }
      if (typeof this.planner?.plan === 'function') {
        const res = await this.planner.plan(summaryMessages, [], {
          model: options.model,
          purpose: 'summary',
        });
        if (billingCtx) {
          await this.billingService.recordAuxiliaryModelCall({
            runId: billingCtx.runId,
            agent: metadata?.agent ?? 'default',
            scope: metadata?.scope,
            purpose: 'summary',
            model: res.model ?? options.model,
            usage: res.usage,
            durationMs: Math.max(0, Date.now() - startedAt),
            quotaAccess: billingCtx.quotaAccess,
            otelContext: billingCtx.otelContext,
            collector: billingCtx.collector,
            preFinish: true,
          });
        }
        return res.finalAnswer ?? '';
      }
      return '';
    };

    const save = async () => {
      const latest = await this.checkpointService.load(checkpointId);
      this.assertCheckpointAccess(latest, metadata?.scope, allowedAgents);
      if (isResumed && latest && latest.updatedAt > expectedUpdatedAt) {
        return;
      }
      const baseCheckpoint: ThreadCheckpoint = latest ?? initialCheckpoint ?? {
        threadId: checkpointId,
        messages: [],
        updatedAt: 0,
      };
      const appended = this.threadService.appendTurn(
        baseCheckpoint,
        userInputText,
        finalOutput,
        checkpointId,
        metadata,
      );
      const compressed = typeof this.threadService.compressCheckpoint === 'function'
        ? await this.threadService.compressCheckpoint(appended, summarizer)
        : { ...appended, messages: this.threadService.truncate(appended.messages) };
      compressed.updatedAt = Math.max(Date.now(), (baseCheckpoint.updatedAt || 0) + 1);
      if (billingCtx?.ownership && typeof this.trace?.load === 'function') {
        const currentRun = await this.trace.load(billingCtx.runId);
        if (!currentRun || !isOwnedBy(currentRun, billingCtx.ownership) || currentRun.status === 'cancelled') {
          throw new LeaseLostError(billingCtx.runId, billingCtx.ownership.workerId, billingCtx.ownership.fencingToken);
        }
      }
      await this.checkpointService.save(compressed);
    };

    if (isResumed && typeof this.checkpointService?.runTurn === 'function') {
      await this.checkpointService.runTurn(checkpointId, save);
    } else {
      await save();
    }
  }

  private async recordStep(
    runId: string,
    steps: Step[],
    step: Step,
    emit?: (event: RuntimeEvent) => void | Promise<void>,
    otel?: {
      otelContext?: OtelTraceContext;
      retrieveToolName?: string;
      spanId?: string;
      startTimeMs?: number;
      ownership?: RunOwnership;
    },
  ): Promise<void> {
    if (otel?.ownership && typeof this.trace.updateRun === 'function') {
      let ownershipLost = false;
      await this.trace.updateRun(runId, (record) => {
        if (!isOwnedBy(record, otel.ownership) || TERMINAL_STATUSES.has(record.status ?? 'running')) {
          ownershipLost = true;
          return;
        }
        record.steps.push(step);
      });
      if (ownershipLost) {
        throw new LeaseLostError(runId, otel.ownership.workerId, otel.ownership.fencingToken);
      }
      steps.push(step);
    } else {
      steps.push(step);
      await this.trace.addStep(runId, step);
    }
    this.telemetry?.recordStepSpan(otel?.otelContext, step, {
      retrieveToolName: otel?.retrieveToolName,
      spanId: otel?.spanId,
      startTimeMs: otel?.startTimeMs,
    });
    const sequence = steps.length;
    await emit?.({ type: 'step', step, sequence });
    this.subscriptionService.notifySubscribers(runId, { event: 'step', data: { sequence, step } });
  }

  private async emitOutput(
    output: string,
    emit?: (event: RuntimeEvent) => void | Promise<void>,
  ): Promise<void> {
    if (!emit) {
      return;
    }
    for (const content of output) {
      await emit({ type: 'delta', content });
    }
  }
}

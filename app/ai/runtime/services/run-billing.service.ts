import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import type { QuotaLimits } from '../../../config/bootstrap-options';
import { ConfigService } from '../../../config/config.service';
import { AgentScannerService } from '../../agent/agent-scanner.service';
import type {
  AgentRunAccess,
  AuxiliaryModelCallRecord,
  ModelCallPurpose,
  RunStatus,
  TokenUsage,
  TraceRun,
} from '../../contracts';
import {
  attachQuotaReservation,
  createQuotaExceededException,
  isQuotaAdmitted,
  takeQuotaReservation,
} from '../../governance/quota.guard';
import type { QuotaReservation } from '../../governance/quota.interface';
import { QuotaService } from '../../governance/quota.service';
import type { OtelTraceContext } from '../../observability/observability.interface';
import { TelemetryService } from '../../observability/telemetry.service';
import {
  calculateUsageCost,
  isTokenUsage,
  resolveModelPricing,
  summarizeRunCost,
  summarizeTokenUsage,
  summarizeTokenUsageByPurpose,
} from '../../trace/token-usage';
import { TraceService } from '../../trace/trace.service';

const TERMINAL_STATUSES = new Set<RunStatus>(['succeeded', 'failed', 'cancelled', 'interrupted']);

/** 标记已在 Trace 中认领、尚待写入配额存储的用量差额。 */
export interface ReservedQuotaDelta {
  tokens: number;
  cost: number;
  quotaAccess?: {
    keyId?: string;
    userId?: string;
    accessQuota?: QuotaLimits;
  };
}

/** 摘要或记忆提取等辅助模型调用的计量上下文。 */
export interface RecordAuxiliaryCallParams {
  runId: string;
  agent: string;
  scope?: string;
  purpose: ModelCallPurpose;
  model?: string;
  usage?: TokenUsage;
  durationMs: number;
  quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits };
  otelContext?: OtelTraceContext;
  collector?: AuxiliaryModelCallRecord[];
  preFinish?: boolean;
}

/** 统一处理准入预算、逐次模型结算和失败后的配额补偿。 */
@Injectable()
export class RunBillingService {
  readonly pendingQuotaRuns = new Set<string>();
  private unregisterQuotaFlusher?: () => void;

  constructor(
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly trace?: TraceService,
    @Optional() private readonly agents?: AgentScannerService,
    @Optional() private readonly quotaService?: QuotaService,
    @Optional() private readonly telemetry?: TelemetryService,
  ) {
    if (typeof this.quotaService?.registerPendingUsageFlusher === 'function') {
      this.unregisterQuotaFlusher = this.quotaService.registerPendingUsageFlusher(
        () => this.flushPendingQuotaRuns(),
      );
    }
  }

  /** 注销配额补偿刷新回调并释放服务关联资源。 */
  dispose(): void {
    this.unregisterQuotaFlusher?.();
    this.unregisterQuotaFlusher = undefined;
  }

  /** 在创建运行前校验调用方配额，超限时拒绝准入。 */
  async assertQuotaAdmission(agentName: string, access?: AgentRunAccess): Promise<QuotaReservation | undefined> {
    if (!this.quotaService) {
      return undefined;
    }
    const existingReservation = takeQuotaReservation(access);
    if (isQuotaAdmitted(access)) {
      return existingReservation;
    }
    const decision = await this.quotaService.checkAndConsumeRequest({
      scope: access?.scope,
      keyId: access?.keyId,
      userId: access?.userId,
      agent: agentName,
      accessQuota: access?.quota,
    });
    if (!decision.allowed) {
      throw Object.assign(createQuotaExceededException(decision), { status: HttpStatus.TOO_MANY_REQUESTS });
    }
    if (access && decision.reservation) {
      attachQuotaReservation(access, decision.reservation);
    }
    return decision.reservation;
  }

  /** 解析调用方当前生效的预算模式是否要求预留。 */
  async resolveHardBudgetEnabled(params: {
    scope?: string;
    agent?: string;
    quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits };
  }): Promise<boolean> {
    if (!this.quotaService) return false;
    const mode = await this.quotaService.resolveBudgetModeAsync({
      scope: params.scope,
      keyId: params.quotaAccess?.keyId,
      userId: params.quotaAccess?.userId,
      agent: params.agent,
      accessQuota: params.quotaAccess?.accessQuota,
    });
    return mode === 'hard';
  }

  /** 按输入估算和输出上限预留预算；过期或不足的准入预留先释放，再重新申请。 */
  async reserveModelCallBudget(params: {
    scope?: string;
    agent: string;
    quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits };
    model?: string;
    estimatedPromptTokens: number;
    maxTokens?: number;
    reuseReservation?: QuotaReservation;
  }): Promise<QuotaReservation | undefined> {
    if (!this.quotaService) {
      return undefined;
    }
    const ctx = {
      scope: params.scope,
      keyId: params.quotaAccess?.keyId,
      userId: params.quotaAccess?.userId,
      agent: params.agent,
      accessQuota: params.quotaAccess?.accessQuota,
    };
    const mode = await this.quotaService.resolveBudgetModeAsync(ctx);
    if (mode !== 'hard') {
      if (params.reuseReservation && !params.reuseReservation.settled) {
        await this.quotaService.settleReservation(params.reuseReservation, {}).catch(() => undefined);
      }
      return undefined;
    }

    const effectiveModel = params.model ?? this.agents?.get(params.agent)?.model;
    const pricing = resolveModelPricing(this.config, effectiveModel);
    const promptTokens = Math.max(1, Math.floor(params.estimatedPromptTokens || 0));
    const minTokens = promptTokens + 1;
    const desiredOutput = typeof params.maxTokens === 'number' && params.maxTokens > 0
      ? Math.floor(params.maxTokens)
      : undefined;
    const estimatedTokens = desiredOutput !== undefined ? promptTokens + desiredOutput : promptTokens + 256;
    const minCost = pricing
      ? calculateUsageCost({ inputTokens: promptTokens, outputTokens: 1, totalTokens: minTokens }, pricing)?.totalCost
      : undefined;
    const estimatedCost = pricing
      ? calculateUsageCost({
        inputTokens: promptTokens,
        outputTokens: Math.max(1, estimatedTokens - promptTokens),
        totalTokens: estimatedTokens,
      }, pricing)?.totalCost
      : undefined;

    if (params.reuseReservation && !params.reuseReservation.settled) {
      // 仅当准入预留仍足够覆盖本次调用最低需求（至少留出 1 个输出 Token）且未受限于更小默认预留时直接复用；
      // 否则先释放再按本次精确需求重新预留。
      const status = await this.quotaService.getQuotaStatus(ctx);
      const tokenLimit = status.limits.dailyTokens;
      const costLimit = status.limits.dailyCost;
      const approvedTokens = params.reuseReservation.approvedTokens;
      const maxReservedTokens = params.reuseReservation.entries.reduce((m, e) => Math.max(m, e.tokens), 0);
      const approvedTooSmall = approvedTokens !== undefined && approvedTokens < minTokens;
      const tokenOverflow = tokenLimit !== undefined
        && minTokens > maxReservedTokens
        && (status.used.tokens + (status.reserved?.tokens ?? 0) - maxReservedTokens + minTokens > tokenLimit);
      const maxReservedCost = params.reuseReservation.entries.reduce((m, e) => Math.max(m, e.cost), 0);
      const costOverflow = costLimit !== undefined
        && minCost !== undefined
        && minCost > maxReservedCost
        && (status.used.cost + (status.reserved?.cost ?? 0) - maxReservedCost + minCost > costLimit);
      const expired = params.reuseReservation.expiresAt !== undefined && params.reuseReservation.expiresAt <= Date.now();
      if (!expired && !approvedTooSmall && !tokenOverflow && !costOverflow) {
        return params.reuseReservation;
      }
      await this.quotaService.settleReservation(params.reuseReservation, {});
    }

    const decision = await this.quotaService.reserveBudget(ctx, {
      tokens: estimatedTokens,
      minTokens,
      ...(estimatedCost !== undefined ? { cost: estimatedCost } : {}),
      ...(minCost !== undefined ? { minCost } : {}),
    });
    if (!decision.allowed) {
      throw Object.assign(createQuotaExceededException(decision), {
        status: HttpStatus.TOO_MANY_REQUESTS,
        code: decision.code,
      });
    }
    return decision.reservation;
  }

  /** 用供应商返回的有效用量结算本次预留，并在 Trace 中记录已计费用量。 */
  async settleModelCallBudget(params: {
    runId?: string;
    agent: string;
    model?: string;
    usage?: TokenUsage | null;
    reservation?: QuotaReservation;
  }): Promise<void> {
    if (!this.quotaService || !params.reservation || params.reservation.settled) {
      return;
    }
    const validUsage = isTokenUsage(params.usage) ? params.usage : undefined;
    const effectiveModel = params.model ?? this.agents?.get(params.agent)?.model;
    const pricing = validUsage ? resolveModelPricing(this.config, effectiveModel) : undefined;
    const cost = validUsage && pricing ? calculateUsageCost(validUsage, pricing) : undefined;
    const tokens = validUsage?.totalTokens ?? 0;
    const totalCost = cost?.totalCost ?? 0;

    const { runId, reservation } = params;
    const actual = { tokens, cost: totalCost };
    if (!runId || (!tokens && !totalCost) || !this.trace?.updateRun) {
      await this.quotaService.settleReservation(reservation, actual);
      return;
    }

    // 先持久化计费认领和预留凭据。即使入账后的确认丢失，也只会重放同一 reservationId。
    const claim = () => this.trace!.updateRun(runId, record => {
      const ledger = record.quotaSettlements ??= {};
      if (ledger[reservation.id]) return;
      ledger[reservation.id] = { ...actual, reservation: structuredClone(reservation) };
      record.quotaBilled = {
        tokens: (record.quotaBilled?.tokens ?? 0) + tokens,
        cost: Number(((record.quotaBilled?.cost ?? 0) + totalCost).toFixed(6)),
      };
    });
    await claim().catch(claim);
    try {
      await this.confirmSettlement(runId, reservation, actual);
    } catch {
      // 持久化凭据负责重试，防止外围 finally 再以零用量释放同一预留。
      reservation.settled = true;
      this.pendingQuotaRuns.add(runId);
    }
  }

  private async confirmSettlement(
    runId: string, reservation: QuotaReservation, actual: { tokens: number; cost: number },
  ): Promise<void> {
    await this.quotaService!.settleReservation(reservation, actual);
    await this.trace!.updateRun(runId, record => {
      const entry = record.quotaSettlements?.[reservation.id];
      if (entry) delete entry.reservation;
    });
  }

  private hasPendingSettlement(run: TraceRun): boolean {
    return Object.values(run.quotaSettlements ?? {}).some(entry => entry.reservation);
  }

  private async retrySettlements(run: Pick<TraceRun, 'runId' | 'quotaSettlements'>): Promise<void> {
    if (!this.quotaService) return;
    for (const entry of Object.values(run.quotaSettlements ?? {})) {
      if (!entry.reservation) continue;
      try {
        await this.confirmSettlement(run.runId, structuredClone(entry.reservation), { tokens: entry.tokens, cost: entry.cost });
        delete entry.reservation;
      } catch {
        this.pendingQuotaRuns.add(run.runId);
      }
    }
  }

  /** 在运行记录中认领未计费差额，避免多个补偿流程同时重复入账。 */
  reserveUnbilledQuotaDelta(
    record: TraceRun,
    agentModel?: string,
    fallbackQuotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits },
  ): ReservedQuotaDelta | null {
    const usage = summarizeTokenUsage(record.steps, record.auxiliaryCalls);
    const cost = summarizeRunCost(
      record.steps,
      model => resolveModelPricing(this.config, model),
      agentModel ?? this.agents?.get(record.agent)?.model,
      record.auxiliaryCalls,
    );
    const usageByPurpose = summarizeTokenUsageByPurpose(record.steps, record.auxiliaryCalls);
    if (usage) record.usage = usage;
    if (cost) record.cost = cost;
    if (usageByPurpose) record.usageByPurpose = usageByPurpose;
    if (!this.quotaService) {
      return null;
    }
    // 未被领取的任务转入终态时，同一事务登记零用量释放，失败可按原 ID 重放。
    if (record.admissionReservation) {
      const reservation = record.admissionReservation;
      const ledger = record.quotaSettlements ??= {};
      ledger[reservation.id] ??= { reservation, tokens: 0, cost: 0 };
      delete record.admissionReservation;
    }
    const totalTokens = usage?.totalTokens ?? 0;
    const totalCost = cost?.totalCost ?? 0;
    const billedTokens = record.quotaBilled?.tokens ?? 0;
    const billedCost = record.quotaBilled?.cost ?? 0;
    const deltaTokens = Math.max(0, totalTokens - billedTokens);
    const deltaCost = Math.max(0, Number((totalCost - billedCost).toFixed(6)));
    if (deltaTokens === 0 && deltaCost === 0) {
      return null;
    }
    record.quotaBilled = {
      tokens: billedTokens + deltaTokens,
      cost: Number((billedCost + deltaCost).toFixed(6)),
    };
    const quotaAccess = record.quotaContext ?? record.continuation?.quotaAccess ?? fallbackQuotaAccess;
    return {
      tokens: deltaTokens,
      cost: deltaCost,
      ...(quotaAccess ? { quotaAccess: { ...quotaAccess } } : {}),
    };
  }

  /** 配额入账失败时撤销本次差额认领，以便后续重新补偿。 */
  async rollbackReservedQuotaDelta(runId: string, delta: ReservedQuotaDelta): Promise<void> {
    if (typeof this.trace?.updateRun !== 'function') {
      return;
    }
    await this.trace.updateRun(runId, (record) => {
      const currentTokens = record.quotaBilled?.tokens ?? 0;
      const currentCost = record.quotaBilled?.cost ?? 0;
      const nextTokens = Math.max(0, currentTokens - delta.tokens);
      const nextCost = Math.max(0, Number((currentCost - delta.cost).toFixed(6)));
      if (nextTokens === 0 && nextCost === 0) {
        delete record.quotaBilled;
      } else {
        record.quotaBilled = {
          tokens: nextTokens,
          cost: nextCost,
        };
      }
    }).catch(() => undefined);
  }

  /** 将已认领的用量差额写入配额存储，并处理失败后的补偿状态。 */
  async flushReservedQuotaDelta(
    run: Pick<TraceRun, 'runId' | 'scope' | 'agent' | 'quotaSettlements'>,
    delta: ReservedQuotaDelta | null,
  ): Promise<boolean> {
    await this.retrySettlements(run);
    if (!delta || (delta.tokens <= 0 && delta.cost <= 0) || !this.quotaService) {
      return true;
    }
    try {
      await this.quotaService.recordUsage(
        {
          scope: run.scope,
          keyId: delta.quotaAccess?.keyId,
          userId: delta.quotaAccess?.userId,
          agent: run.agent,
          accessQuota: delta.quotaAccess?.accessQuota,
        },
        {
          ...(delta.tokens > 0 ? { tokens: delta.tokens } : {}),
          ...(delta.cost > 0 ? { cost: delta.cost } : {}),
        },
      );
      return true;
    } catch {
      await this.rollbackReservedQuotaDelta(run.runId, delta);
      this.pendingQuotaRuns.add(run.runId);
      return false;
    }
  }

  /** 尝试补齐运行仍未写入配额存储的用量。 */
  async reconcilePendingQuota(runId?: string): Promise<void> {
    if (runId) {
      await this.reconcileSingleRunQuota(runId);
      return;
    }
    await this.flushPendingQuotaRuns();
  }

  /** 批量重试待补偿运行，供配额服务恢复后触发刷新。 */
  async flushPendingQuotaRuns(): Promise<void> {
    if (!this.quotaService || this.pendingQuotaRuns.size === 0) {
      return;
    }
    const runIds = [...this.pendingQuotaRuns];
    for (const runId of runIds) {
      await this.reconcileSingleRunQuota(runId);
    }
  }

  /** 读取单个运行并核对尚未计费的有效用量。 */
  async reconcileSingleRunQuota(runId: string): Promise<TraceRun | null> {
    if (!this.quotaService || typeof this.trace?.updateRun !== 'function') {
      this.pendingQuotaRuns.delete(runId);
      return null;
    }
    let delta: ReservedQuotaDelta | null = null;
    const updated = await this.trace.updateRun(runId, (record) => {
      const status = record.status ?? 'succeeded';
      if (!TERMINAL_STATUSES.has(status) && status !== 'waiting_approval') {
        return;
      }
      delta = this.reserveUnbilledQuotaDelta(record);
    }).catch(() => null);
    if (!updated) {
      return null;
    }
    if (!delta) {
      await this.retrySettlements(updated);
      if (!this.hasPendingSettlement(updated)) this.pendingQuotaRuns.delete(runId);
      return updated;
    }
    const flushed = await this.flushReservedQuotaDelta(updated, delta);
    if (flushed && !this.hasPendingSettlement(updated)) {
      this.pendingQuotaRuns.delete(runId);
      return updated;
    }
    return (await this.trace.load(runId).catch(() => updated)) ?? updated;
  }

  /** 仅对有未计费用量的记录发起补偿，避免重复计量。 */
  async reconcileUnbilledQuotaIfNeeded(run: TraceRun): Promise<TraceRun> {
    if (!this.quotaService) {
      return run;
    }
    const status = run.status ?? 'succeeded';
    if (!TERMINAL_STATUSES.has(status) && status !== 'waiting_approval') {
      return run;
    }
    const totalTokens = run.usage?.totalTokens ?? 0;
    const totalCost = run.cost?.totalCost ?? 0;
    const billedTokens = run.quotaBilled?.tokens ?? 0;
    const billedCost = run.quotaBilled?.cost ?? 0;
    if (totalTokens <= billedTokens && totalCost <= billedCost && !this.hasPendingSettlement(run)) {
      return run;
    }
    return (await this.reconcileSingleRunQuota(run.runId)) ?? run;
  }

  /**
   * 统一记录辅助模型调用（摘要压缩、长期记忆提取等）：
   * 1. 按真实命中模型折算费用并记录 purpose 标签；
   * 2. 写入运行账单（preFinish 阶段汇入 collector 随完结入账；postFinish 阶段原子追加至 TraceRun 并按增量计入 QuotaService）；
   * 3. 写入 OpenTelemetry Span 与指标遥测（确保既不漏记也不与 finishRunContext 重复计数）。
   */
  async recordAuxiliaryModelCall(params: RecordAuxiliaryCallParams): Promise<AuxiliaryModelCallRecord | undefined> {
    const validUsage = isTokenUsage(params.usage) ? params.usage : undefined;
    const agentModel = this.agents?.get(params.agent)?.model;
    const effectiveModel = params.model ?? agentModel;
    const pricing = validUsage ? resolveModelPricing(this.config, effectiveModel) : undefined;
    const cost = validUsage && pricing ? calculateUsageCost(validUsage, pricing) : undefined;
    const nowMs = Date.now();
    const durationMs = Math.max(0, Math.round(params.durationMs));

    const entry: AuxiliaryModelCallRecord = {
      purpose: params.purpose,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(validUsage ? { usage: validUsage } : {}),
      ...(cost ? { cost } : {}),
      durationMs,
      timestamp: new Date(nowMs).toISOString(),
    };

    if (params.preFinish && params.collector) {
      params.collector.push(entry);
    } else if (typeof this.trace?.updateRun === 'function') {
      let delta: ReservedQuotaDelta | null = null;
      const updated = await this.trace.updateRun(params.runId, (record) => {
        record.auxiliaryCalls = [...(record.auxiliaryCalls ?? []), entry];
        delta = this.reserveUnbilledQuotaDelta(record, agentModel, params.quotaAccess);
      }).catch(() => null);
      if (updated) {
        await this.flushReservedQuotaDelta(updated, delta);
      }
    }

    this.telemetry?.recordChatSpan({
      model: effectiveModel ?? 'default',
      purpose: params.purpose,
      scope: params.scope,
      parentContext: params.otelContext,
      accountedInRun: Boolean(params.preFinish),
      startedAtMs: Math.max(0, nowMs - durationMs),
      endedAtMs: nowMs,
      usage: validUsage,
      cost,
    });

    return entry;
  }
}

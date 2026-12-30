import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  RequestTimeoutException,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { RoutingTaskType } from '../config/bootstrap-options';
import { ConfigService } from '../config/config.service';
import { AccessControlService } from './access/access-control.service';
import { isAgentLoopMode } from './agent/agent.interface';
import { AgentScannerService } from './agent/agent-scanner.service';
import { AiCacheService } from './cache/ai-cache.service';
import type { CacheInvalidateFilter } from './cache/cache.interface';
import {
  AgentConfigResponse,
  AgentRunAccess,
  CacheLayerName,
  LlmChatResult,
  LlmMessage,
  RunResult,
  RuntimeEvent,
} from './contracts';
import { resolveQuotaConfig } from './governance/load-quota-config';
import {
  attachQuotaReservation,
  isQuotaAdmitted,
  markQuotaAdmitted,
  takeQuotaReservation,
} from './governance/quota.guard';
import type { QuotaReservation } from './governance/quota.interface';
import { QuotaService } from './governance/quota.service';
import { GuardrailService } from './guardrail/guardrail.service';
import {
  resolveGuardrailConfig,
  resolveGuardrailRuleSet,
} from './guardrail/internal/load-guardrail-config';
import { loadMcpServerConfig } from './mcp/internal/load-mcp-config';
import { CheckpointService } from './memory/checkpoint.service';
import {
  resolveMemoryMaxContextTokens,
  resolveMemoryMaxTurns,
  resolveMemorySummarizationOptions,
  resolveThreadEnabled,
} from './memory/internal/load-memory-config';
import {
  computeScopedCheckpointId,
  isScopedCheckpointKey,
} from './memory/internal/token-budget';
import { LongTermMemoryService } from './memory/long-term-memory.service';
import { ThreadService } from './memory/thread.service';
import { TelemetryService } from './observability/telemetry.service';
import { resolveRagOptions } from './rag/internal/load-rag-config';
import { RetrieverService } from './rag/retriever.service';
import {
  readLlmConfig,
  resolveCircuitBreakerConfig,
  resolveLlm,
  resolveLlmCandidates,
} from './runtime/internal/load-llm-config';
import { resolveMaxIterations, resolveToolConcurrency } from './runtime/internal/load-runtime-config';
import type { RoutingBudgetContext } from './runtime/internal/model-routing';
import {
  resolveTaskCostBudgetConfig,
  TaskCostBudgetTracker,
} from './runtime/internal/task-cost-budget';
import {
  formatRunSseEventId,
  parseSseResumeCursor,
  resolveSseStreamOptions,
  SseStreamWriter,
} from './runtime/internal/sse-stream';
import {
  enrichMultimodalContent,
  extractPlainTextFromContent,
  mapTextParts,
  validateUserContent,
} from './runtime/internal/multimodal';
import {
  LangChainPlannerService,
  toLangChainMessages,
} from './runtime/langchain/langchain-planner.service';
import {
  LangGraphOrchestratorService,
  toPublicRunDetail,
} from './runtime/langgraph/langgraph-orchestrator.service';
import { SkillScannerService } from './skill/skill-scanner.service';
import {
  CapabilityApprovalRequired,
  CapabilityGuardrailBlocked,
  CapabilityInputInvalid,
  CapabilityTimeoutError,
  ExecutorService,
} from './tool/executor.service';
import {
  resolveHttpToolOptions,
  resolveSqlToolOptions,
  resolveToolGuardOptions,
} from './tool/internal/load-tools-config';
import { ToolRegistryService } from './tool/tool-registry.service';
import {
  calculateUsageCost,
  listConfiguredPricingModels,
  resolveModelPricing,
} from './trace/token-usage';
import { TraceService } from './trace/trace.service';
import { TriggerService } from './trigger/trigger.service';

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const USER_ID_PATTERN = /^[a-zA-Z0-9_.:@-]{1,128}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SSE_HEARTBEAT_MS = 15_000;

const VALID_TASK_TYPES = new Set<RoutingTaskType>([
  'simple_qa',
  'complex_reasoning',
  'image_analysis',
  'kb_summary',
  'data_extraction',
  'general',
]);

interface AgentRunRequest {
  agent?: unknown;
  input?: unknown;
  threadId?: unknown;
  userId?: unknown;
  taskType?: unknown;
  maxCost?: unknown;
  maxTokens?: unknown;
  noCache?: unknown;
  cache?: unknown;
}

interface ChatRequest {
  message?: unknown;
  messages?: unknown;
  model?: unknown;
  tools?: unknown;
  taskType?: unknown;
  maxCost?: unknown;
  maxTokens?: unknown;
  noCache?: unknown;
  cache?: unknown;
  outputSchema?: unknown;
}

interface CacheInvalidateRequest {
  layer?: unknown;
  tenant?: unknown;
  permissionHash?: unknown;
  modelVersion?: unknown;
  kbVersion?: unknown;
}

interface ApprovalDecisionRequest {
  approvalId?: unknown;
  approved?: unknown;
}

function parseOptionalTaskType(raw: unknown): RoutingTaskType | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !VALID_TASK_TYPES.has(raw.trim() as RoutingTaskType)) {
    throw new BadRequestException('Invalid taskType');
  }
  return raw.trim() as RoutingTaskType;
}

function parseOptionalPositiveNumber(raw: unknown, field: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new BadRequestException(`Invalid ${field}`);
  }
  return raw;
}

function parseOptionalPositiveInt(raw: unknown, field: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new BadRequestException(`Invalid ${field}`);
  }
  return raw;
}

function parseCacheBypass(noCache: unknown, cache: unknown): boolean {
  if (noCache === true || cache === false) return true;
  if (noCache !== undefined && typeof noCache !== 'boolean') {
    throw new BadRequestException('Invalid noCache');
  }
  if (cache !== undefined && typeof cache !== 'boolean') {
    throw new BadRequestException('Invalid cache');
  }
  return false;
}

function resolveAgentRun(body: AgentRunRequest): {
  agent: string;
  input: unknown;
  threadId?: string;
  userId?: string;
  taskType?: RoutingTaskType;
  maxCost?: number;
  maxTokens?: number;
  cacheBypass?: boolean;
} {
  if (!body || typeof body !== 'object' || typeof body.agent !== 'string' || !body.agent.trim() || body.agent.trim().length > 128) {
    throw new BadRequestException('agent is required');
  }
  if (body.input === undefined) {
    throw new BadRequestException('input is required');
  }
  let threadId: string | undefined;
  if (body.threadId !== undefined) {
    if (typeof body.threadId !== 'string' || !ID_PATTERN.test(body.threadId.trim())) {
      throw new BadRequestException('Invalid threadId');
    }
    threadId = body.threadId.trim();
  }
  let userId: string | undefined;
  if (body.userId !== undefined) {
    if (typeof body.userId !== 'string' || !USER_ID_PATTERN.test(body.userId.trim())) {
      throw new BadRequestException('Invalid userId');
    }
    userId = body.userId.trim();
  }
  const taskType = parseOptionalTaskType(body.taskType);
  const maxCost = parseOptionalPositiveNumber(body.maxCost, 'maxCost');
  const maxTokens = parseOptionalPositiveInt(body.maxTokens, 'maxTokens');
  const cacheBypass = parseCacheBypass(body.noCache, body.cache);
  return {
    agent: body.agent.trim(),
    input: body.input,
    ...(threadId ? { threadId } : {}),
    ...(userId ? { userId } : {}),
    ...(taskType ? { taskType } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(cacheBypass ? { cacheBypass } : {}),
  };
}

function resolveEffectiveRunAccess(
  access: AgentRunAccess | undefined,
  bodyUserId?: string,
  request?: Request,
): AgentRunAccess | undefined {
  const reservation = takeQuotaReservation(request);
  let effective = access;
  if (bodyUserId) {
    if (access?.userId && access.userId !== bodyUserId && access.admin !== true) {
      throw new ForbiddenException('Cannot override authenticated userId');
    }
    effective = {
      ...(access ?? {}),
      userId: bodyUserId,
    };
  }
  if (isQuotaAdmitted(request)) {
    const out = markQuotaAdmitted({ ...(effective ?? {}) });
    if (reservation) {
      attachQuotaReservation(out, reservation);
    }
    return out;
  }
  return effective;
}

function resolveChatMessages(body: ChatRequest): {
  messages: LlmMessage[];
  model?: string;
  tools?: unknown[];
  taskType?: RoutingTaskType;
  maxCost?: number;
  maxTokens?: number;
  cacheBypass?: boolean;
  outputSchema?: Record<string, unknown>;
} {
  if (!body || typeof body !== 'object') {
    throw new BadRequestException('Invalid chat request');
  }
  let model: string | undefined;
  if (body.model !== undefined) {
    if (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 128) {
      throw new BadRequestException('Invalid model');
    }
    model = body.model.trim();
  }
  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    throw new BadRequestException('Invalid tools');
  }
  const taskType = parseOptionalTaskType(body.taskType);
  const maxCost = parseOptionalPositiveNumber(body.maxCost, 'maxCost');
  const maxTokens = parseOptionalPositiveInt(body.maxTokens, 'maxTokens');
  const cacheBypass = parseCacheBypass(body.noCache, body.cache);
  let outputSchema: Record<string, unknown> | undefined;
  if (body.outputSchema !== undefined) {
    if (!body.outputSchema || typeof body.outputSchema !== 'object' || Array.isArray(body.outputSchema)) {
      throw new BadRequestException('Invalid outputSchema');
    }
    outputSchema = body.outputSchema as Record<string, unknown>;
  }
  const extras = {
    ...(taskType ? { taskType } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(cacheBypass ? { cacheBypass } : {}),
    ...(outputSchema ? { outputSchema } : {}),
  };
  if (Array.isArray(body.messages)) {
    if (body.messages.length === 0) {
      throw new BadRequestException('messages cannot be empty');
    }
    const normalizedMessages: LlmMessage[] = [];
    for (const msg of body.messages) {
      if (!msg || typeof msg !== 'object') {
        throw new BadRequestException('Invalid chat message');
      }
      const role = (msg as { role?: unknown }).role;
      const content = (msg as { content?: unknown }).content;
      if (role === 'system') {
        if (typeof content !== 'string') throw new BadRequestException('Invalid message content');
        normalizedMessages.push({ role: 'system', content });
      } else if (role === 'user') {
        try {
          normalizedMessages.push({ role: 'user', content: validateUserContent(content) });
        } catch (error) {
          throw new BadRequestException(error instanceof Error ? error.message : 'Invalid message content');
        }
      } else if (role === 'assistant') {
        if (content !== null && typeof content !== 'string') throw new BadRequestException('Invalid assistant message');
        normalizedMessages.push(msg as LlmMessage);
      } else if (role === 'tool') {
        if (typeof content !== 'string' || typeof (msg as { tool_call_id?: unknown }).tool_call_id !== 'string') {
          throw new BadRequestException('Invalid tool message');
        }
        normalizedMessages.push(msg as LlmMessage);
      } else {
        throw new BadRequestException('Invalid message role');
      }
    }
    return { messages: normalizedMessages, model, tools: body.tools as unknown[] | undefined, ...extras };
  }
  if (typeof body.message === 'string' && body.message.trim()) {
    return { messages: [{ role: 'user', content: body.message }], model, tools: body.tools as unknown[] | undefined, ...extras };
  }
  if (Array.isArray(body.message) && body.message.length > 0) {
    try {
      return {
        messages: [{ role: 'user', content: validateUserContent(body.message) }],
        model,
        tools: body.tools as unknown[] | undefined,
        ...extras,
      };
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid message content');
    }
  }
  throw new BadRequestException('message or messages is required');
}

function parseNonNegativeInt(raw: unknown, fallback: number, max: number, name: string): number {
  if (raw === undefined || raw === '') return fallback;
  const text = Array.isArray(raw) ? undefined : String(raw);
  if (!text || !/^\d+$/.test(text)) {
    throw new BadRequestException(`Invalid ${name}`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new BadRequestException(`Invalid ${name}`);
  }
  return value;
}

@Controller('api/ai')
export class AiController {
  constructor(
    private readonly tools: ToolRegistryService,
    private readonly agents: AgentScannerService,
    private readonly orchestrator: LangGraphOrchestratorService,
    private readonly trace: TraceService,
    private readonly configService: ConfigService,
    @Optional() private readonly skills?: SkillScannerService,
    @Optional() private readonly executor?: ExecutorService,
    @Optional() private readonly planner?: LangChainPlannerService,
    @Optional() private readonly threadService?: ThreadService,
    @Optional() private readonly checkpointService?: CheckpointService,
    @Optional() private readonly guardrail?: GuardrailService,
    @Optional() private readonly quotaService?: QuotaService,
    @Optional() private readonly accessControl?: AccessControlService,
    @Optional() private readonly telemetry?: TelemetryService,
    @Optional() private readonly triggers?: TriggerService,
    @Optional() private readonly longTermMemory?: LongTermMemoryService,
    @Optional() private readonly cacheService?: AiCacheService,
    @Optional() private readonly retriever?: RetrieverService,
  ) {}

  private async resolveChatRoutingAndTaskBudget(params: {
    quotaCtx: { scope?: string; keyId?: string; userId?: string; accessQuota?: AgentRunAccess['quota'] };
    messages?: LlmMessage[];
    tools?: unknown[];
    model?: string;
    taskType?: RoutingTaskType;
    outputSchema?: Record<string, unknown>;
    promptEstimate: number;
    requestedMaxCost?: number;
    requestedMaxTokens?: number;
  }): Promise<{ budgetContext?: RoutingBudgetContext; cappedMaxTokens?: number }> {
    const quotaStatus = this.quotaService
      ? await this.quotaService.getQuotaStatus(params.quotaCtx).catch(() => undefined)
      : undefined;
    const taskBudget = TaskCostBudgetTracker.createEffective({
      config: this.configService,
      quotaLimits: quotaStatus?.limits ?? params.quotaCtx.accessQuota,
      requestLimits: {
        maxCost: params.requestedMaxCost,
        maxTokens: params.requestedMaxTokens,
      },
    });
    const routedModel = !params.model && params.messages && typeof this.planner?.previewRoutingModel === 'function'
      ? this.planner.previewRoutingModel(params.messages, params.tools ?? [], {
        purpose: 'chat',
        maxTokens: params.requestedMaxTokens,
        taskType: params.taskType,
        outputSchema: params.outputSchema,
      })
      : undefined;
    const pricing = resolveModelPricing(this.configService, params.model ?? routedModel);
    const taskEval = taskBudget?.assertBeforeCall({
      estimatedPromptTokens: params.promptEstimate,
      pricing,
      requestedMaxTokens: params.requestedMaxTokens,
    });

    let dailyUtil = 0;
    let dailySpent: number | undefined;
    let dailyLimit: number | undefined;
    if (quotaStatus?.enabled) {
      const costLimit = quotaStatus.limits.dailyCost;
      const tokenLimit = quotaStatus.limits.dailyTokens;
      const costUsed = quotaStatus.used.cost + (quotaStatus.reserved?.cost ?? 0);
      const tokenUsed = quotaStatus.used.tokens + (quotaStatus.reserved?.tokens ?? 0);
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
          warningThresholdRatio: taskBudget?.warningRatio,
          action: taskBudget?.nearLimitAction,
        }
        : {
          utilization: dailyUtil,
          source: 'daily_quota',
          spent: dailySpent,
          limit: dailyLimit,
        };
    }

    return {
      ...(budgetContext ? { budgetContext } : {}),
      ...(taskEval?.cappedMaxTokens !== undefined ? { cappedMaxTokens: taskEval.cappedMaxTokens } : {}),
    };
  }

  private async resolveChatCacheContext(access?: AgentRunAccess, bypass?: boolean) {
    if (!this.cacheService?.isEnabled() || bypass) {
      return bypass ? { bypass: true } : undefined;
    }
    const kbVersion = this.retriever
      ? await this.retriever.getKnowledgeBaseVersion().catch(() => undefined)
      : undefined;
    return {
      scope: access?.scope,
      access,
      ...(kbVersion ? { kbVersion } : {}),
    };
  }

  @Post('chat')
  async chat(@Body() body: ChatRequest, @Req() request?: Request): Promise<LlmChatResult> {
    const startedAtMs = Date.now();
    let hardReservation: QuotaReservation | undefined = takeQuotaReservation(request);
    let budgetLease: { signal: AbortSignal; stop: () => void } | undefined;
    let settledActual: { tokens?: number; cost?: number } = {};
    try {
      const {
        messages, model, tools, taskType, maxCost, maxTokens: reqMaxTokens, cacheBypass, outputSchema,
      } = resolveChatMessages(body);
      const enrichedMessages = await this.enrichChatMessages(messages);
      const preparedMessages = this.inspectChatInputMessages(enrichedMessages);
      const access = request?.agentRunAccess;
      const quotaCtx = {
        scope: access?.scope,
        keyId: access?.keyId,
        userId: access?.userId,
        accessQuota: access?.quota,
      };
      if (preparedMessages.blocked) {
        return {
          output: preparedMessages.reason,
          message: { role: 'assistant', content: preparedMessages.reason },
        };
      }

      const promptEstimate = Math.max(1, preparedMessages.messages.reduce(
        (sum, m) => sum + Math.max(4, Math.ceil((typeof m.content === 'string' ? m.content.length : 120) / 3)),
        0,
      ));
      const { budgetContext, cappedMaxTokens: taskCappedMaxTokens } = await this.resolveChatRoutingAndTaskBudget({
        quotaCtx,
        messages: preparedMessages.messages,
        tools,
        model,
        taskType,
        outputSchema,
        promptEstimate,
        requestedMaxCost: maxCost,
        requestedMaxTokens: reqMaxTokens,
      });
      let hardMode = Boolean(hardReservation);
      if (!hardReservation && this.quotaService) {
        const mode = await this.quotaService.resolveBudgetModeAsync(quotaCtx);
        if (mode === 'hard') {
          hardMode = true;
          const reserveDecision = await this.quotaService.reserveBudget(quotaCtx, {
            tokens: promptEstimate + 256,
            minTokens: promptEstimate + 1,
          });
          if (!reserveDecision.allowed) {
            throw new HttpException({
              success: false,
              code: reserveDecision.code,
              message: reserveDecision.message,
              metric: reserveDecision.metric,
              limit: reserveDecision.limit,
              current: reserveDecision.current,
            }, HttpStatus.TOO_MANY_REQUESTS);
          }
          hardReservation = reserveDecision.reservation;
        }
      }

      const approvedTokens = hardReservation?.approvedTokens;
      let hardBudgetMaxTokens: number | undefined;
      if (typeof approvedTokens === 'number' && Number.isFinite(approvedTokens) && approvedTokens > 0) {
        const remainingOutput = Math.floor(approvedTokens) - promptEstimate;
        if (remainingOutput < 1) {
          throw new HttpException({
            success: false,
            code: 'QUOTA_EXCEEDED',
            message: `Remaining hard token budget (${Math.floor(approvedTokens)}) is insufficient for prompt (${promptEstimate}) and output`,
            metric: 'dailyTokens',
          }, HttpStatus.TOO_MANY_REQUESTS);
        }
        hardBudgetMaxTokens = remainingOutput;
      }

      const effectiveMaxTokens = hardBudgetMaxTokens !== undefined && taskCappedMaxTokens !== undefined
        ? Math.min(hardBudgetMaxTokens, taskCappedMaxTokens)
        : (hardBudgetMaxTokens ?? taskCappedMaxTokens);
      const cacheContext = await this.resolveChatCacheContext(access, cacheBypass);
      budgetLease = await this.quotaService?.maintainReservation(hardReservation);
      let result: LlmChatResult;
      let executedModel: string | undefined;
      if (this.planner) {
        result = await this.planner.chat(preparedMessages.messages, {
          model,
          tools,
          ...(taskType ? { taskType } : {}),
          ...(outputSchema ? { outputSchema } : {}),
          ...(budgetContext ? { budgetContext } : {}),
          cacheContext,
          signal: budgetLease?.signal,
          ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}),
          ...(approvedTokens !== undefined ? { hardBudgetTokens: approvedTokens } : {}),
          onResolvedModel: (resolvedKey) => {
            executedModel = resolvedKey;
          },
        });
      } else {
        const resolved = resolveLlm(this.configService, model, {
          ...(hardBudgetMaxTokens !== undefined ? { maxTokens: hardBudgetMaxTokens } : {}),
        });
        executedModel = resolved.modelKey;
        if (resolved.kind === 'custom') {
          const res = await resolved.provider.chat(preparedMessages.messages, {
            model,
            tools,
            signal: budgetLease?.signal,
            ...(hardBudgetMaxTokens !== undefined ? { maxTokens: hardBudgetMaxTokens } : {}),
          });
          if (Symbol.asyncIterator in res) {
            let output = '';
            for await (const chunk of res) output += chunk;
            result = { output };
          } else {
            result = res;
          }
        } else {
          const lcMessages = toLangChainMessages(preparedMessages.messages);
          const aiMessage = await resolved.model.invoke(lcMessages, { signal: budgetLease?.signal });
          const output = typeof aiMessage.content === 'string' ? aiMessage.content : JSON.stringify(aiMessage.content ?? '');
          const metadata = aiMessage.usage_metadata;
          const usage = metadata ? {
            inputTokens: metadata.input_tokens,
            outputTokens: metadata.output_tokens,
            totalTokens: metadata.total_tokens,
          } : undefined;
          result = {
            output,
            message: { role: 'assistant', content: output },
            ...(usage ? { usage } : {}),
          };
        }
      }

      result = this.applyChatOutputGuardrail(result);
      const actualModel = executedModel ?? result.model ?? model;
      const pricing = resolveModelPricing(this.configService, actualModel);
      const cost = result.usage && pricing ? calculateUsageCost(result.usage, pricing) : undefined;
      if (cost) {
        result = { ...result, cost };
      }
      settledActual = { tokens: result.usage?.totalTokens, cost: cost?.totalCost };
      if (!hardMode && (result.usage?.totalTokens || cost?.totalCost)) {
        await this.quotaService?.recordUsage(quotaCtx, settledActual).catch(() => undefined);
      }
      this.telemetry?.recordChatSpan({
        model: actualModel ?? 'default',
        scope: access?.scope,
        startedAtMs,
        endedAtMs: Date.now(),
        usage: result.usage,
        cost,
        outputPreview: result.output,
      });
      return result;
    } finally {
      budgetLease?.stop();
      if (hardReservation) {
        await this.quotaService?.settleReservation(hardReservation, settledActual).catch(() => undefined);
      }
    }
  }

  @Post('chat/stream')
  async chatStream(@Body() body: ChatRequest, @Res() response: Response, @Req() request?: Request): Promise<void> {
    const startedAtMs = Date.now();
    let hardReservation: QuotaReservation | undefined = takeQuotaReservation(request);
    let budgetLease: { signal: AbortSignal; stop: () => void } | undefined;
    let settledActual: { tokens?: number; cost?: number } = {};
    let reservationReleased = false;
    const releaseReservation = async () => {
      budgetLease?.stop();
      if (hardReservation && !reservationReleased) {
        reservationReleased = true;
        await this.quotaService?.settleReservation(hardReservation, settledActual).catch(() => undefined);
      }
    };
    try {
      const {
        messages, model, tools, taskType, maxCost, maxTokens: reqMaxTokens, cacheBypass, outputSchema,
      } = resolveChatMessages(body);
      const enrichedMessages = await this.enrichChatMessages(messages);
      const preparedMessages = this.inspectChatInputMessages(enrichedMessages);
      const sseOptions = resolveSseStreamOptions(this.configService);
      const access = request?.agentRunAccess;
      const quotaCtx = {
        scope: access?.scope,
        keyId: access?.keyId,
        userId: access?.userId,
        accessQuota: access?.quota,
      };

      if (preparedMessages.blocked) {
        await releaseReservation();
        const blockedWriter = new SseStreamWriter(response, {
          ...sseOptions,
          heartbeatMs: SSE_HEARTBEAT_MS,
        });
        blockedWriter.init();
        await blockedWriter.writeEvent('delta', { content: preparedMessages.reason });
        await blockedWriter.writeEvent('done', { output: preparedMessages.reason });
        await blockedWriter.flushAndEnd();
        return;
      }

      const promptEstimate = Math.max(1, preparedMessages.messages.reduce(
        (sum, m) => sum + Math.max(4, Math.ceil((typeof m.content === 'string' ? m.content.length : 120) / 3)),
        0,
      ));
      const { budgetContext, cappedMaxTokens: taskCappedMaxTokens } = await this.resolveChatRoutingAndTaskBudget({
        quotaCtx,
        messages: preparedMessages.messages,
        tools,
        model,
        taskType,
        outputSchema,
        promptEstimate,
        requestedMaxCost: maxCost,
        requestedMaxTokens: reqMaxTokens,
      });
      let hardMode = Boolean(hardReservation);
      if (!hardReservation && this.quotaService) {
        const mode = await this.quotaService.resolveBudgetModeAsync(quotaCtx);
        if (mode === 'hard') {
          hardMode = true;
          const reserveDecision = await this.quotaService.reserveBudget(quotaCtx, {
            tokens: promptEstimate + 256,
            minTokens: promptEstimate + 1,
          });
          if (!reserveDecision.allowed) {
            throw new HttpException({
              success: false,
              code: reserveDecision.code,
              message: reserveDecision.message,
              metric: reserveDecision.metric,
              limit: reserveDecision.limit,
              current: reserveDecision.current,
            }, HttpStatus.TOO_MANY_REQUESTS);
          }
          hardReservation = reserveDecision.reservation;
        }
      }

      const approvedTokens = hardReservation?.approvedTokens;
      let hardBudgetMaxTokens: number | undefined;
      if (typeof approvedTokens === 'number' && Number.isFinite(approvedTokens) && approvedTokens > 0) {
        const remainingOutput = Math.floor(approvedTokens) - promptEstimate;
        if (remainingOutput < 1) {
          throw new HttpException({
            success: false,
            code: 'QUOTA_EXCEEDED',
            message: `Remaining hard token budget (${Math.floor(approvedTokens)}) is insufficient for prompt (${promptEstimate}) and output`,
            metric: 'dailyTokens',
          }, HttpStatus.TOO_MANY_REQUESTS);
        }
        hardBudgetMaxTokens = remainingOutput;
      }

      budgetLease = await this.quotaService?.maintainReservation(hardReservation);
      const bufferOutput = Boolean(this.guardrail?.requiresOutputBuffering());
      const streamAbort = new AbortController();
      const sseWriterWithClose = new SseStreamWriter(response, {
        ...sseOptions,
        heartbeatMs: SSE_HEARTBEAT_MS,
        onClose: () => {
          if (!streamAbort.signal.aborted) {
            streamAbort.abort(new Error('Client disconnected or slow client'));
          }
        },
      });
      const onClientDisconnect = () => {
        if (!streamAbort.signal.aborted) {
          streamAbort.abort(new Error('Client disconnected'));
        }
        sseWriterWithClose.close('client_disconnect');
      };
      request?.on('aborted', onClientDisconnect);

      const effectiveStreamMaxTokens = hardBudgetMaxTokens !== undefined && taskCappedMaxTokens !== undefined
        ? Math.min(hardBudgetMaxTokens, taskCappedMaxTokens)
        : (hardBudgetMaxTokens ?? taskCappedMaxTokens);
      const streamCacheContext = await this.resolveChatCacheContext(access, cacheBypass);
      if (this.planner) {
        resolveLlmCandidates(this.configService, model);
        const ensureStreamInit = () => {
          if (!response.headersSent) {
            sseWriterWithClose.init();
          }
        };
        let warningEmitted = false;
        try {
          let executedModel: string | undefined;
          let result = await this.planner.chatStream(preparedMessages.messages, {
            model,
            tools,
            ...(taskType ? { taskType } : {}),
            ...(outputSchema ? { outputSchema } : {}),
            ...(budgetContext ? { budgetContext } : {}),
            cacheContext: streamCacheContext,
            ...(effectiveStreamMaxTokens !== undefined ? { maxTokens: effectiveStreamMaxTokens } : {}),
            ...(approvedTokens !== undefined ? { hardBudgetTokens: approvedTokens } : {}),
            signal: budgetLease ? AbortSignal.any([streamAbort.signal, budgetLease.signal]) : streamAbort.signal,
            onResolvedModel: (resolvedKey) => {
              executedModel = resolvedKey;
            },
            onRouting: async (decision) => {
              if (
                decision.budgetWarning
                && decision.budgetAction !== 'block'
                && !streamAbort.signal.aborted
                && !sseWriterWithClose.isClosed()
              ) {
                ensureStreamInit();
                warningEmitted = true;
                await sseWriterWithClose.writeEvent('warning', decision.budgetWarning);
              }
            },
            onDelta: async (content) => {
              if (!bufferOutput && !streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
                ensureStreamInit();
                await sseWriterWithClose.writeEvent('delta', { content });
              }
            },
            resetDelta: async () => {
              if (!bufferOutput && !streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
                ensureStreamInit();
                await sseWriterWithClose.writeEvent('delta_reset', {});
              }
            },
          });
          result = this.applyChatOutputGuardrail(result);
          const actualModel = executedModel ?? result.model ?? model;
          const pricing = resolveModelPricing(this.configService, actualModel);
          const cost = result.usage && pricing ? calculateUsageCost(result.usage, pricing) : undefined;
          if (cost) result = { ...result, cost };
          if (!warningEmitted && result.budgetWarning && !streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
            ensureStreamInit();
            await sseWriterWithClose.writeEvent('warning', result.budgetWarning);
          }
          if (bufferOutput && result.output && !streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
            ensureStreamInit();
            await sseWriterWithClose.writeEvent('delta', { content: result.output });
          }
          settledActual = { tokens: result.usage?.totalTokens, cost: cost?.totalCost };
          if (!hardMode && (result.usage?.totalTokens || cost?.totalCost)) {
            await this.quotaService?.recordUsage(quotaCtx, settledActual).catch(() => undefined);
          }
          this.telemetry?.recordChatSpan({
            model: actualModel ?? 'default',
            scope: access?.scope,
            startedAtMs,
            endedAtMs: Date.now(),
            usage: result.usage,
            cost,
            stream: true,
            outputPreview: result.output,
          });
          if (!streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
            ensureStreamInit();
            await sseWriterWithClose.writeEvent('done', { output: result.output });
          }
        } catch (err) {
          if (!response.headersSent) {
            throw err;
          }
          if (!streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
            await sseWriterWithClose.writeEvent('error', { success: false, message: 'Chat stream failed', code: 500 });
          }
        } finally {
          await releaseReservation();
          request?.off('aborted', onClientDisconnect);
          if (response.headersSent) {
            await sseWriterWithClose.flushAndEnd();
          }
        }
        return;
      }

      const resolved = resolveLlm(this.configService, model, {
        ...(hardBudgetMaxTokens !== undefined ? { maxTokens: hardBudgetMaxTokens } : {}),
      });
      sseWriterWithClose.init();
      try {
        let output = '';
        let finalResult: LlmChatResult;
        if (resolved.kind === 'custom') {
          const result = await resolved.provider.chat(preparedMessages.messages, {
            ...(hardBudgetMaxTokens !== undefined ? { maxTokens: hardBudgetMaxTokens } : {}),
          model,
          tools,
          stream: true,
          signal: budgetLease ? AbortSignal.any([streamAbort.signal, budgetLease.signal]) : streamAbort.signal,
        });
        if (Symbol.asyncIterator in result) {
          for await (const chunk of result) {
            if (streamAbort.signal.aborted) break;
            output += chunk;
            if (!bufferOutput && !sseWriterWithClose.isClosed()) {
              await sseWriterWithClose.writeEvent('delta', { content: chunk });
            }
          }
          finalResult = { output };
        } else {
          finalResult = result;
          if (!bufferOutput && finalResult.output && !streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
            await sseWriterWithClose.writeEvent('delta', { content: finalResult.output });
          }
        }
      } else {
        const stream = await resolved.model.stream(toLangChainMessages(preparedMessages.messages), {
          signal: budgetLease ? AbortSignal.any([streamAbort.signal, budgetLease.signal]) : streamAbort.signal,
        });
        let aggregated: { concat?: (c: unknown) => unknown; usage_metadata?: { input_tokens: number; output_tokens: number; total_tokens: number } } | undefined;
        let lastUsage: { input_tokens: number; output_tokens: number; total_tokens: number } | undefined;
        for await (const chunk of stream) {
          if (streamAbort.signal.aborted) break;
          if (chunk && typeof (chunk as { concat?: unknown }).concat === 'function') {
            aggregated = (aggregated ? (aggregated.concat as (c: unknown) => typeof aggregated)(chunk) : chunk) as typeof aggregated;
          } else if (chunk && typeof chunk === 'object' && (chunk as { usage_metadata?: typeof lastUsage }).usage_metadata) {
            lastUsage = (chunk as { usage_metadata?: typeof lastUsage }).usage_metadata;
          }
          const text = typeof chunk.content === 'string' ? chunk.content : '';
          if (text) {
            output += text;
            if (!bufferOutput && !sseWriterWithClose.isClosed()) {
              await sseWriterWithClose.writeEvent('delta', { content: text });
            }
          }
        }
        const metadata = aggregated?.usage_metadata ?? lastUsage;
        const usage = metadata ? {
          inputTokens: metadata.input_tokens,
          outputTokens: metadata.output_tokens,
          totalTokens: metadata.total_tokens,
        } : undefined;
        finalResult = {
          output,
          message: { role: 'assistant', content: output },
          ...(usage ? { usage } : {}),
        };
      }

      finalResult = this.applyChatOutputGuardrail(finalResult);
      const actualModel = resolved.modelKey ?? finalResult.model ?? model;
      const pricing = resolveModelPricing(this.configService, actualModel);
      const cost = finalResult.usage && pricing ? calculateUsageCost(finalResult.usage, pricing) : undefined;
      if (cost) finalResult = { ...finalResult, cost };
      if (bufferOutput && finalResult.output && !streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
        await sseWriterWithClose.writeEvent('delta', { content: finalResult.output });
      }
      settledActual = { tokens: finalResult.usage?.totalTokens, cost: cost?.totalCost };
      if (!hardMode && (finalResult.usage?.totalTokens || cost?.totalCost)) {
        await this.quotaService?.recordUsage(quotaCtx, settledActual).catch(() => undefined);
      }
      this.telemetry?.recordChatSpan({
        model: actualModel ?? 'default',
        scope: access?.scope,
        startedAtMs,
        endedAtMs: Date.now(),
        usage: finalResult.usage,
        cost,
        stream: true,
        outputPreview: finalResult.output,
      });
      if (!streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
        await sseWriterWithClose.writeEvent('done', { output: finalResult.output });
      }
    } catch {
      if (!streamAbort.signal.aborted && !sseWriterWithClose.isClosed()) {
        await sseWriterWithClose.writeEvent('error', { success: false, message: 'Chat stream failed', code: 500 });
      }
      } finally {
        await releaseReservation();
        request?.off('aborted', onClientDisconnect);
        await sseWriterWithClose.flushAndEnd();
      }
    } finally {
      await releaseReservation();
    }
  }

  @Post('agent/run')
  async runAgent(
    @Body() body: AgentRunRequest,
    @Req() request?: Request,
  ): Promise<{ success: true; data: RunResult }> {
    const { agent, input, threadId, userId, taskType, maxCost, maxTokens, cacheBypass } = resolveAgentRun(body);
    const effectiveAccess = resolveEffectiveRunAccess(request?.agentRunAccess, userId, request);
    const result = await this.orchestrator.run(agent, input, undefined, threadId, effectiveAccess, undefined, {
      ...(taskType ? { taskType } : {}),
      ...(maxCost !== undefined ? { maxCost } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(cacheBypass ? { cacheBypass } : {}),
    });
    return { success: true, data: result };
  }

  @Post('agent/run/stream')
  async runAgentStream(
    @Body() body: AgentRunRequest,
    @Res() response: Response,
    @Req() request?: Request,
  ): Promise<void> {
    const { agent, input, threadId, userId, taskType, maxCost, maxTokens, cacheBypass } = resolveAgentRun(body);
    const effectiveAccess = resolveEffectiveRunAccess(request?.agentRunAccess, userId, request);
    let activeRunId: string | undefined;
    const streamAbort = new AbortController();
    let stepSeq = 0;

    const sseOptions = resolveSseStreamOptions(this.configService);
    const writer = new SseStreamWriter(response, {
      ...sseOptions,
      heartbeatMs: SSE_HEARTBEAT_MS,
      onClose: (reason) => {
        if (reason === 'client_disconnect' || reason === 'slow_client' || reason === 'error') {
          if (!streamAbort.signal.aborted) {
            streamAbort.abort(new Error(`SSE stream closed: ${reason}`));
          }
          if (activeRunId) {
            void this.orchestrator.cancel(activeRunId, effectiveAccess).catch(() => undefined);
          }
        }
      },
    });

    const onClientDisconnect = () => {
      writer.close('client_disconnect');
    };
    request?.on('aborted', onClientDisconnect);

    try {
      const result = await this.orchestrator.run(agent, input, async (event: RuntimeEvent) => {
        if (event.type === 'start') {
          activeRunId = event.runId;
        }
        if (streamAbort.signal.aborted || writer.isClosed()) {
          return;
        }
        if (!response.headersSent) {
          writer.init();
        }
        if (event.type === 'start') {
          await writer.writeEvent('start', { runId: event.runId }, { id: `${stepSeq}:start` });
          return;
        }
        if (event.type === 'delta') {
          await writer.writeEvent('delta', { content: event.content });
          return;
        }
        if (event.type === 'delta_reset') {
          await writer.writeEvent('delta_reset', {});
          return;
        }
        if (event.type === 'warning') {
          await writer.writeEvent('warning', event.warning);
          return;
        }
        if (event.type === 'status') {
          await writer.writeEvent('status', {
            status: event.status,
            ...(event.approval ? { approval: event.approval } : {}),
            ...(event.failure ? { failure: event.failure } : {}),
          }, { id: `${stepSeq}:status:${event.status}` });
          return;
        }
        stepSeq = typeof event.sequence === 'number' ? event.sequence : stepSeq + 1;
        await writer.writeEvent('step', event.step, { id: String(stepSeq) });
      }, threadId, effectiveAccess, streamAbort.signal, {
        ...(taskType ? { taskType } : {}),
        ...(maxCost !== undefined ? { maxCost } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(cacheBypass ? { cacheBypass } : {}),
      });

      if (streamAbort.signal.aborted || writer.isClosed()) {
        return;
      }
      if (!response.headersSent) {
        writer.init();
      }
      await writer.writeEvent('done', { success: true, data: result }, { id: `${stepSeq}:done` });
      await writer.flushAndEnd();
    } catch (error) {
      if (streamAbort.signal.aborted || writer.isClosed()) {
        await writer.flushAndEnd();
        return;
      }
      if (!response.headersSent) {
        throw error;
      }
      await writer.writeEvent('error', {
        success: false,
        message: 'Agent stream failed',
        code: 500,
      });
      await writer.flushAndEnd();
    } finally {
      request?.off('aborted', onClientDisconnect);
    }
  }

  @Post('agent/runs')
  @HttpCode(HttpStatus.ACCEPTED)
  async submitAgentRun(
    @Body() body: AgentRunRequest,
    @Req() request?: Request,
  ) {
    const { agent, input, threadId, userId, taskType, maxCost, maxTokens, cacheBypass } = resolveAgentRun(body);
    const effectiveAccess = resolveEffectiveRunAccess(request?.agentRunAccess, userId, request);
    const runOptions = (taskType || maxCost !== undefined || maxTokens !== undefined || cacheBypass)
      ? {
        ...(taskType ? { taskType } : {}),
        ...(maxCost !== undefined ? { maxCost } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(cacheBypass ? { cacheBypass } : {}),
      }
      : undefined;
    const data = await this.orchestrator.submit(agent, input, threadId, effectiveAccess, runOptions);
    return { success: true as const, data };
  }

  @Get('agent/runs')
  async listAgentRuns(
    @Query('limit') rawLimit?: unknown,
    @Query('offset') rawOffset?: unknown,
    @Req() request?: Request,
  ) {
    const limit = parseNonNegativeInt(rawLimit, 20, 100, 'limit');
    if (limit < 1) {
      throw new BadRequestException('Invalid limit');
    }
    const offset = parseNonNegativeInt(rawOffset, 0, 100_000, 'offset');
    const access = request?.agentRunAccess;
    const runs = await this.orchestrator.list({
      scope: access?.scope,
      agents: access?.agents,
      offset,
      limit,
    });
    return {
      success: true as const,
      data: {
        limit,
        offset,
        items: runs.map(run => ({
          runId: run.runId,
          agent: run.agent,
          threadId: run.threadId,
          status: run.status ?? 'succeeded',
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
          ...(run.usage ? { usage: run.usage } : {}),
          ...(run.cost ? { cost: run.cost } : {}),
          ...(typeof run.modelDurationMs === 'number' ? { modelDurationMs: run.modelDurationMs } : {}),
          ...(run.failure ? { failure: run.failure } : {}),
          ...(run.approval ? { approval: run.approval } : {}),
          ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
          ...(run.rootRunId ? { rootRunId: run.rootRunId } : {}),
        })),
      },
    };
  }

  @Get('agent/runs/:runId')
  async getAgentRun(@Param('runId') runId: string, @Req() request?: Request) {
    const run = await this.orchestrator.find(runId, request?.agentRunAccess);
    if (!run) {
      throw new NotFoundException(`Run "${runId}" does not exist`);
    }
    return { success: true as const, data: toPublicRunDetail(run) };
  }

  @Get('agent/runs/:runId/events')
  async subscribeAgentRunEvents(
    @Param('runId') runId: string,
    @Query('after') rawAfter: unknown,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const queryAfter = parseNonNegativeInt(rawAfter, 0, 1_000_000, 'after');
    const cursor = parseSseResumeCursor(request?.headers?.['last-event-id'], queryAfter);
    const sseOptions = resolveSseStreamOptions(this.configService);
    let unsubscribe: (() => void) | undefined;
    let lastStepSeq = cursor.after;

    await new Promise<void>(async (resolve, reject) => {
      let finished = false;
      let writer: SseStreamWriter;
      const finish = () => {
        if (finished) return;
        finished = true;
        unsubscribe?.();
        writer?.close('end');
        resolve();
      };

      writer = new SseStreamWriter(response, {
        ...sseOptions,
        heartbeatMs: SSE_HEARTBEAT_MS,
        onClose: () => {
          if (!finished) {
            finished = true;
            unsubscribe?.();
            resolve();
          }
        },
      });

      const onRequestClose = () => finish();

      try {
        unsubscribe = await this.orchestrator.subscribe(runId, cursor.after, request.agentRunAccess, (evt) => {
          if (finished || writer.isClosed()) {
            return;
          }
          if (!response.headersSent) {
            writer.init();
          }
          const formatted = formatRunSseEventId(evt, lastStepSeq);
          lastStepSeq = formatted.nextStepSeq;
          const ok = writer.enqueueEvent(evt.event, evt.data, { id: formatted.id });
          if (!ok) {
            finish();
            return;
          }
          if (evt.event === 'done') {
            void writer.flushAndEnd().then(finish);
          }
        });
        if (!finished) {
          request.on('close', onRequestClose);
        }
      } catch (error) {
        writer.close('error');
        reject(error);
      }
    });
  }

  @Post('agent/runs/:runId/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelAgentRun(@Param('runId') runId: string, @Req() request?: Request) {
    const data = await this.orchestrator.cancel(runId, request?.agentRunAccess);
    return { success: true as const, data };
  }

  @Post('agent/runs/:runId/approval')
  @HttpCode(HttpStatus.ACCEPTED)
  async approveAgentRun(
    @Param('runId') runId: string,
    @Body() body: ApprovalDecisionRequest,
    @Req() request?: Request,
  ) {
    if (!body || typeof body !== 'object' || typeof body.approvalId !== 'string' || !UUID_PATTERN.test(body.approvalId) || typeof body.approved !== 'boolean') {
      throw new BadRequestException('approvalId (uuid) and approved (boolean) are required');
    }
    const data = await this.orchestrator.decide(runId, body.approvalId, body.approved, request?.agentRunAccess);
    return { success: true as const, data };
  }

  @Post('skill/:name/invoke')
  async invokeSkill(
    @Param('name') name: string,
    @Body() body: unknown,
    @Req() request?: Request,
  ) {
    const admissionReservation = takeQuotaReservation(request);
    try {
      const access = request?.agentRunAccess;
      if (access?.skills && !access.skills.includes(name)) {
        throw new ForbiddenException(`Skill "${name}" cannot be invoked directly by this caller`);
      }
      const skill = this.skills?.get(name);
      if (!skill) {
        throw new NotFoundException(`Skill "${name}" is not registered`);
      }
      if (!this.executor) {
        throw new NotFoundException('Skill executor is unavailable');
      }
      try {
        const output = await this.executor.invokeSkill(skill, body, {
          scope: access?.scope,
          directInvoke: true,
        });
        return { success: true as const, data: output };
      } catch (error) {
        if (error instanceof CapabilityApprovalRequired || error instanceof CapabilityGuardrailBlocked) {
          throw new ForbiddenException(error.message);
        }
        if (error instanceof CapabilityInputInvalid) {
          throw new BadRequestException(error.message);
        }
        if (error instanceof CapabilityTimeoutError) {
          throw new RequestTimeoutException(error.message);
        }
        throw error;
      }
    } finally {
      if (admissionReservation) {
        await this.quotaService?.settleReservation(admissionReservation, {}).catch(() => undefined);
      }
    }
  }

  @Get('threads')
  async listThreads(
    @Query('limit') rawLimit?: unknown,
    @Query('offset') rawOffset?: unknown,
    @Query('agent') rawAgent?: unknown,
    @Req() request?: Request,
  ) {
    if (!this.checkpointService || !this.threadService) {
      throw new NotFoundException('Thread memory service is unavailable');
    }
    const limit = parseNonNegativeInt(rawLimit, 20, 100, 'limit');
    if (limit < 1) {
      throw new BadRequestException('Invalid limit');
    }
    const offset = parseNonNegativeInt(rawOffset, 0, 100_000, 'offset');
    let agentFilter: string | undefined;
    if (rawAgent !== undefined && rawAgent !== '') {
      if (typeof rawAgent !== 'string' || !ID_PATTERN.test(rawAgent.trim())) {
        throw new BadRequestException('Invalid agent');
      }
      agentFilter = rawAgent.trim();
    }
    const access = request?.agentRunAccess;
    if (agentFilter && access?.agents && !access.agents.includes(agentFilter)) {
      return {
        success: true as const,
        data: { limit, offset, items: [] },
      };
    }
    const checkpoints = await this.checkpointService.list({
      scope: access?.scope,
      ...(agentFilter ? { agent: agentFilter } : {}),
      ...(access?.agents ? { agents: access.agents } : {}),
      offset,
      limit,
    });
    return {
      success: true as const,
      data: {
        limit,
        offset,
        items: checkpoints.map(cp => this.threadService!.toThreadSummary(cp)),
      },
    };
  }

  @Get('threads/:threadId')
  async getThread(
    @Param('threadId') threadId: string,
    @Req() request?: Request,
  ) {
    if (!this.checkpointService || !this.threadService) {
      throw new NotFoundException('Thread memory service is unavailable');
    }
    const access = request?.agentRunAccess;
    const { checkpointId } = this.resolveThreadKey(threadId, access);
    const checkpoint = await this.checkpointService.load(checkpointId);
    if (!checkpoint || !this.canAccessThread(checkpoint, access)) {
      throw new NotFoundException(`Thread "${threadId}" does not exist`);
    }
    return {
      success: true as const,
      data: this.threadService.toThreadDetail(checkpoint),
    };
  }

  @Patch('threads/:threadId')
  async updateThread(
    @Param('threadId') threadId: string,
    @Body() body: { title?: unknown },
    @Req() request?: Request,
  ) {
    if (!this.checkpointService || !this.threadService) {
      throw new NotFoundException('Thread memory service is unavailable');
    }
    if (!body || typeof body !== 'object' || typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 200) {
      throw new BadRequestException('title must be a non-empty string up to 200 characters');
    }
    const nextTitle = body.title.trim();
    const access = request?.agentRunAccess;
    const { checkpointId } = this.resolveThreadKey(threadId, access);

    const updated = await this.checkpointService.runTurn(checkpointId, async () => {
      const checkpoint = await this.checkpointService!.load(checkpointId);
      if (!checkpoint || !this.canAccessThread(checkpoint, access)) {
        throw new NotFoundException(`Thread "${threadId}" does not exist`);
      }
      const next = {
        ...checkpoint,
        title: nextTitle,
        updatedAt: Math.max(Date.now(), (checkpoint.updatedAt || 0) + 1),
      };
      await this.checkpointService!.save(next);
      return next;
    });

    return {
      success: true as const,
      data: this.threadService.toThreadSummary(updated),
    };
  }

  @Post('threads/:threadId/clear')
  @HttpCode(HttpStatus.OK)
  async clearThread(
    @Param('threadId') threadId: string,
    @Req() request?: Request,
  ) {
    if (!this.checkpointService || !this.threadService) {
      throw new NotFoundException('Thread memory service is unavailable');
    }
    const access = request?.agentRunAccess;
    const { checkpointId } = this.resolveThreadKey(threadId, access);

    const cleared = await this.checkpointService.runTurn(checkpointId, async () => {
      const checkpoint = await this.checkpointService!.load(checkpointId);
      if (!checkpoint || !this.canAccessThread(checkpoint, access)) {
        throw new NotFoundException(`Thread "${threadId}" does not exist`);
      }
      const next = {
        ...checkpoint,
        messages: [],
        summary: undefined,
        pinnedConstraints: undefined,
        agents: undefined,
        summarizedCount: 0,
        updatedAt: Math.max(Date.now(), (checkpoint.updatedAt || 0) + 1),
      };
      await this.checkpointService!.save(next);
      return next;
    });

    return {
      success: true as const,
      data: this.threadService.toThreadSummary(cleared),
    };
  }

  @Delete('threads/:threadId')
  async deleteThread(
    @Param('threadId') threadId: string,
    @Req() request?: Request,
  ) {
    if (!this.checkpointService || !this.threadService) {
      throw new NotFoundException('Thread memory service is unavailable');
    }
    const access = request?.agentRunAccess;
    const { publicThreadId, checkpointId } = this.resolveThreadKey(threadId, access);

    await this.checkpointService.runTurn(checkpointId, async () => {
      const checkpoint = await this.checkpointService!.load(checkpointId);
      if (!checkpoint || !this.canAccessThread(checkpoint, access)) {
        throw new NotFoundException(`Thread "${threadId}" does not exist`);
      }
      await this.checkpointService!.delete(checkpointId);
    });

    return {
      success: true as const,
      data: {
        threadId: publicThreadId,
        deleted: true,
      },
    };
  }

  @Get('quota')
  async getQuota(@Req() request?: Request) {
    if (!this.quotaService) {
      throw new NotFoundException('Quota service is unavailable');
    }
    const access = request?.agentRunAccess;
    const data = await this.quotaService.getQuotaStatus({
      scope: access?.scope,
      keyId: access?.keyId,
      userId: access?.userId,
      accessQuota: access?.quota,
    });
    return { success: true as const, data };
  }

  @Get('agent/graph')
  getAgentGraph(@Query('mode') mode?: string): { nodes: unknown; edges: unknown } {
    if (mode === undefined) {
      return this.orchestrator.getGraph();
    }
    if (!isAgentLoopMode(mode)) {
      throw new BadRequestException('Invalid Agent loop mode');
    }
    return this.orchestrator.getGraph(mode);
  }

  @Get('trace/:runId')
  async getTrace(@Param('runId') runId: string, @Req() request?: Request) {
    const run = await this.findTraceOrThrow(runId, request?.agentRunAccess);
    return { success: true, data: run };
  }

  @Get('trace/:runId/usage')
  async getTraceUsage(@Param('runId') runId: string, @Req() request?: Request) {
    const run = await this.findTraceOrThrow(runId, request?.agentRunAccess);
    return {
      success: true,
      data: {
        runId: run.runId,
        usage: run.usage ?? null,
        ...(run.cost ? { cost: run.cost } : {}),
      },
    };
  }

  @Get('tool/list')
  listTools(@Req() request?: Request): Array<{
    name: string;
    description: string;
    inputSchema: unknown;
    source?: string;
    approval?: 'required';
  }> {
    const access = request?.agentRunAccess;
    let allowedToolNames: Set<string> | undefined;
    if (access?.agents && access.admin !== true) {
      allowedToolNames = new Set<string>();
      for (const agent of this.agents.list()) {
        if (!access.agents.includes(agent.name)) continue;
        for (const toolName of agent.tools) {
          allowedToolNames.add(toolName);
        }
      }
    }
    return this.tools.list()
      .filter(tool => !allowedToolNames || allowedToolNames.has(tool.name))
      .map(({ name, description, inputSchema, source, approval }) => ({
        name,
        description,
        inputSchema,
        ...(source ? { source } : {}),
        ...(approval ? { approval } : {}),
      }));
  }

  @Get('agent/list')
  listAgents(@Req() request?: Request) {
    const access = request?.agentRunAccess;
    const allowedAgents = access?.agents;
    const isAdmin = access?.admin === true;
    return this.agents.list()
      .filter((agent) => {
        if (allowedAgents && !allowedAgents.includes(agent.name)) {
          return false;
        }
        if (access && !isAdmin && agent.delegationOnly) {
          return false;
        }
        return true;
      })
      .map(({
        prompt: _prompt,
        promptFile: _promptFile,
        ragFilter: _ragFilter,
        delegates,
        ...publicAgent
      }) => {
        const visibleDelegates = delegates
          ? (allowedAgents && !isAdmin ? delegates.filter(name => allowedAgents.includes(name)) : [...delegates])
          : undefined;
        return {
          ...publicAgent,
          ...(visibleDelegates && visibleDelegates.length > 0 ? { delegates: visibleDelegates } : {}),
        };
      });
  }

  @Get('agent/model-stats')
  async modelStats(@Req() request: Request) {
    if (!request.agentRunAccess?.admin && (request.agentRunAccess || !await this.accessControl?.isLocalAdminBypassAllowed(request))) {
      throw new ForbiddenException('仅管理员可查看进程模型统计');
    }
    const routing = readLlmConfig(this.configService)?.routing;
    const cacheStats = this.cacheService ? await this.cacheService.getStats() : undefined;
    return { success: true, data: {
      strategy: routing?.strategy ?? 'ordered',
      byPurpose: routing?.byPurpose ?? {},
      ...(routing?.tasks ? { tasks: Object.keys(routing.tasks) } : {}),
      ...(routing?.budget ? { budget: routing.budget } : {}),
      items: this.planner?.getModelStats() ?? [],
      ...(cacheStats ? { cache: cacheStats } : {}),
    } };
  }

  @Get('cache/stats')
  async getCacheStats(@Req() request: Request) {
    if (!request.agentRunAccess?.admin && (request.agentRunAccess || !await this.accessControl?.isLocalAdminBypassAllowed(request))) {
      throw new ForbiddenException('仅管理员可查看缓存统计');
    }
    const data = this.cacheService
      ? await this.cacheService.getStats()
      : {
        enabled: false,
        driver: 'memory' as const,
        response: { enabled: false, hits: 0, misses: 0, hitRate: 0, entries: 0, sets: 0, evictions: 0, invalidations: 0, estimatedSavedCost: 0, savedCalls: 0 },
        semantic: { enabled: false, hits: 0, misses: 0, hitRate: 0, entries: 0, sets: 0, evictions: 0, invalidations: 0, estimatedSavedCost: 0, savedCalls: 0 },
        embedding: { enabled: false, hits: 0, misses: 0, hitRate: 0, entries: 0, sets: 0, evictions: 0, invalidations: 0, estimatedSavedCost: 0, savedCalls: 0 },
      };
    return { success: true, data };
  }

  @Post('cache/invalidate')
  @HttpCode(HttpStatus.OK)
  async invalidateCache(@Body() body: CacheInvalidateRequest, @Req() request: Request) {
    if (!request.agentRunAccess?.admin && (request.agentRunAccess || !await this.accessControl?.isLocalAdminBypassAllowed(request))) {
      throw new ForbiddenException('仅管理员可执行缓存失效操作');
    }
    const filter: CacheInvalidateFilter = {};
    if (body && typeof body === 'object') {
      if (body.layer !== undefined) {
        const validLayers = new Set<CacheLayerName | 'all'>(['all', 'response', 'semantic', 'embedding']);
        if (typeof body.layer !== 'string' || !validLayers.has(body.layer as CacheLayerName | 'all')) {
          throw new BadRequestException('Invalid cache layer');
        }
        filter.layer = body.layer as CacheLayerName | 'all';
      }
      if (typeof body.tenant === 'string' && body.tenant.trim()) filter.tenant = body.tenant.trim();
      if (typeof body.permissionHash === 'string' && body.permissionHash.trim()) filter.permissionHash = body.permissionHash.trim();
      if (typeof body.modelVersion === 'string' && body.modelVersion.trim()) filter.modelVersion = body.modelVersion.trim();
      if (typeof body.kbVersion === 'string' && body.kbVersion.trim()) filter.kbVersion = body.kbVersion.trim();
    }
    const removed = this.cacheService
      ? await this.cacheService.invalidate(filter)
      : { response: 0, semantic: 0, embedding: 0 };
    return { success: true, data: { removed } };
  }

  @Get('agent/config')
  async getAgentConfig(): Promise<AgentConfigResponse> {
    const ai = this.configService.get<Record<string, unknown>>('ai');
    const llm = (ai?.llm ?? this.configService.get('ai.llm')) as { default?: unknown; models?: unknown } | undefined;
    const embedding = (ai?.embedding ?? this.configService.get('ai.embedding')) as {
      default?: unknown; models?: unknown;
    } | undefined;
    const mcp = (ai?.mcp ?? this.configService.get('ai.mcp')) as { enabled?: unknown; servers?: unknown } | undefined;
    const ragOptions = resolveRagOptions(this.configService);
    const ragSource = (ragOptions.source ?? this.configService.get('ai.rag.source')) as {
      driver?: unknown; collection?: unknown;
    } | undefined;
    const vectorConfig = ((ai?.store as Record<string, unknown> | undefined)?.vector
      ?? this.configService.get('ai.store.vector')) as {
      driver?: unknown; namespace?: unknown; dimensions?: unknown;
    } | string | undefined;

    const modelNames = (value: unknown): string[] => (
      value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []
    );
    const defaultLlm = typeof llm?.default === 'string' && llm.default.trim() ? llm.default.trim() : null;
    const defaultEmbedding = typeof embedding?.default === 'string' && embedding.default.trim()
      ? embedding.default.trim() : null;
    const wikiModel = typeof ragOptions.wiki?.model === 'string' && ragOptions.wiki.model.trim()
      ? ragOptions.wiki.model.trim() : defaultLlm;

    const sourceDriver = ragSource?.driver === 'mysql' ? 'mysql' : 'file';
    const vectorObj = vectorConfig && typeof vectorConfig === 'object' ? vectorConfig : undefined;
    const vectorDriver = vectorObj?.driver === 'mysql' || vectorObj?.driver === 'qdrant' ? vectorObj.driver : 'file';
    const guardrail = resolveGuardrailRuleSet(this.configService);
    const fullGuardrail = resolveGuardrailConfig(this.configService);
    const quotaConfig = resolveQuotaConfig(this.configService);
    const pricingModels = listConfiguredPricingModels(this.configService);

    const llmConfig = readLlmConfig(this.configService);
    const llmFallbacks = Array.isArray(llmConfig?.fallbacks)
      ? llmConfig.fallbacks.filter((name): name is string => typeof name === 'string' && Boolean(name.trim())).map(name => name.trim())
      : [];
    const llmCircuitBreaker = llmConfig?.circuitBreaker !== undefined
      ? resolveCircuitBreakerConfig(this.configService, llmFallbacks.length > 0)
      : undefined;

    const toolGuard = resolveToolGuardOptions(this.configService);
    const httpTool = resolveHttpToolOptions(this.configService);
    const sqlTool = resolveSqlToolOptions(this.configService);
    const memoryMaxContextTokens = resolveMemoryMaxContextTokens(this.configService);
    const memorySummarization = resolveMemorySummarizationOptions(this.configService);

    return {
      threadEnabled: resolveThreadEnabled(this.configService),
      maxIterations: resolveMaxIterations(this.configService),
      toolConcurrency: resolveToolConcurrency(this.configService),
      memory: {
        maxTurns: resolveMemoryMaxTurns(this.configService),
        ...(memoryMaxContextTokens !== undefined ? { maxContextTokens: memoryMaxContextTokens } : {}),
        ...(memorySummarization.enabled ? {
          summarization: {
            enabled: true,
            ...(memorySummarization.model ? { model: memorySummarization.model } : {}),
            triggerTokens: memorySummarization.triggerTokens,
            keepRecentMessages: memorySummarization.keepRecentMessages,
            maxSummaryChars: memorySummarization.maxSummaryChars,
          },
        } : {}),
        ...(this.longTermMemory?.isEnabled() ? {
          longTerm: this.longTermMemory.getPublicSummary(),
        } : {}),
      },
      tools: {
        timeoutMs: toolGuard.timeoutMs,
        maxOutputChars: toolGuard.maxOutputChars,
        http: {
          enabled: httpTool.enabled,
          allowedHosts: httpTool.allowedHosts,
          allowedMethods: httpTool.allowedMethods,
          allowPrivateNetworks: httpTool.allowPrivateNetworks,
          timeoutMs: httpTool.timeoutMs,
          maxResponseBytes: httpTool.maxResponseBytes,
        },
        sql: {
          enabled: sqlTool.enabled,
          maxRows: sqlTool.maxRows,
          timeoutMs: sqlTool.timeoutMs,
          ...(sqlTool.allowedTables.length ? { allowedTables: sqlTool.allowedTables } : {}),
        },
      },
      llm: {
        default: defaultLlm,
        models: modelNames(llm?.models),
        ...(llmFallbacks.length ? { fallbacks: llmFallbacks } : {}),
        ...(pricingModels.length ? { pricingModels } : {}),
        ...(llmConfig?.routing ? {
          routing: {
            strategy: llmConfig.routing.strategy ?? 'ordered',
            ...(llmConfig.routing.byPurpose ? { byPurpose: llmConfig.routing.byPurpose } : {}),
            ...(llmConfig.routing.tasks ? { tasks: Object.keys(llmConfig.routing.tasks) } : {}),
            ...(llmConfig.routing.budget ? {
              budget: {
                enabled: llmConfig.routing.budget.enabled !== false,
                warningThresholdRatio: llmConfig.routing.budget.warningThresholdRatio ?? 0.8,
                action: llmConfig.routing.budget.action ?? 'downgrade_and_warn',
                ...(llmConfig.routing.budget.downgradeModels ? { downgradeModels: llmConfig.routing.budget.downgradeModels } : {}),
              },
            } : {}),
          },
        } : {}),
        ...(llmCircuitBreaker ? { circuitBreaker: llmCircuitBreaker } : {}),
      },
      ...(this.cacheService?.isEnabled() ? {
        cache: this.cacheService.getPublicConfigSummary(),
      } : {}),
      ...(() => {
        const taskBudgetCfg = resolveTaskCostBudgetConfig(this.configService);
        return taskBudgetCfg.maxCostPerTask !== undefined || taskBudgetCfg.maxTokensPerTask !== undefined
          ? { taskCostBudget: taskBudgetCfg }
          : {};
      })(),
      embedding: {
        default: defaultEmbedding,
        models: modelNames(embedding?.models),
      },
      rag: {
        mode: ragOptions.mode,
        topK: ragOptions.topK,
        chunk: {
          size: ragOptions.chunk.size,
          overlap: ragOptions.chunk.overlap,
          ...(ragOptions.chunk.strategy && ragOptions.chunk.strategy !== 'fixed'
            ? { strategy: ragOptions.chunk.strategy } : {}),
          ...(ragOptions.chunk.prependHeading === true ? { prependHeading: true } : {}),
        },
        tool: ragOptions.tool,
        wiki: { model: wikiModel },
        source: {
          driver: sourceDriver,
          ...(sourceDriver === 'mysql'
            ? { collection: typeof ragSource?.collection === 'string' ? ragSource.collection : 'default' }
            : {}),
        },
        vector: {
          driver: vectorDriver,
          ...(vectorDriver !== 'file'
            ? { namespace: typeof vectorObj?.namespace === 'string' ? vectorObj.namespace : 'default' }
            : {}),
          ...(vectorDriver === 'qdrant' && typeof vectorObj?.dimensions === 'number'
            ? { dimensions: vectorObj.dimensions } : {}),
        },
        ...(ragOptions.rerank.enabled ? {
          rerank: {
            enabled: true,
            provider: ragOptions.rerank.use ? ('custom' as const) : ragOptions.rerank.provider,
            ...(ragOptions.rerank.model ? { model: ragOptions.rerank.model } : {}),
            ...(ragOptions.rerank.candidateTopK !== undefined ? { candidateTopK: ragOptions.rerank.candidateTopK } : {}),
            ...(ragOptions.rerank.minScore !== undefined ? { minScore: ragOptions.rerank.minScore } : {}),
            fallbackOnError: ragOptions.rerank.fallbackOnError,
          },
        } : {}),
        ...(ragOptions.acl.enforceScope ? {
          acl: {
            enforceScope: true,
            scopeField: ragOptions.acl.scopeField,
            ...(ragOptions.acl.publicScopeValue ? { publicScopeValue: ragOptions.acl.publicScopeValue } : {}),
            denyUnscoped: ragOptions.acl.denyUnscoped,
          },
        } : {}),
        ...(ragOptions.tagging.enabled ? {
          tagging: {
            enabled: true,
            rulesCount: ragOptions.tagging.rules.filter(r => r.enabled !== false).length,
            llmEnabled: ragOptions.tagging.llm.enabled,
            ...(ragOptions.tagging.llm.model ? { llmModel: ragOptions.tagging.llm.model } : {}),
            ...(ragOptions.tagging.llm.enabled ? { llmLevel: ragOptions.tagging.llm.level } : {}),
            ...(ragOptions.tagging.llm.taxonomy.length ? { taxonomyCount: ragOptions.tagging.llm.taxonomy.length } : {}),
            ...(ragOptions.tagging.llm.strictTaxonomy ? { strictTaxonomy: true } : {}),
            ...(ragOptions.tagging.use ? { hasCustomTagger: true } : {}),
          },
        } : {}),
        ...(ragOptions.parsers.hasCustom ? {
          parsers: {
            maxFileSizeBytes: ragOptions.parsers.maxFileSizeBytes,
            hasCustom: true,
            ...(ragOptions.parsers.byExtension ? { customExtensions: Object.keys(ragOptions.parsers.byExtension) } : {}),
          },
        } : {}),
      },
      mcp: (() => {
        const mcpServer = loadMcpServerConfig(this.configService);
        return {
          enabled: Boolean(mcp?.enabled),
          servers: Array.isArray(mcp?.servers)
            ? mcp.servers
              .map(server => (server && typeof server === 'object' && typeof (server as { name?: unknown }).name === 'string'
                ? (server as { name: string }).name.trim() : ''))
              .filter(Boolean)
            : [],
          ...(mcpServer.enabled ? {
            server: {
              enabled: true,
              name: mcpServer.name,
              version: mcpServer.version,
              endpoint: '/api/ai/mcp',
              exposeSkills: mcpServer.exposeSkills,
              exposeAgents: mcpServer.exposeAgents,
              exposeTools: mcpServer.exposeTools,
              exposeResources: mcpServer.exposeResources,
              exposePrompts: mcpServer.exposePrompts,
              hasTokens: Object.keys(mcpServer.tokens).length > 0,
            },
          } : {}),
        };
      })(),
      guardrail: {
        enabled: Boolean(
          guardrail.blockedKeywords?.length
          || guardrail.blockedPatterns?.length
          || fullGuardrail.output.enabled
          || fullGuardrail.toolOutput.enabled
          || fullGuardrail.toolInput.enabled
          || fullGuardrail.pii.enabled,
        ),
        ...(fullGuardrail.output.enabled ? {
          output: { enabled: true, action: fullGuardrail.output.action },
        } : {}),
        ...(fullGuardrail.toolOutput.enabled ? {
          toolOutput: { enabled: true, action: fullGuardrail.toolOutput.action },
        } : {}),
        ...(fullGuardrail.toolInput.enabled ? {
          toolInput: { enabled: true },
        } : {}),
        ...(fullGuardrail.pii.enabled ? {
          pii: {
            enabled: true,
            mode: fullGuardrail.pii.mode,
            types: fullGuardrail.pii.types,
            scopes: fullGuardrail.pii.scopes,
          },
        } : {}),
      },
      ...(quotaConfig.enabled ? {
        quota: {
          enabled: true,
          driver: quotaConfig.store.driver,
          hasDefault: Boolean(
            quotaConfig.default.qps
            || quotaConfig.default.rpm
            || quotaConfig.default.dailyTokens
            || quotaConfig.default.dailyCost,
          ),
          scopes: Object.keys(quotaConfig.scopes),
          keys: Object.keys(quotaConfig.keys),
          agents: Object.keys(quotaConfig.agents),
        },
      } : {}),
      ...(this.accessControl ? {
        access: await this.accessControl.getPublicConfigSummary(),
      } : {}),
      ...(this.telemetry?.isEnabled() ? {
        observability: this.telemetry.getPublicSummary(),
      } : {}),
      ...(this.triggers?.isEnabled() ? {
        triggers: this.triggers.getPublicSummary(),
      } : {}),
    };
  }

  private async enrichChatMessages(messages: LlmMessage[]): Promise<LlmMessage[]> {
    const out: LlmMessage[] = [];
    for (const msg of messages) {
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        out.push({
          role: 'user',
          content: await enrichMultimodalContent(msg.content),
        });
      } else {
        out.push(msg);
      }
    }
    return out;
  }

  private inspectChatInputMessages(
    messages: LlmMessage[],
  ): { blocked: true; reason: string } | { blocked: false; messages: LlmMessage[] } {
    if (!this.guardrail) {
      return { blocked: false, messages };
    }
    const processed: LlmMessage[] = [];
    for (const msg of messages) {
      if (msg.role === 'user') {
        const plain = extractPlainTextFromContent(msg.content);
        const inspected = this.guardrail.inspectInput(plain);
        if (!inspected.safe) {
          return { blocked: true, reason: inspected.reason || '输入内容触发安全规则，已被拦截。' };
        }
        if (typeof msg.content === 'string') {
          processed.push(inspected.redacted ? { ...msg, content: inspected.value } : msg);
        } else if (inspected.redacted) {
          processed.push({
            role: 'user',
            content: mapTextParts(msg.content, (text) => {
              const partCheck = this.guardrail!.inspectInput(text);
              return partCheck.safe && partCheck.redacted ? partCheck.value : text;
            }),
          });
        } else {
          processed.push(msg);
        }
      } else {
        processed.push(msg);
      }
    }
    return { blocked: false, messages: processed };
  }

  private applyChatOutputGuardrail(result: LlmChatResult): LlmChatResult {
    if (!this.guardrail || typeof result.output !== 'string') {
      return result;
    }
    const inspected = this.guardrail.inspectOutput(result.output);
    if (!inspected.safe || inspected.redacted) {
      return {
        ...result,
        output: inspected.value,
        ...(result.message ? { message: { ...result.message, content: inspected.value } } : {}),
      };
    }
    return result;
  }

  private canAccessThread(
    checkpoint: { scope?: string; agent?: string; agents?: string[] },
    access?: AgentRunAccess,
  ): boolean {
    if (checkpoint.scope !== access?.scope) {
      return false;
    }
    if (access?.agents) {
      if (checkpoint.agent && !access.agents.includes(checkpoint.agent)) {
        return false;
      }
      if (Array.isArray(checkpoint.agents) && checkpoint.agents.some(name => !access.agents!.includes(name))) {
        return false;
      }
    }
    return true;
  }

  private resolveThreadKey(
    threadId: string,
    access?: AgentRunAccess,
  ): { publicThreadId: string; checkpointId: string } {
    if (typeof threadId !== 'string' || !ID_PATTERN.test(threadId.trim())) {
      throw new BadRequestException('Invalid threadId');
    }
    const publicThreadId = threadId.trim();
    if (access?.scope === undefined && isScopedCheckpointKey(publicThreadId)) {
      throw new BadRequestException('Invalid threadId');
    }
    return {
      publicThreadId,
      checkpointId: computeScopedCheckpointId(access?.scope, publicThreadId),
    };
  }

  private async findTraceOrThrow(runId: string, access?: AgentRunAccess) {
    if (access && (runId === 'latest' || runId === 'runId' || !ID_PATTERN.test(runId))) {
      throw new HttpException({
        success: false,
        message: `Trace "${runId}" does not exist`,
        code: 40402,
      }, HttpStatus.OK);
    }
    const run = await this.trace.load(runId);
    if (!run || run.scope !== access?.scope || (access?.agents && !access.agents.includes(run.agent))) {
      throw new HttpException({
        success: false,
        message: `Trace "${runId}" does not exist`,
        code: 40402,
      }, HttpStatus.OK);
    }
    const { scope: _scope, workerId: _workerId, leaseExpiresAt: _lease, continuation: _continuation,
      admissionReservation: _admission, quotaSettlements: _settlements, ...trace } = run;
    return trace;
  }
}

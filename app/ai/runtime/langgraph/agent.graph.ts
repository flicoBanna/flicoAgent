import { randomUUID } from 'node:crypto';
import { END, START, StateGraph } from '@langchain/langgraph';
import type { StructuredTool } from '@langchain/core/tools';
import type { LlmGenerationOptions, RoutingTaskType } from '../../../config/bootstrap-options';
import type { AgentLoopMode } from '../../agent/agent.interface';
import type {
  BudgetAlert,
  CacheHitInfo,
  ExecutionResult,
  LlmFallbackEvent,
  LlmMessage,
  LlmToolMessage,
  ModelCallPurpose,
  RoutingDecision,
  TokenUsage,
} from '../../contracts';
import type { QuotaReservation } from '../../governance/quota.interface';
import { CapabilityApprovalRequired, ExecutorService } from '../../tool/executor.service';
import { computeStableToolCallId } from '../../tool/tool-ledger';
import { isTokenUsage } from '../../trace/token-usage';
import type { ContextBudgetBreakdown } from '../internal/context-budget';
import type { ResolvedLlm } from '../internal/load-llm-config';
import { sanitizeLlmFallbackMessage } from '../internal/llm-circuit-breaker';
import { DEFAULT_TOOL_CONCURRENCY } from '../internal/load-runtime-config';
import type { RoutingBudgetContext } from '../internal/model-routing';
import {
  buildStructuredOutputRepairPrompt,
  DEFAULT_MAX_OUTPUT_RETRIES,
  validateStructuredOutput,
} from '../internal/structured-output';
import type {
  CandidateModelAdaptation,
  LangChainPlannerService,
  LangChainToolCall,
  PlannerCacheOptions,
} from '../langchain/langchain-planner.service';
import {
  AgentStateAnnotation,
  type AgentStateType,
  type AgentStateUpdate,
  type GraphStep,
} from './agent.state';

export type AgentGraphNodeHandler = (
  state: AgentStateType,
  deps: Partial<AgentGraphDeps>,
) => Promise<AgentStateUpdate> | AgentStateUpdate;

export type AgentGraphRouteResolver = (
  state: AgentStateType,
  defaultTarget: string,
) => string;

export interface AgentGraphRouterExtension {
  /** 条件路由目标集合（允许返回 `'__end__'` 表示 END 或任意内置/自定义节点名） */
  targets: string[];
  route: AgentGraphRouteResolver;
}

export interface AgentGraphExtension {
  /** 扩展名 */
  name?: string;
  /** 可选自定义起始节点（覆盖 START -> plan / make-plan，审批恢复时仍从 execute 恢复） */
  entryNode?: string;
  /** 业务插拔节点表 */
  nodes?: Record<string, AgentGraphNodeHandler>;
  /** 固定有向边（支持 `'__end__'` 或 END 映射） */
  edges?: Array<{ from: string; to: string }>;
  /** 可插拔条件路由表：键为源节点名，允许包装内置节点默认路由或绑定自定义节点 */
  routers?: Record<string, AgentGraphRouterExtension>;
}

export interface GraphNodeCheckpoint {
  node: string;
  nextNode: string;
  iteration: number;
  maxIterations: number;
  messages: LlmMessage[];
  toolCalls?: LangChainToolCall[];
  executionResults: ExecutionResult[];
  resumeIndex: number;
  taskPlan: string[];
  taskIndex: number;
  previousDraft?: string;
  reflectionRevisions: number;
  finalAnswer?: string;
  structuredOutput?: unknown;
  outputRepairRetries: number;
  outputValidationDone: boolean;
  outputValidationError?: { code: string; message: string };
  isMaxIterationError: boolean;
  custom: Record<string, unknown>;
}

export interface AgentGraphDeps {
  planner: LangChainPlannerService;
  executor: ExecutorService;
  allowed?: { skills: string[]; tools: string[] };
  executeCall?: (call: LangChainToolCall, options?: { approved?: boolean; iteration?: number; callIndex?: number }) => Promise<ExecutionResult>;
  requiresApproval?: (call: LangChainToolCall) => boolean;
  toolConcurrency?: number;
  takeModelCall?: () => boolean;
  runId: string;
  agentName: string;
  agentModel?: string;
  agentFallbacks?: string[];
  agentLlmOptions?: LlmGenerationOptions;
  taskType?: RoutingTaskType;
  outputSchema?: Record<string, unknown>;
  maxOutputRetries?: number;
  mode?: AgentLoopMode;
  maxReflectionRevisions?: number;
  signal?: AbortSignal;
  startFromExecute?: boolean;
  /** 从任意指定节点恢复执行（用于后台任务崩溃接管） */
  startNode?: string;
  onDelta?: (content: string) => void | Promise<void>;
  resetDelta?: () => void | Promise<void>;
  recordStep?: (step: GraphStep) => Promise<void> | void;
  onNodeCheckpoint?: (snapshot: GraphNodeCheckpoint) => Promise<void> | void;
  /** 每次模型调用前执行单次任务成本上限校验并返回预算上下文（用于智能路由降级/提示与输出裁剪） */
  beforeTaskCostCheck?: (ctx: {
    stage: string;
    iteration: number;
    model?: string;
    estimatedPromptTokens: number;
    maxTokens?: number;
  }) => Promise<{ maxTokens?: number; budgetContext?: RoutingBudgetContext } | undefined>;
  /** 每次模型调用完成后向单次任务成本预算入账并上报路由/预警信息 */
  afterTaskCostRecord?: (ctx: {
    stage: string;
    iteration: number;
    model?: string;
    usage?: TokenUsage | null;
    routing?: RoutingDecision;
    budgetWarning?: BudgetAlert;
    cache?: CacheHitInfo;
  }) => Promise<void> | void;
  /** 解析本次模型调用的缓存隔离上下文 */
  resolveCacheContext?: (ctx: {
    stage: string;
    iteration: number;
    hasTools: boolean;
  }) => Promise<PlannerCacheOptions | undefined> | PlannerCacheOptions | undefined;
  prepareModelInput?: (
    messages: LlmMessage[],
    tools: StructuredTool[],
    stage: string,
    modelKey?: string,
  ) => { messages: LlmMessage[]; compacted?: boolean; breakdown?: ContextBudgetBreakdown };
  prepareForModel?: (
    modelKey: string,
    resolved: ResolvedLlm,
    messages: LlmMessage[],
    tools: StructuredTool[],
    stage: string,
  ) => CandidateModelAdaptation<StructuredTool>;
  beforeModelBudgetReserve?: (ctx: {
    stage: string;
    iteration: number;
    model?: string;
    estimatedPromptTokens: number;
    maxTokens?: number;
  }) => Promise<QuotaReservation | undefined>;
  afterModelBudgetSettle?: (
    reservation: QuotaReservation | undefined,
    actual: { model?: string; usage?: TokenUsage | null },
  ) => Promise<void>;
  maintainModelBudget?: (reservation?: QuotaReservation) => Promise<{ signal: AbortSignal; stop: () => void } | undefined> | undefined;
  onBeforeModelCall?: (ctx: { stage: string; iteration: number; messages: LlmMessage[]; tools: StructuredTool[]; model?: string; breakdown?: ContextBudgetBreakdown }) => Promise<void> | void;
  onAfterModelCall?: (ctx: { stage: string; iteration: number; model?: string; usage?: TokenUsage | null; durationMs: number; hasToolCalls: boolean }) => Promise<void> | void;
  onBeforeToolCall?: (ctx: { call: LangChainToolCall; iteration: number }) => Promise<void> | void;
  onAfterToolCall?: (ctx: { call: LangChainToolCall; iteration: number; result: ExecutionResult; durationMs: number }) => Promise<void> | void;
  graphExtension?: AgentGraphExtension;
}

function buildFallbackStep(
  node: NonNullable<GraphStep['node']>,
  iteration: number,
  event: LlmFallbackEvent,
): GraphStep {
  return {
    type: 'fallback',
    node,
    planner: 'langchain',
    iteration,
    name: `${event.fromModel}->${event.toModel}`,
    model: event.toModel,
    output: {
      fromModel: event.fromModel,
      toModel: event.toModel,
      reason: event.reason,
      ...(event.statusCode !== undefined ? { statusCode: event.statusCode } : {}),
      ...(event.circuitState ? { circuitState: event.circuitState } : {}),
      attempt: event.attempt,
    },
    error: {
      code: event.code,
      message: sanitizeLlmFallbackMessage(event),
    },
    timestamp: new Date().toISOString(),
  };
}

function serializeObservation(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  const serialized = JSON.stringify(value);
  return serialized === undefined ? String(value) : serialized;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    if (signal.reason instanceof Error) {
      throw signal.reason;
    }
    const err = new Error('Agent execution aborted');
    err.name = 'AbortError';
    throw err;
  }
}

function resolveNextTargetForNode(
  node: string,
  defaultTarget: string,
  state: AgentStateType,
  deps?: Partial<AgentGraphDeps>,
): string {
  const ext = deps?.graphExtension;
  const normalizedDefault = defaultTarget === END ? '__end__' : defaultTarget;
  const fixedEdge = ext?.edges?.find(e => e.from === node);
  if (fixedEdge) {
    return fixedEdge.to === END ? '__end__' : fixedEdge.to;
  }
  const router = ext?.routers?.[node];
  if (router) {
    const routed = router.route(state, normalizedDefault);
    return routed === END ? '__end__' : routed;
  }
  return normalizedDefault;
}

async function emitNodeCheckpoint(
  deps: Partial<AgentGraphDeps> | undefined,
  node: string,
  defaultNextNode: string,
  prevState: AgentStateType,
  update: AgentStateUpdate,
): Promise<void> {
  if (typeof deps?.onNodeCheckpoint !== 'function') {
    return;
  }
  const mergedState = {
    ...prevState,
    ...update,
    custom: {
      ...(prevState.custom ?? {}),
      ...((update as { custom?: Record<string, unknown> }).custom ?? {}),
    },
  } as AgentStateType;
  const nextNode = resolveNextTargetForNode(node, defaultNextNode, mergedState, deps);
  await deps.onNodeCheckpoint({
    node,
    nextNode,
    iteration: mergedState.iteration,
    maxIterations: mergedState.maxIterations,
    messages: mergedState.messages,
    ...(mergedState.toolCalls ? { toolCalls: mergedState.toolCalls } : {}),
    executionResults: mergedState.executionResults ?? [],
    resumeIndex: mergedState.resumeIndex ?? 0,
    taskPlan: mergedState.taskPlan ?? [],
    taskIndex: mergedState.taskIndex ?? 0,
    ...(mergedState.previousDraft !== undefined ? { previousDraft: mergedState.previousDraft } : {}),
    reflectionRevisions: mergedState.reflectionRevisions ?? 0,
    ...(mergedState.finalAnswer !== undefined ? { finalAnswer: mergedState.finalAnswer } : {}),
    ...(mergedState.structuredOutput !== undefined ? { structuredOutput: mergedState.structuredOutput } : {}),
    outputRepairRetries: mergedState.outputRepairRetries ?? 0,
    outputValidationDone: Boolean(mergedState.outputValidationDone),
    ...(mergedState.outputValidationError ? { outputValidationError: mergedState.outputValidationError } : {}),
    isMaxIterationError: Boolean(mergedState.isMaxIterationError),
    custom: mergedState.custom ?? {},
  });
}

function estimateRoughPromptTokens(messages: readonly LlmMessage[]): number {
  let total = 0;
  for (const m of messages) {
    const textLen = typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content ?? '').length;
    total += Math.max(4, Math.ceil(textLen / 3));
  }
  return Math.max(1, total);
}

async function planWithBudget<TResult extends {
  model?: string;
  usage?: TokenUsage;
  routing?: RoutingDecision;
  budgetWarning?: BudgetAlert;
  cache?: CacheHitInfo;
}>(
  deps: Partial<AgentGraphDeps> | undefined,
  stage: string,
  iteration: number,
  prepared: { messages: LlmMessage[]; breakdown?: ContextBudgetBreakdown },
  invoke: (budgetCap: {
    maxTokens?: number;
    hardBudgetTokens?: number;
    signal?: AbortSignal;
    budgetContext?: RoutingBudgetContext;
  }) => Promise<TResult>,
): Promise<TResult> {
  const estimatedPromptTokens = prepared.breakdown?.totalPromptTokens ?? estimateRoughPromptTokens(prepared.messages);
  const stagePurposeMap: Record<string, ModelCallPurpose> = {
    plan: 'plan',
    'make-plan': 'make_plan',
    review: 'review',
    synthesize: 'synthesize',
    'validate-output': 'output_repair',
  };
  const previewModel = deps?.agentModel ?? deps?.planner?.previewRoutingModel?.(prepared.messages, [], {
    fallbacks: deps.agentFallbacks,
    purpose: stagePurposeMap[stage] ?? 'plan',
    maxTokens: deps.agentLlmOptions?.maxTokens,
    taskType: deps.taskType,
    outputSchema: (stage === 'plan' || stage === 'synthesize' || stage === 'validate-output') ? deps.outputSchema : undefined,
    hasKnowledgeContext: prepared.messages.some(m => m.role === 'tool'),
  });
  const taskCostCheck = await deps?.beforeTaskCostCheck?.({
    stage,
    iteration,
    model: previewModel ?? deps.agentModel,
    estimatedPromptTokens,
    maxTokens: deps.agentLlmOptions?.maxTokens,
  });
  const effectiveRequestedMaxTokens = taskCostCheck?.maxTokens ?? deps?.agentLlmOptions?.maxTokens;
  const reservation = await deps?.beforeModelBudgetReserve?.({
    stage,
    iteration,
    model: deps.agentModel,
    estimatedPromptTokens,
    maxTokens: effectiveRequestedMaxTokens,
  });
  let settledModel = deps?.agentModel;
  let settledUsage: TokenUsage | null | undefined;
  let settledRouting: RoutingDecision | undefined;
  let settledWarning: BudgetAlert | undefined;
  let settledCache: CacheHitInfo | undefined;
  let lease: { signal: AbortSignal; stop: () => void } | undefined;
  try {
    lease = await deps?.maintainModelBudget?.(reservation);
    const approvedTokens = reservation?.approvedTokens;
    let cappedMaxTokens = effectiveRequestedMaxTokens;
    if (typeof approvedTokens === 'number' && Number.isFinite(approvedTokens) && approvedTokens > 0) {
      const remainingOutput = Math.floor(approvedTokens) - estimatedPromptTokens;
      if (remainingOutput < 1) {
        const err = new Error(
          `Remaining hard token budget (${Math.floor(approvedTokens)}) is insufficient for prompt (${estimatedPromptTokens}) and output`,
        );
        throw Object.assign(err, { status: 429, code: 'QUOTA_EXCEEDED' });
      }
      cappedMaxTokens = cappedMaxTokens !== undefined
        ? Math.min(cappedMaxTokens, remainingOutput)
        : remainingOutput;
    }
    const result = await invoke({
      ...(lease ? { signal: deps?.signal ? AbortSignal.any([deps.signal, lease.signal]) : lease.signal } : {}),
      ...(cappedMaxTokens !== undefined ? { maxTokens: cappedMaxTokens } : {}),
      ...(approvedTokens !== undefined ? { hardBudgetTokens: approvedTokens } : {}),
      ...(taskCostCheck?.budgetContext ? { budgetContext: taskCostCheck.budgetContext } : {}),
    });
    settledModel = result.model ?? deps?.agentModel;
    settledUsage = isTokenUsage(result.usage) ? result.usage : null;
    settledRouting = result.routing;
    settledWarning = result.budgetWarning;
    settledCache = result.cache;
    return result;
  } finally {
    lease?.stop();
    await deps?.afterModelBudgetSettle?.(reservation, {
      model: settledModel,
      usage: settledUsage,
    });
    await deps?.afterTaskCostRecord?.({
      stage,
      iteration,
      model: settledModel,
      usage: settledUsage,
      routing: settledRouting,
      budgetWarning: settledWarning,
      cache: settledCache,
    });
  }
}

async function startModelCall(
  state: AgentStateType,
  deps: Partial<AgentGraphDeps>,
  node: GraphStep['node'],
): Promise<AgentStateUpdate | undefined> {
  throwIfAborted(deps.signal);
  const iteration = state.iteration + 1;
  const exceededIterations = iteration > state.maxIterations;
  if (!exceededIterations && (!deps.takeModelCall || deps.takeModelCall())) {
    return undefined;
  }

  const error = exceededIterations
    ? { code: 'MAX_ITERATIONS', message: `Agent reached the maximum of ${state.maxIterations} iterations` }
    : { code: 'DELEGATE_BUDGET_EXCEEDED', message: 'Agent tree reached its model call budget' };
  const output = state.finalAnswer ?? state.previousDraft ?? error.message;
  const step: GraphStep = {
    type: 'final', node, iteration: Math.min(iteration, state.maxIterations),
    output, error, timestamp: new Date().toISOString(),
  };
  await deps.recordStep?.(step);
  return { iteration, finalAnswer: output, isMaxIterationError: true, steps: [step] };
}

function parseJson(text: string): unknown {
  const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  try {
    return JSON.parse(fenced?.[1] ?? text);
  } catch {
    return undefined;
  }
}

function createTextStage(
  node: 'make-plan' | 'review' | 'synthesize',
  deps: Partial<AgentGraphDeps>,
  instruction: (state: AgentStateType) => string,
  interpret: (text: string, state: AgentStateType) => {
    update: AgentStateUpdate;
    output?: unknown;
    error?: GraphStep['error'];
  },
) {
  return async (state: AgentStateType): Promise<AgentStateUpdate> => {
    if (!deps.planner) {
      return { finalAnswer: '' };
    }
    const halted = await startModelCall(state, deps, node);
    if (halted) {
      return halted;
    }

    const iteration = state.iteration + 1;
    const rawMessages: LlmMessage[] = [...state.messages, { role: 'user', content: instruction(state) }];
    const prepared = deps.prepareModelInput
      ? deps.prepareModelInput(rawMessages, [], node)
      : { messages: rawMessages };
    const purposeMap: Record<'make-plan' | 'review' | 'synthesize', ModelCallPurpose> = {
      'make-plan': 'make_plan',
      review: 'review',
      synthesize: 'synthesize',
    };
    const purpose = purposeMap[node];
    await deps.onBeforeModelCall?.({
      stage: node,
      iteration,
      messages: prepared.messages,
      tools: [],
      model: deps.agentModel,
      breakdown: prepared.breakdown,
    });
    const fallbackSteps: GraphStep[] = [];
    const cacheContext = await deps.resolveCacheContext?.({ stage: node, iteration, hasTools: false });
    const hasKnowledgeContext = state.messages.some(m => m.role === 'tool');
    const startedAt = Date.now();
    const result = await planWithBudget(deps, node, iteration, prepared, budgetCap => deps.planner!.plan(
      rawMessages,
      [],
      {
        model: deps.agentModel,
        ...(deps.agentFallbacks ? { fallbacks: deps.agentFallbacks } : {}),
        ...(deps.agentLlmOptions ?? {}),
        ...(budgetCap.maxTokens !== undefined ? { maxTokens: budgetCap.maxTokens } : {}),
        ...(budgetCap.hardBudgetTokens !== undefined ? { hardBudgetTokens: budgetCap.hardBudgetTokens } : {}),
        ...(budgetCap.budgetContext ? { budgetContext: budgetCap.budgetContext } : {}),
        ...(deps.taskType ? { taskType: deps.taskType } : {}),
        ...(node === 'synthesize' && deps.outputSchema ? { outputSchema: deps.outputSchema } : {}),
        ...(hasKnowledgeContext ? { hasKnowledgeContext: true } : {}),
        ...(cacheContext ? { cacheContext } : {}),
        purpose,
        signal: budgetCap.signal ?? deps.signal,
        ...(deps.prepareForModel ? {
          prepareForModel: (modelKey, resolved, msgs, tools) => deps.prepareForModel!(modelKey, resolved, msgs, tools, node),
        } : {}),
        ...(node === 'synthesize' && !deps.outputSchema ? { onDelta: deps.onDelta, resetDelta: deps.resetDelta } : {}),
        onFallback: async (event) => {
          const fallbackStep = buildFallbackStep(node, iteration, event);
          fallbackSteps.push(fallbackStep);
          await deps.recordStep?.(fallbackStep);
        },
      },
    ));
    const modelDurationMs = Math.max(0, Date.now() - startedAt);
    throwIfAborted(deps.signal);

    const text = result.toolCalls?.length ? '' : (result.finalAnswer ?? '');
    const stage = interpret(text, state);
    const terminalError = stage.error && node !== 'review';
    const usage = isTokenUsage(result.usage) ? result.usage : null;
    await deps.onAfterModelCall?.({
      stage: node,
      iteration,
      model: result.model ?? deps.agentModel,
      usage,
      durationMs: modelDurationMs,
      hasToolCalls: Boolean(result.toolCalls?.length),
    });
    const step: GraphStep = {
      type: terminalError ? 'final' : 'plan',
      node,
      planner: 'langchain',
      purpose,
      iteration,
      ...(result.model ? { model: result.model } : {}),
      ...(result.routing ? { routing: result.routing } : {}),
      ...(result.budgetWarning ? { budgetWarning: result.budgetWarning } : {}),
      ...(result.cache ? { cache: result.cache } : {}),
      output: terminalError ? stage.update.finalAnswer : stage.output,
      error: stage.error,
      usage,
      modelDurationMs,
      timestamp: new Date().toISOString(),
    };
    await deps.recordStep?.(step);
    const update: AgentStateUpdate = {
      ...stage.update,
      ...(terminalError ? { outputValidationDone: true } : {}),
      ...(node === 'synthesize' && deps.outputSchema && !terminalError
        ? { messages: [...rawMessages, result.response ?? { role: 'assistant', content: text }] }
        : {}),
      iteration,
      steps: [...fallbackSteps, step],
    };
    const mergedFinal = update.finalAnswer !== undefined ? update.finalAnswer : state.finalAnswer;
    const mergedIsMaxErr = Boolean(update.isMaxIterationError ?? state.isMaxIterationError);
    const mergedValDone = Boolean(update.outputValidationDone ?? state.outputValidationDone);
    let defaultNext = '__end__';
    if (node === 'make-plan') {
      defaultNext = mergedFinal !== undefined ? '__end__' : 'plan';
    } else if (node === 'review') {
      defaultNext = mergedFinal !== undefined
        ? (deps.outputSchema && !mergedIsMaxErr && !mergedValDone ? 'validate-output' : '__end__')
        : 'plan';
    } else if (node === 'synthesize') {
      defaultNext = deps.outputSchema && !mergedIsMaxErr && !mergedValDone ? 'validate-output' : '__end__';
    }
    await emitNodeCheckpoint(deps, node, defaultNext, state, update);
    return update;
  };
}

function taskInstruction(plan: string[], index: number) {
  return {
    role: 'user' as const,
    content: `Work only on step ${index + 1} of ${plan.length}: ${plan[index]}. ` +
      'Use available tools if necessary, then give the result of this step.',
  };
}

function createTaskPlanningNode(deps: Partial<AgentGraphDeps>) {
  return createTextStage('make-plan', deps, state =>
    'Create an ordered execution plan for the user request. Return only a JSON array of non-empty step strings. ' +
    `Use between 1 and ${Math.max(1, state.maxIterations - 2)} steps, fewer if tools may require multiple calls. ` +
    'Use only these tools if needed during execution: ' + (state.tools.map(tool => tool.name).join(', ') || 'none'),
  (text, state) => {
    const plan = parseJson(text);
    const maxSteps = Math.max(1, state.maxIterations - 2);
    if (Array.isArray(plan) && plan.length > 0 && plan.length <= maxSteps
      && plan.every(step => typeof step === 'string' && step.trim())) {
      return {
        update: { taskPlan: plan, messages: [...state.messages, taskInstruction(plan, 0)] },
        output: plan,
      };
    }
    const error = { code: 'INVALID_TASK_PLAN', message: 'Model did not produce a valid execution plan' };
    return { update: { finalAnswer: error.message }, error };
  });
}

function createSynthesisNode(deps: Partial<AgentGraphDeps>) {
  return createTextStage('synthesize', deps, state =>
    'Answer the original user request by synthesizing the completed steps and observations. ' +
    'Report any unresolved issues. Plan: ' + JSON.stringify(state.taskPlan),
  text => {
    if (text.trim()) {
      return { update: { finalAnswer: text }, output: text };
    }
    const error = { code: 'INVALID_SYNTHESIS', message: 'Model did not produce a final synthesis' };
    return { update: { finalAnswer: error.message }, error };
  });
}

function createReviewNode(deps: Partial<AgentGraphDeps>) {
  const maxRevisions = deps.maxReflectionRevisions ?? 1;
  return createTextStage('review', deps, () =>
    'Review the latest draft against the original user request and any tool evidence. ' +
    'Return only JSON with a boolean approved and a string feedback. Explain what to fix if not approved.',
  (text, state) => {
    const draft = state.finalAnswer;
    const verdict = parseJson(text) as { approved?: unknown; feedback?: unknown } | null;
    if (typeof verdict?.approved !== 'boolean' || typeof verdict.feedback !== 'string'
      || (!verdict.approved && !verdict.feedback.trim())) {
      return {
        update: { finalAnswer: draft },
        error: { code: 'INVALID_REFLECTION_REVIEW', message: 'Model did not produce a valid review' },
      };
    }
    if (verdict.approved) {
      return { update: { finalAnswer: draft }, output: verdict };
    }
    if (state.reflectionRevisions >= maxRevisions) {
      return {
        update: { finalAnswer: draft },
        output: verdict,
        error: { code: 'REFLECTION_LIMIT', message: 'Draft still needs revision after reaching the revision limit' },
      };
    }
    return {
      update: {
        finalAnswer: undefined,
        previousDraft: draft,
        reflectionRevisions: state.reflectionRevisions + 1,
        messages: [...state.messages, {
          role: 'user',
          content: 'Revise the previous draft for the original request using this review feedback: ' + verdict.feedback,
        }],
      },
      output: verdict,
    };
  });
}

function buildPlanToolStep(iteration: number, toolCalls: LangChainToolCall[]): GraphStep {
  const firstCall = toolCalls[0];
  return {
    type: 'plan',
    node: 'plan',
    planner: 'langchain',
    iteration,
    output: {
      type: 'invoke',
      name: firstCall.name,
      input: firstCall.args,
      ...(toolCalls.length > 1
        ? {
          calls: toolCalls.map(call => ({
            id: call.id,
            name: call.name,
            input: call.args,
          })),
        }
        : {}),
    },
    toolCallId: firstCall.id,
    timestamp: new Date().toISOString(),
  };
}

function buildPlanFinalStep(iteration: number, finalOutput: string): GraphStep {
  return {
    type: 'plan',
    node: 'plan',
    planner: 'langchain',
    iteration,
    output: {
      type: 'final',
      output: finalOutput,
    },
    timestamp: new Date().toISOString(),
  };
}

function buildExecutionStep(
  iteration: number,
  toolCall: LangChainToolCall,
  execution: ExecutionResult,
): GraphStep {
  return {
    type: execution.type,
    node: 'execute',
    iteration,
    name: execution.name,
    ...(execution.source ? { source: execution.source } : {}),
    input: toolCall.args,
    output: execution.output,
    ...(execution.truncated ? { truncated: true } : {}),
    ...(execution.redacted ? { redacted: true } : {}),
    ...(execution.childRunId ? { childRunId: execution.childRunId } : {}),
    ...(execution.idempotencyKey ? { idempotencyKey: execution.idempotencyKey } : {}),
    ...(execution.outcomeUnknown ? { outcomeUnknown: true } : {}),
    ...(execution.replayed ? { replayed: true } : {}),
    error: execution.error,
    toolCallId: toolCall.id,
    timestamp: new Date().toISOString(),
  };
}

function buildObserveStep(
  iteration: number,
  name: string,
  observation: unknown,
  toolCallId: string,
): GraphStep {
  return {
    type: 'observe',
    node: 'observe',
    iteration,
    name,
    output: observation,
    toolCallId,
    timestamp: new Date().toISOString(),
  };
}

export function createPlanNode(deps?: Partial<AgentGraphDeps>) {
  return async (state: AgentStateType): Promise<AgentStateUpdate> => {
    const currentIteration = state.iteration + 1;

    if (!deps?.planner) {
      return { iteration: currentIteration, finalAnswer: '' };
    }
    const halted = await startModelCall(state, deps, 'plan');
    if (halted) {
      return halted;
    }

    const streamDeltas = !deps.outputSchema && (!deps.mode || deps.mode === 'react');
    const rawMessages = state.messages;
    const prepared = deps.prepareModelInput
      ? deps.prepareModelInput(rawMessages, state.tools, 'plan')
      : { messages: rawMessages };
    await deps.onBeforeModelCall?.({
      stage: 'plan',
      iteration: currentIteration,
      messages: prepared.messages,
      tools: state.tools,
      model: deps.agentModel,
      breakdown: prepared.breakdown,
    });
    const fallbackSteps: GraphStep[] = [];
    const cacheContext = await deps.resolveCacheContext?.({
      stage: 'plan',
      iteration: currentIteration,
      hasTools: state.tools.length > 0,
    });
    const hasKnowledgeContext = state.messages.some(m => m.role === 'tool');
    const startedAt = Date.now();
    const planResult = await planWithBudget(deps, 'plan', currentIteration, prepared, budgetCap => deps.planner!.plan(rawMessages, state.tools, {
      model: deps.agentModel,
      ...(deps.agentFallbacks ? { fallbacks: deps.agentFallbacks } : {}),
      ...(deps.agentLlmOptions ?? {}),
      ...(budgetCap.maxTokens !== undefined ? { maxTokens: budgetCap.maxTokens } : {}),
      ...(budgetCap.hardBudgetTokens !== undefined ? { hardBudgetTokens: budgetCap.hardBudgetTokens } : {}),
      ...(budgetCap.budgetContext ? { budgetContext: budgetCap.budgetContext } : {}),
      ...(deps.taskType ? { taskType: deps.taskType } : {}),
      ...(deps.outputSchema ? { outputSchema: deps.outputSchema } : {}),
      ...(hasKnowledgeContext ? { hasKnowledgeContext: true } : {}),
      ...(cacheContext ? { cacheContext } : {}),
      purpose: 'plan',
      signal: budgetCap.signal ?? deps.signal,
      ...(deps.prepareForModel ? {
        prepareForModel: (modelKey, resolved, msgs, tools) => deps.prepareForModel!(modelKey, resolved, msgs, tools, 'plan'),
      } : {}),
      ...(streamDeltas ? { onDelta: deps.onDelta, resetDelta: deps.resetDelta } : {}),
      onFallback: async (event) => {
        const fallbackStep = buildFallbackStep('plan', currentIteration, event);
        fallbackSteps.push(fallbackStep);
        await deps.recordStep?.(fallbackStep);
      },
    }));
    const modelDurationMs = Math.max(0, Date.now() - startedAt);
    throwIfAborted(deps.signal);

    const usage = isTokenUsage(planResult.usage) ? planResult.usage : null;
    await deps.onAfterModelCall?.({
      stage: 'plan',
      iteration: currentIteration,
      model: planResult.model ?? deps.agentModel,
      usage,
      durationMs: modelDurationMs,
      hasToolCalls: Boolean(planResult.toolCalls?.length),
    });

    if (planResult.toolCalls && planResult.toolCalls.length > 0) {
      const normalizedToolCalls = planResult.toolCalls.map((call, idx) => ({
        ...call,
        stableCallId: call.stableCallId ?? computeStableToolCallId(currentIteration, idx, call.name, call.args),
      }));
      const planStep: GraphStep = {
        ...buildPlanToolStep(currentIteration, normalizedToolCalls),
        purpose: 'plan',
        ...(planResult.model ? { model: planResult.model } : {}),
        ...(planResult.routing ? { routing: planResult.routing } : {}),
        ...(planResult.budgetWarning ? { budgetWarning: planResult.budgetWarning } : {}),
        ...(planResult.cache ? { cache: planResult.cache } : {}),
        usage,
        modelDurationMs,
      };

      if (deps.recordStep) {
        await deps.recordStep(planStep);
      }

      const nextMessages = [...rawMessages];
      if (planResult.response) {
        nextMessages.push(planResult.response);
      }

      const update: AgentStateUpdate = {
        iteration: currentIteration,
        messages: nextMessages,
        toolCalls: normalizedToolCalls,
        executionResults: [],
        resumeIndex: 0,
        pendingApproval: undefined,
        approvedCallId: undefined,
        rejectedCallId: undefined,
        finalAnswer: undefined,
        steps: [...fallbackSteps, planStep],
      };
      await emitNodeCheckpoint(deps, 'plan', 'execute', state, update);
      return update;
    }

    const finalOutput = planResult.finalAnswer ?? '';
    const planStep: GraphStep = {
      ...buildPlanFinalStep(currentIteration, finalOutput),
      purpose: 'plan',
      ...(planResult.model ? { model: planResult.model } : {}),
      ...(planResult.routing ? { routing: planResult.routing } : {}),
      ...(planResult.budgetWarning ? { budgetWarning: planResult.budgetWarning } : {}),
      ...(planResult.cache ? { cache: planResult.cache } : {}),
      usage,
      modelDurationMs,
    };

    if (deps.recordStep) {
      await deps.recordStep(planStep);
    }

    const executingTask = deps.mode === 'plan-and-execute';
    const nextMessages = [...rawMessages];
    if (planResult.response || executingTask || deps.mode === 'reflection' || Boolean(deps.outputSchema)) {
      nextMessages.push(planResult.response ?? { role: 'assistant', content: finalOutput });
    }

    if (executingTask && state.taskIndex + 1 < state.taskPlan.length) {
      nextMessages.push(taskInstruction(state.taskPlan, state.taskIndex + 1));
    }

    const nextTaskIndex = executingTask ? state.taskIndex + 1 : state.taskIndex;
    const update: AgentStateUpdate = {
      iteration: currentIteration,
      messages: nextMessages,
      toolCalls: undefined,
      executionResults: [],
      resumeIndex: 0,
      pendingApproval: undefined,
      approvedCallId: undefined,
      rejectedCallId: undefined,
      finalAnswer: executingTask ? undefined : finalOutput,
      ...(executingTask ? { taskIndex: nextTaskIndex } : {}),
      steps: [...fallbackSteps, planStep],
    };

    let defaultNext = '__end__';
    if (executingTask) {
      defaultNext = nextTaskIndex < state.taskPlan.length ? 'plan' : 'synthesize';
    } else if (deps.mode === 'reflection') {
      defaultNext = state.isMaxIterationError ? '__end__' : 'review';
    } else if (deps.outputSchema && !state.isMaxIterationError && !state.outputValidationDone) {
      defaultNext = 'validate-output';
    }
    await emitNodeCheckpoint(deps, 'plan', defaultNext, state, update);
    return update;
  };
}

export function createExecuteNode(deps?: Partial<AgentGraphDeps>) {
  const executeSingleCall = async (
    call: LangChainToolCall,
    approved: boolean,
    iteration: number,
    callIndex: number,
  ): Promise<ExecutionResult> => {
    await deps?.onBeforeToolCall?.({ call, iteration });
    const startedAt = Date.now();
    const result = deps?.executeCall
      ? await deps.executeCall(call, { approved, iteration, callIndex })
      : await deps!.executor!.execute(
        call.name,
        call.args,
        { runId: deps?.runId ?? '', agent: deps?.agentName ?? '', toolCallId: call.id, signal: deps?.signal },
        deps?.allowed,
        false,
        { approved, checkApproval: false },
      );
    await deps?.onAfterToolCall?.({
      call,
      iteration,
      result,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    return result;
  };

  const toPendingApprovalUpdate = (
    results: ExecutionResult[],
    steps: GraphStep[],
    index: number,
    call: LangChainToolCall,
    error: CapabilityApprovalRequired,
  ): AgentStateUpdate => ({
    executionResults: results,
    steps,
    resumeIndex: index,
    approvedCallId: undefined,
    rejectedCallId: undefined,
    pendingApproval: {
      id: randomUUID(),
      kind: error.kind,
      name: error.capabilityName,
      input: error.input,
      index,
      callId: call.id,
    },
  });

  return async (state: AgentStateType): Promise<AgentStateUpdate> => {
    const calls = state.toolCalls ?? [];
    const results: ExecutionResult[] = [...(state.executionResults ?? [])];
    const steps: GraphStep[] = [];
    const startIndex = Math.max(0, state.resumeIndex ?? results.length);
    const concurrency = typeof deps?.toolConcurrency === 'number'
      && Number.isFinite(deps.toolConcurrency)
      && deps.toolConcurrency >= 1
      ? Math.floor(deps.toolConcurrency)
      : DEFAULT_TOOL_CONCURRENCY;

    let index = startIndex;
    while (index < calls.length) {
      throwIfAborted(deps?.signal);
      const call = calls[index];
      const approved = Boolean(state.approvedCallId && state.approvedCallId === call.id);
      const rejected = Boolean(state.rejectedCallId && state.rejectedCallId === call.id);

      if (rejected) {
        const execution: ExecutionResult = {
          type: 'observe',
          name: call.name,
          error: {
            code: 'APPROVAL_REJECTED',
            message: `Approval for "${call.name}" was rejected`,
          },
        };
        const step = buildExecutionStep(state.iteration, call, execution);
        await deps?.recordStep?.(step);
        results.push(execution);
        steps.push(step);
        index++;
        if (index < calls.length) {
          await emitNodeCheckpoint(deps, 'execute', 'execute', state, {
            executionResults: [...results],
            resumeIndex: index,
          });
        }
        continue;
      }

      if (!deps?.executeCall && !deps?.executor) {
        break;
      }

      // 遇到需要审批的调用立即设屏障，严禁提前触发后续工具调用
      if (!approved && deps.requiresApproval?.(call)) {
        try {
          const execution = await executeSingleCall(call, false, state.iteration, index);
          const step = buildExecutionStep(state.iteration, call, execution);
          await deps?.recordStep?.(step);
          results.push(execution);
          steps.push(step);
          index++;
          if (index < calls.length) {
            await emitNodeCheckpoint(deps, 'execute', 'execute', state, {
              executionResults: [...results],
              resumeIndex: index,
            });
          }
          continue;
        } catch (error) {
          if (error instanceof CapabilityApprovalRequired) {
            return toPendingApprovalUpdate(results, steps, index, call, error);
          }
          throw error;
        }
      }

      // 聚合当前位置起连续的、无需审批且未被拒绝的安全并发批次
      let batchEnd = index + 1;
      if (concurrency > 1) {
        while (batchEnd < calls.length) {
          const candidate = calls[batchEnd];
          const candidateRejected = Boolean(state.rejectedCallId && state.rejectedCallId === candidate.id);
          const candidateApproved = Boolean(state.approvedCallId && state.approvedCallId === candidate.id);
          if (candidateRejected || (!candidateApproved && deps.requiresApproval?.(candidate))) {
            break;
          }
          batchEnd++;
        }
      }

      const batchSize = batchEnd - index;
      if (batchSize === 1) {
        let execution: ExecutionResult;
        try {
          execution = await executeSingleCall(call, approved, state.iteration, index);
        } catch (error) {
          if (error instanceof CapabilityApprovalRequired) {
            return toPendingApprovalUpdate(results, steps, index, call, error);
          }
          throw error;
        }
        const step = buildExecutionStep(state.iteration, call, execution);
        await deps?.recordStep?.(step);
        results.push(execution);
        steps.push(step);
        index++;
        if (index < calls.length) {
          await emitNodeCheckpoint(deps, 'execute', 'execute', state, {
            executionResults: [...results],
            resumeIndex: index,
          });
        }
        continue;
      }

      // 受控并发池执行当前安全批次，并严格按原始 toolCalls 顺序回写步骤与结果
      const batchCalls = calls.slice(index, batchEnd);
      const batchOutcomes = new Array<{
        execution?: ExecutionResult;
        approvalError?: CapabilityApprovalRequired;
      }>(batchSize);
      let nextOffset = 0;
      let fatalError: unknown = null;
      let hasFatalError = false;

      const workerCount = Math.min(concurrency, batchSize);
      const runWorker = async () => {
        while (true) {
          if (hasFatalError || deps?.signal?.aborted) {
            return;
          }
          const offset = nextOffset++;
          if (offset >= batchSize) {
            return;
          }
          const item = batchCalls[offset];
          const itemApproved = Boolean(state.approvedCallId && state.approvedCallId === item.id);
          try {
            const execution = await executeSingleCall(item, itemApproved, state.iteration, index + offset);
            batchOutcomes[offset] = { execution };
          } catch (error) {
            if (error instanceof CapabilityApprovalRequired) {
              batchOutcomes[offset] = { approvalError: error };
            } else {
              if (!hasFatalError) {
                hasFatalError = true;
                fatalError = error;
              }
              return;
            }
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      throwIfAborted(deps?.signal);
      if (hasFatalError) {
        throw fatalError;
      }

      for (let offset = 0; offset < batchSize; offset++) {
        const outcome = batchOutcomes[offset];
        const item = batchCalls[offset];
        if (outcome?.approvalError) {
          return toPendingApprovalUpdate(results, steps, index + offset, item, outcome.approvalError);
        }
        if (outcome?.execution) {
          const step = buildExecutionStep(state.iteration, item, outcome.execution);
          await deps?.recordStep?.(step);
          results.push(outcome.execution);
          steps.push(step);
        }
      }

      index = batchEnd;
      if (index < calls.length) {
        await emitNodeCheckpoint(deps, 'execute', 'execute', state, {
          executionResults: [...results],
          resumeIndex: index,
        });
      }
    }

    const update: AgentStateUpdate = {
      executionResults: results,
      steps,
      resumeIndex: 0,
      approvedCallId: undefined,
      rejectedCallId: undefined,
      pendingApproval: undefined,
    };
    await emitNodeCheckpoint(deps, 'execute', 'observe', state, update);
    return update;
  };
}

export function createObserveNode(deps?: Partial<AgentGraphDeps>) {
  return async (state: AgentStateType): Promise<AgentStateUpdate> => {
    const messages = [...state.messages];
    const steps: GraphStep[] = [];
    for (const [index, execution] of state.executionResults.entries()) {
      const call = state.toolCalls![index];
      const observation = execution.error
        ? { error: execution.error, ...(execution.childRunId ? { childRunId: execution.childRunId } : {}) }
        : { output: execution.output };
      const toolCallId = call.id ?? `call-${state.iteration}-${index}`;
      const message: LlmToolMessage = {
        role: 'tool',
        tool_call_id: toolCallId,
        content: serializeObservation(observation),
      };
      messages.push(message);

      if (execution.type !== 'observe') {
        const step = buildObserveStep(state.iteration, execution.name, observation, toolCallId);
        await deps?.recordStep?.(step);
        steps.push(step);
      }
    }
    const update: AgentStateUpdate = { messages, toolCalls: undefined, executionResults: [], resumeIndex: 0, steps };
    await emitNodeCheckpoint(deps, 'observe', 'plan', state, update);
    return update;
  };
}

function createValidateOutputNode(deps: Partial<AgentGraphDeps>) {
  const schema = deps.outputSchema!;
  const maxRetries = deps.maxOutputRetries ?? DEFAULT_MAX_OUTPUT_RETRIES;

  return async (state: AgentStateType): Promise<AgentStateUpdate> => {
    throwIfAborted(deps.signal);
    const rawOutput = state.finalAnswer ?? '';
    const check = validateStructuredOutput(schema, rawOutput);

    if (check.valid) {
      const update: AgentStateUpdate = {
        structuredOutput: check.value,
        finalAnswer: check.serialized,
        outputValidationDone: true,
        outputValidationError: undefined,
      };
      await emitNodeCheckpoint(deps, 'validate-output', '__end__', state, update);
      return update;
    }

    if (state.outputRepairRetries >= maxRetries || !deps.planner) {
      const error = {
        code: 'INVALID_STRUCTURED_OUTPUT',
        message: `Output failed outputSchema validation after ${state.outputRepairRetries} repair attempt(s): ${check.reason}`,
      };
      const finalStep: GraphStep = {
        type: 'final',
        node: 'validate-output',
        iteration: state.iteration,
        output: rawOutput,
        error,
        timestamp: new Date().toISOString(),
      };
      await deps.recordStep?.(finalStep);
      const update: AgentStateUpdate = {
        structuredOutput: undefined,
        finalAnswer: rawOutput,
        outputValidationDone: true,
        outputValidationError: error,
        steps: [finalStep],
      };
      await emitNodeCheckpoint(deps, 'validate-output', '__end__', state, update);
      return update;
    }

    const observeStep: GraphStep = {
      type: 'observe',
      node: 'validate-output',
      iteration: state.iteration,
      name: 'output-schema',
      output: { retry: state.outputRepairRetries + 1, maxRetries, reason: check.reason },
      error: {
        code: 'INVALID_STRUCTURED_OUTPUT',
        message: check.reason,
      },
      timestamp: new Date().toISOString(),
    };
    await deps.recordStep?.(observeStep);

    const halted = await startModelCall(state, deps, 'validate-output');
    if (halted) {
      const haltedSteps = Array.isArray(halted.steps) ? halted.steps : [];
      return {
        ...halted,
        structuredOutput: undefined,
        outputValidationDone: true,
        outputValidationError: {
          code: 'INVALID_STRUCTURED_OUTPUT',
          message: `Output failed outputSchema validation before repair could complete: ${check.reason}`,
        },
        steps: [observeStep, ...haltedSteps],
      };
    }

    const iteration = state.iteration + 1;
    const repairPrompt = buildStructuredOutputRepairPrompt(schema, check.reason);
    const rawMessages: LlmMessage[] = [...state.messages, { role: 'user', content: repairPrompt }];
    const prepared = deps.prepareModelInput
      ? deps.prepareModelInput(rawMessages, [], 'validate-output')
      : { messages: rawMessages };
    await deps.onBeforeModelCall?.({
      stage: 'validate-output',
      iteration,
      messages: prepared.messages,
      tools: [],
      model: deps.agentModel,
      breakdown: prepared.breakdown,
    });
    const fallbackSteps: GraphStep[] = [];
    const cacheContext = await deps.resolveCacheContext?.({
      stage: 'validate-output',
      iteration,
      hasTools: false,
    });
    const startedAt = Date.now();
    const result = await planWithBudget(deps, 'validate-output', iteration, prepared, budgetCap => deps.planner!.plan(rawMessages, [], {
      model: deps.agentModel,
      ...(deps.agentFallbacks ? { fallbacks: deps.agentFallbacks } : {}),
      ...(deps.agentLlmOptions ?? {}),
      ...(budgetCap.maxTokens !== undefined ? { maxTokens: budgetCap.maxTokens } : {}),
      ...(budgetCap.hardBudgetTokens !== undefined ? { hardBudgetTokens: budgetCap.hardBudgetTokens } : {}),
      ...(budgetCap.budgetContext ? { budgetContext: budgetCap.budgetContext } : {}),
      outputSchema: schema,
      ...(cacheContext ? { cacheContext } : {}),
      purpose: 'output_repair',
      signal: budgetCap.signal ?? deps.signal,
      ...(deps.prepareForModel ? {
        prepareForModel: (modelKey, resolved, msgs, tools) => deps.prepareForModel!(modelKey, resolved, msgs, tools, 'validate-output'),
      } : {}),
      onFallback: async (event) => {
        const fallbackStep = buildFallbackStep('validate-output', iteration, event);
        fallbackSteps.push(fallbackStep);
        await deps.recordStep?.(fallbackStep);
      },
    }));
    const modelDurationMs = Math.max(0, Date.now() - startedAt);
    throwIfAborted(deps.signal);

    const repairedText = result.toolCalls?.length ? '' : (result.finalAnswer ?? '');
    const usage = isTokenUsage(result.usage) ? result.usage : null;
    await deps.onAfterModelCall?.({
      stage: 'validate-output',
      iteration,
      model: result.model ?? deps.agentModel,
      usage,
      durationMs: modelDurationMs,
      hasToolCalls: Boolean(result.toolCalls?.length),
    });
    const repairStep: GraphStep = {
      type: 'plan',
      node: 'validate-output',
      planner: 'langchain',
      purpose: 'output_repair',
      iteration,
      ...(result.model ? { model: result.model } : {}),
      ...(result.routing ? { routing: result.routing } : {}),
      ...(result.budgetWarning ? { budgetWarning: result.budgetWarning } : {}),
      ...(result.cache ? { cache: result.cache } : {}),
      output: { type: 'final', output: repairedText },
      usage,
      modelDurationMs,
      timestamp: new Date().toISOString(),
    };
    await deps.recordStep?.(repairStep);

    const assistantMsg: LlmMessage = result.response ?? { role: 'assistant', content: repairedText };
    const update: AgentStateUpdate = {
      iteration,
      messages: [...rawMessages, assistantMsg],
      finalAnswer: repairedText,
      outputRepairRetries: state.outputRepairRetries + 1,
      outputValidationDone: false,
      steps: [observeStep, ...fallbackSteps, repairStep],
    };
    await emitNodeCheckpoint(deps, 'validate-output', 'validate-output', state, update);
    return update;
  };
}

export function routeAfterPlan(state: AgentStateType): string {
  if (state.finalAnswer !== undefined) {
    return END;
  }
  return 'execute';
}

function routeAfterExecute(state: AgentStateType): string {
  return state.pendingApproval ? END : 'observe';
}

interface MutableStateGraph {
  addNode(name: string, action: (state: AgentStateType) => Promise<AgentStateUpdate> | AgentStateUpdate): MutableStateGraph;
  addEdge(source: string, target: string): MutableStateGraph;
  addConditionalEdges(
    source: string,
    path: (state: AgentStateType) => string,
    pathMap: string[] | Record<string, string>,
  ): MutableStateGraph;
  compile(): ReturnType<StateGraph<typeof AgentStateAnnotation>['compile']>;
}

function normalizeGraphTarget(target: string): string {
  return target === '__end__' || target === END ? END : target;
}

/**
 * 校验可插拔工作流扩展契约：
 * 1. 禁止自定义节点覆盖内置节点或保留 START/END 标识；
 * 2. entryNode / edges / routers 涉及的所有源节点与目标节点必须存在于当前激活图节点集；
 * 3. 内置条件分支节点（如 plan / execute / review）只允许通过 routers 包装覆盖，禁止固定 edges；
 * 4. 同一源节点禁止同时声明固定 edge 与条件 router，亦禁止重复固定边。
 */
export function validateGraphExtension(
  extension: AgentGraphExtension | undefined,
  activeBuiltinNodes: ReadonlySet<string>,
  builtinConditionalNodes: ReadonlySet<string>,
): void {
  if (!extension) {
    return;
  }

  const customNodes = new Set<string>();
  if (extension.nodes) {
    for (const [nodeName, handler] of Object.entries(extension.nodes)) {
      if (!nodeName || nodeName === START || nodeName === END || nodeName === '__start__' || nodeName === '__end__') {
        throw new Error(`Invalid custom graph node name "${nodeName}"`);
      }
      if (activeBuiltinNodes.has(nodeName)) {
        throw new Error(`Custom graph node "${nodeName}" conflicts with built-in node`);
      }
      if (typeof handler !== 'function') {
        throw new Error(`Custom graph node "${nodeName}" handler must be a function`);
      }
      customNodes.add(nodeName);
    }
  }

  const validNodes = new Set<string>([...activeBuiltinNodes, ...customNodes]);

  if (extension.entryNode !== undefined) {
    const cleanEntry = normalizeGraphTarget(extension.entryNode);
    if (cleanEntry === END || !validNodes.has(cleanEntry)) {
      throw new Error(`Invalid graph extension entryNode "${extension.entryNode}": unknown node`);
    }
  }

  const fixedEdgeSources = new Set<string>();
  if (extension.edges) {
    for (const edge of extension.edges) {
      if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') {
        throw new Error('Invalid graph extension edge definition');
      }
      if (edge.from === START || edge.from === '__start__') {
        throw new Error('Graph extension edges cannot use START as "from"; configure entryNode instead');
      }
      if (edge.from === END || edge.from === '__end__') {
        throw new Error('Graph extension edges cannot use END as "from"');
      }
      if (!validNodes.has(edge.from)) {
        throw new Error(`Graph extension edge source "${edge.from}" does not exist in active workflow graph`);
      }
      const normalizedTo = normalizeGraphTarget(edge.to);
      if (normalizedTo !== END && !validNodes.has(normalizedTo)) {
        throw new Error(`Graph extension edge target "${edge.to}" does not exist in active workflow graph`);
      }
      if (builtinConditionalNodes.has(edge.from)) {
        throw new Error(
          `Cannot override built-in conditional node "${edge.from}" with a fixed edge; use extension.routers["${edge.from}"] instead`,
        );
      }
      if (fixedEdgeSources.has(edge.from)) {
        throw new Error(`Duplicate fixed edge from graph node "${edge.from}"`);
      }
      fixedEdgeSources.add(edge.from);
    }
  }

  if (extension.routers) {
    for (const [source, router] of Object.entries(extension.routers)) {
      if (!validNodes.has(source)) {
        throw new Error(`Graph extension router source "${source}" does not exist in active workflow graph`);
      }
      if (fixedEdgeSources.has(source)) {
        throw new Error(`Graph extension cannot define both a fixed edge and a conditional router for node "${source}"`);
      }
      if (!router || typeof router.route !== 'function') {
        throw new Error(`Graph extension router for "${source}" must define a route function`);
      }
      if (!Array.isArray(router.targets) || router.targets.length === 0) {
        throw new Error(`Graph extension router for "${source}" must declare at least one target`);
      }
      for (const target of router.targets) {
        const normalizedTarget = normalizeGraphTarget(target);
        if (normalizedTarget !== END && !validNodes.has(normalizedTarget)) {
          throw new Error(`Graph extension router target "${target}" on "${source}" does not exist in active workflow graph`);
        }
      }
    }
  }
}

function addExtensibleConditionalEdges(
  graph: MutableStateGraph,
  source: string,
  defaultRoute: (state: AgentStateType) => string,
  defaultTargets: string[],
  extension: AgentGraphExtension | undefined,
  wiredRouterSources: Set<string>,
): void {
  wiredRouterSources.add(source);
  const router = extension?.routers?.[source];
  if (!router) {
    const map: Record<string, string> = {};
    for (const target of defaultTargets) {
      map[target] = target;
    }
    graph.addConditionalEdges(source, defaultRoute, map);
    return;
  }

  const allTargets = new Set<string>(defaultTargets.map(normalizeGraphTarget));
  for (const target of router.targets) {
    allTargets.add(normalizeGraphTarget(target));
  }
  const map: Record<string, string> = {};
  for (const target of allTargets) {
    map[target] = target;
  }
  graph.addConditionalEdges(
    source,
    (state) => normalizeGraphTarget(router.route(state, defaultRoute(state))),
    map,
  );
}

function wireObserveEdges(
  graph: MutableStateGraph,
  extension: AgentGraphExtension | undefined,
  wiredRouterSources: Set<string>,
): void {
  if (extension?.edges?.some(e => e.from === 'observe')) {
    return;
  }
  if (extension?.routers?.observe) {
    addExtensibleConditionalEdges(graph, 'observe', () => 'plan', ['plan'], extension, wiredRouterSources);
    return;
  }
  graph.addEdge('observe', 'plan');
}

function applyGraphExtensionsAndCompile(
  baseGraph: unknown,
  deps: Partial<AgentGraphDeps> | undefined,
  defaultEntry: string,
  activeBuiltinNodes: ReadonlySet<string>,
  wiredRouterSources: ReadonlySet<string>,
) {
  const graph = baseGraph as MutableStateGraph;
  const extension = deps?.graphExtension;
  const validNodes = new Set<string>(activeBuiltinNodes);
  if (extension?.nodes) {
    for (const [nodeName, handler] of Object.entries(extension.nodes)) {
      validNodes.add(nodeName);
      graph.addNode(nodeName, state => handler(state, deps ?? {}));
    }
  }

  const requestedStart = deps?.startNode ? normalizeGraphTarget(deps.startNode) : undefined;
  if (requestedStart && requestedStart !== END && !validNodes.has(requestedStart)) {
    throw new Error(`Invalid startNode "${deps?.startNode}": node does not exist in active workflow graph`);
  }

  const entry = requestedStart ?? (deps?.startFromExecute
    ? 'execute'
    : (extension?.entryNode ? normalizeGraphTarget(extension.entryNode) : defaultEntry));
  graph.addEdge(START, entry);

  if (extension?.edges) {
    for (const edge of extension.edges) {
      graph.addEdge(edge.from, normalizeGraphTarget(edge.to));
    }
  }

  if (extension?.routers) {
    for (const [source, router] of Object.entries(extension.routers)) {
      if (wiredRouterSources.has(source)) continue;
      const map: Record<string, string> = {};
      for (const target of router.targets) {
        const normalized = normalizeGraphTarget(target);
        map[normalized] = normalized;
      }
      graph.addConditionalEdges(
        source,
        state => normalizeGraphTarget(router.route(state, END)),
        map,
      );
    }
  }

  return graph.compile();
}

export function createAgentGraph(deps?: Partial<AgentGraphDeps>) {
  const hasOutputSchema = Boolean(deps?.outputSchema);
  const extension = deps?.graphExtension;
  const activeBuiltinNodes = new Set<string>(['plan', 'execute', 'observe']);
  const builtinConditionalNodes = new Set<string>(['plan', 'execute']);
  if (hasOutputSchema) {
    activeBuiltinNodes.add('validate-output');
    builtinConditionalNodes.add('validate-output');
  }
  if (deps?.mode === 'plan-and-execute') {
    activeBuiltinNodes.add('make-plan');
    activeBuiltinNodes.add('synthesize');
    builtinConditionalNodes.add('make-plan');
    builtinConditionalNodes.add('synthesize');
  } else if (deps?.mode === 'reflection') {
    activeBuiltinNodes.add('review');
    builtinConditionalNodes.add('review');
  }

  validateGraphExtension(extension, activeBuiltinNodes, builtinConditionalNodes);

  const wiredRouterSources = new Set<string>();
  const finishTarget = (state: AgentStateType): 'validate-output' | typeof END => (
    !state.isMaxIterationError && !state.outputValidationDone ? 'validate-output' : END
  );

  if (hasOutputSchema) {
    const validatedGraph = new StateGraph(AgentStateAnnotation)
      .addNode('plan', createPlanNode(deps))
      .addNode('execute', createExecuteNode(deps))
      .addNode('observe', createObserveNode(deps))
      .addNode('validate-output', createValidateOutputNode(deps!)) as unknown as MutableStateGraph;

    addExtensibleConditionalEdges(validatedGraph, 'execute', routeAfterExecute, ['observe', END], extension, wiredRouterSources);
    wireObserveEdges(validatedGraph, extension, wiredRouterSources);
    addExtensibleConditionalEdges(
      validatedGraph,
      'validate-output',
      state => (state.outputValidationDone || state.isMaxIterationError ? END : 'validate-output'),
      ['validate-output', END],
      extension,
      wiredRouterSources,
    );

    if (deps?.mode === 'plan-and-execute') {
      validatedGraph
        .addNode('make-plan', createTaskPlanningNode(deps))
        .addNode('synthesize', createSynthesisNode(deps));
      addExtensibleConditionalEdges(
        validatedGraph,
        'make-plan',
        state => (state.finalAnswer !== undefined ? END : 'plan'),
        [END, 'plan'],
        extension,
        wiredRouterSources,
      );
      addExtensibleConditionalEdges(
        validatedGraph,
        'plan',
        (state) => {
          if (state.finalAnswer !== undefined) return END;
          if (state.toolCalls?.length) return 'execute';
          return state.taskIndex < state.taskPlan.length ? 'plan' : 'synthesize';
        },
        [END, 'execute', 'plan', 'synthesize'],
        extension,
        wiredRouterSources,
      );
      addExtensibleConditionalEdges(validatedGraph, 'synthesize', finishTarget, ['validate-output', END], extension, wiredRouterSources);
      return applyGraphExtensionsAndCompile(validatedGraph, deps, 'make-plan', activeBuiltinNodes, wiredRouterSources);
    }

    if (deps?.mode === 'reflection') {
      validatedGraph.addNode('review', createReviewNode(deps));
      addExtensibleConditionalEdges(
        validatedGraph,
        'plan',
        (state) => {
          if (state.isMaxIterationError) return END;
          return state.finalAnswer !== undefined ? 'review' : 'execute';
        },
        [END, 'review', 'execute'],
        extension,
        wiredRouterSources,
      );
      addExtensibleConditionalEdges(
        validatedGraph,
        'review',
        state => (state.finalAnswer !== undefined ? finishTarget(state) : 'plan'),
        [END, 'plan', 'validate-output'],
        extension,
        wiredRouterSources,
      );
      return applyGraphExtensionsAndCompile(validatedGraph, deps, 'plan', activeBuiltinNodes, wiredRouterSources);
    }

    addExtensibleConditionalEdges(
      validatedGraph,
      'plan',
      state => (state.finalAnswer !== undefined ? finishTarget(state) : 'execute'),
      ['execute', 'validate-output', END],
      extension,
      wiredRouterSources,
    );
    return applyGraphExtensionsAndCompile(validatedGraph, deps, 'plan', activeBuiltinNodes, wiredRouterSources);
  }

  const graph = new StateGraph(AgentStateAnnotation)
    .addNode('plan', createPlanNode(deps))
    .addNode('execute', createExecuteNode(deps))
    .addNode('observe', createObserveNode(deps)) as unknown as MutableStateGraph;

  addExtensibleConditionalEdges(graph, 'execute', routeAfterExecute, ['observe', END], extension, wiredRouterSources);
  wireObserveEdges(graph, extension, wiredRouterSources);

  if (deps?.mode === 'plan-and-execute') {
    graph
      .addNode('make-plan', createTaskPlanningNode(deps))
      .addNode('synthesize', createSynthesisNode(deps));
    addExtensibleConditionalEdges(
      graph,
      'make-plan',
      state => (state.finalAnswer !== undefined ? END : 'plan'),
      [END, 'plan'],
      extension,
      wiredRouterSources,
    );
    addExtensibleConditionalEdges(
      graph,
      'plan',
      (state) => {
        if (state.finalAnswer !== undefined) return END;
        if (state.toolCalls?.length) return 'execute';
        return state.taskIndex < state.taskPlan.length ? 'plan' : 'synthesize';
      },
      [END, 'execute', 'plan', 'synthesize'],
      extension,
      wiredRouterSources,
    );
    addExtensibleConditionalEdges(graph, 'synthesize', () => END, [END], extension, wiredRouterSources);
    return applyGraphExtensionsAndCompile(graph, deps, 'make-plan', activeBuiltinNodes, wiredRouterSources);
  }

  if (deps?.mode === 'reflection') {
    graph.addNode('review', createReviewNode(deps));
    addExtensibleConditionalEdges(
      graph,
      'plan',
      (state) => {
        if (state.isMaxIterationError) return END;
        return state.finalAnswer !== undefined ? 'review' : 'execute';
      },
      [END, 'review', 'execute'],
      extension,
      wiredRouterSources,
    );
    addExtensibleConditionalEdges(
      graph,
      'review',
      state => (state.finalAnswer !== undefined ? END : 'plan'),
      [END, 'plan'],
      extension,
      wiredRouterSources,
    );
    return applyGraphExtensionsAndCompile(graph, deps, 'plan', activeBuiltinNodes, wiredRouterSources);
  }

  addExtensibleConditionalEdges(graph, 'plan', routeAfterPlan, ['execute', END], extension, wiredRouterSources);
  return applyGraphExtensionsAndCompile(graph, deps, 'plan', activeBuiltinNodes, wiredRouterSources);
}

export const defaultAgentGraph = createAgentGraph();

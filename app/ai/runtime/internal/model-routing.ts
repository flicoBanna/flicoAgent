import { HttpException, HttpStatus } from '@nestjs/common';
import type { ConfigService } from '../../../config/config.service';
import type {
  BudgetNearLimitAction,
  LlmModelOptions,
  LlmModelPricing,
  LlmRoutingOptions,
  ModelCapabilityLevel,
  ModelCostTier,
  RoutingStrategy,
  RoutingTaskType,
} from '../../../config/bootstrap-options';
import type { BudgetAlert, LlmMessage, RoutingDecision } from '../../contracts';
import { normalizeModelPricing } from '../../trace/token-usage';
import { estimateLlmMessageTokens, estimateToolsSchemaTokens, type ToolSchemaLike } from './context-budget';
import { readLlmConfig } from './load-llm-config';
import { extractPlainTextFromContent } from './multimodal';

const DEFAULT_SIMPLE_MAX_TOKENS = 300;
const DEFAULT_COMPLEX_MIN_TOKENS = 1_200;
const DEFAULT_KB_SUMMARY_MIN_TOKENS = 600;
const DEFAULT_LONG_CONTEXT_MIN_WINDOW = 32_768;
const DEFAULT_BUDGET_WARNING_RATIO = 0.8;
const DEFAULT_BUDGET_ACTION: BudgetNearLimitAction = 'downgrade_and_warn';

const EXTRACTION_PATTERN = /\b(extract|json|schema|parse\s+into|structured\s+output|key[-\s]?value|csv|table|entities?)\b|(提取|抽取|结构化|字段|转成\s*json|输出\s*json|表格提取|信息提取)/i;
const SUMMARY_PATTERN = /\b(summar(ize|y|isation|ization)|digest|abstract|tldr|tl;dr|key\s+points|overview)\b|(摘要|总结|概括|提炼|要点梳理|知识库摘要|文档总结)/i;
const KB_CUE_PATTERN = /\b(knowledge\s*base|document(s)?|article|manual|wiki|reference|context|citation|corpus)\b|(知识库|文档|资料|手册|文献|参考内容|依据如下|上下文)/i;
const REASONING_PATTERN = /\b(analy[sz]e|reason(ing)?|prove|proof|derive|architecture|trade-?off|compare\s+and\s+contrast|root\s+cause|debug|step\s+by\s+step|plan\s+out|design\s+a\s+system|algorithm|mathematical)\b|(复杂推理|深度分析|推理|证明|推导|架构设计|根因分析|方案设计|对比评估|逐步思考|排查|优化方案|数学)/i;

export interface RoutingBudgetContext {
  /** 预算使用率 [0, +inf)，例如 0.85 表示已消耗 85% */
  utilization: number;
  source?: 'daily_quota' | 'task_cost' | 'task_tokens' | 'combined';
  spent?: number;
  limit?: number;
  currency?: string;
  /** 可覆盖全局配置中的预警阈值 */
  warningThresholdRatio?: number;
  /** 可覆盖全局配置中的预算接近上限动作 */
  action?: BudgetNearLimitAction;
}

export interface ModelRoutingOptions {
  model?: string;
  purpose?: string;
  maxTokens?: number;
  taskType?: RoutingTaskType;
  outputSchema?: Record<string, unknown>;
  hasKnowledgeContext?: boolean;
  budgetContext?: RoutingBudgetContext;
}

export interface RoutingEvaluationResult {
  candidates: string[];
  decision: RoutingDecision;
  blockedByBudget?: boolean;
}

/** 预算接近上限且策略为 'block' 时抛出的受控 429 异常 */
export class BudgetNearLimitException extends HttpException {
  readonly code = 'BUDGET_NEAR_LIMIT';
  readonly alert: BudgetAlert;

  constructor(alert: BudgetAlert) {
    super(
      {
        success: false,
        code: 'BUDGET_NEAR_LIMIT',
        message: alert.message,
        alert,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
    this.name = 'BudgetNearLimitException';
    this.alert = alert;
  }
}

function completePrice(price?: LlmModelPricing) {
  if (!price) return undefined;
  const valid = (n?: number) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!(valid(price.inputPerMillion) || valid(price.inputPer1k))
    || !(valid(price.outputPerMillion) || valid(price.outputPer1k))) return undefined;
  return normalizeModelPricing(price);
}

function capabilityLevelScore(level?: ModelCapabilityLevel): number {
  if (level === 'high') return 3;
  if (level === 'medium' || level === true) return 2;
  if (level === 'low') return 1;
  return 0;
}

function tierRank(tier?: ModelCostTier): number {
  switch (tier) {
    case 'economy':
      return 1;
    case 'standard':
      return 2;
    case 'premium':
      return 3;
    case 'reasoning':
      return 4;
    default:
      return 0;
  }
}

function hasImageContent(messages: readonly LlmMessage[]): boolean {
  return messages.some(msg => {
    if (msg.role !== 'user' || !Array.isArray(msg.content)) return false;
    return msg.content.some(part =>
      part.type === 'image_url'
      || (part.type === 'file' && typeof part.file?.mimeType === 'string' && part.file.mimeType.toLowerCase().startsWith('image/')),
    );
  });
}

function hasNonTextMedia(messages: readonly LlmMessage[]): boolean {
  return messages.some(m => Array.isArray(m.content) && m.content.some(part => part.type !== 'text'));
}

function extractCombinedUserText(messages: readonly LlmMessage[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      const txt = extractPlainTextFromContent(msg.content).trim();
      if (txt) parts.push(txt);
    }
  }
  return parts.join('\n');
}

function extractCombinedSystemText(messages: readonly LlmMessage[]): string {
  return messages
    .filter((m): m is Extract<LlmMessage, { role: 'system' }> => m.role === 'system')
    .map(m => m.content)
    .join('\n');
}

/**
 * 自动识别任务类型，映射到六类业务路由场景：
 * - image_analysis（图片分析）
 * - data_extraction（数据提取）
 * - kb_summary（知识库摘要）
 * - complex_reasoning（复杂推理）
 * - simple_qa（简单问答）
 * - general（通用）
 */
export function classifyTaskType(params: {
  messages: readonly LlmMessage[];
  tools?: readonly unknown[];
  purpose?: string;
  taskType?: RoutingTaskType;
  outputSchema?: Record<string, unknown>;
  hasKnowledgeContext?: boolean;
  estimatedInputTokens?: number;
  routing?: LlmRoutingOptions;
}): { taskType: RoutingTaskType; source: 'explicit' | 'inferred'; reason: string } {
  if (params.taskType) {
    return {
      taskType: params.taskType,
      source: 'explicit',
      reason: `explicit taskType="${params.taskType}"`,
    };
  }

  const messages = params.messages;
  const tools = params.tools ?? [];
  const purpose = (params.purpose ?? '').trim().toLowerCase();
  const simpleMaxTokens = params.routing?.simpleMaxTokens && params.routing.simpleMaxTokens > 0
    ? params.routing.simpleMaxTokens
    : DEFAULT_SIMPLE_MAX_TOKENS;
  const complexMinTokens = params.routing?.complexMinTokens && params.routing.complexMinTokens > 0
    ? params.routing.complexMinTokens
    : DEFAULT_COMPLEX_MIN_TOKENS;
  const kbSummaryMinTokens = params.routing?.kbSummaryMinTokens && params.routing.kbSummaryMinTokens > 0
    ? params.routing.kbSummaryMinTokens
    : DEFAULT_KB_SUMMARY_MIN_TOKENS;

  const conversationTokens = messages
    .filter(msg => msg.role !== 'system')
    .reduce((sum, msg) => sum + estimateLlmMessageTokens(msg), 0);
  const inputTokens = params.estimatedInputTokens ?? (
    messages.reduce((sum, msg) => sum + estimateLlmMessageTokens(msg), 0)
    + estimateToolsSchemaTokens(tools as ToolSchemaLike[])
  );
  const taskLengthTokens = messages.length > 0 ? conversationTokens : inputTokens;

  // 1. 图片分析（最高优先级：包含图片内容必须走多模态模型）
  if (hasImageContent(messages)) {
    return {
      taskType: 'image_analysis',
      source: 'inferred',
      reason: 'detected image content in user messages',
    };
  }

  // 2. 数据提取（声明 outputSchema、特定结构化用途或明确结构化提取指令）
  const userText = extractCombinedUserText(messages);
  const systemText = extractCombinedSystemText(messages);
  const combinedText = `${systemText}\n${userText}`;

  if (
    params.outputSchema
    || purpose === 'output_repair'
    || purpose === 'memory_extraction'
    || purpose === 'rag_tagging'
    || purpose === 'data_extraction'
  ) {
    return {
      taskType: 'data_extraction',
      source: 'inferred',
      reason: params.outputSchema
        ? 'structured outputSchema declared'
        : `structured extraction purpose="${purpose}"`,
    };
  }

  if (EXTRACTION_PATTERN.test(userText)) {
    return {
      taskType: 'data_extraction',
      source: 'inferred',
      reason: 'matched structured data extraction intent',
    };
  }

  // 3. 知识库摘要（摘要用途，或知识库上下文 + 摘要指令 / 长文摘要）
  const hasToolKnowledge = Boolean(params.hasKnowledgeContext)
    || messages.some(m => m.role === 'tool' && m.content.length >= 200);
  if (purpose === 'summary' || purpose === 'kb_summary') {
    return {
      taskType: 'kb_summary',
      source: 'inferred',
      reason: `summary purpose="${purpose}"`,
    };
  }
  if (
    SUMMARY_PATTERN.test(userText)
    && (hasToolKnowledge || KB_CUE_PATTERN.test(combinedText) || inputTokens >= kbSummaryMinTokens)
  ) {
    return {
      taskType: 'kb_summary',
      source: 'inferred',
      reason: 'matched knowledge-base / long-document summarization intent',
    };
  }

  // 4. 复杂推理（规划/反思用途、推理关键词、多轮工具链或长上下文推理）
  if (purpose === 'make_plan' || purpose === 'review' || purpose === 'complex_reasoning') {
    return {
      taskType: 'complex_reasoning',
      source: 'inferred',
      reason: `reasoning purpose="${purpose}"`,
    };
  }
  const hasToolHistory = messages.some(m => m.role === 'tool' || (m.role === 'assistant' && m.tool_calls?.length));
  if (REASONING_PATTERN.test(userText)) {
    return {
      taskType: 'complex_reasoning',
      source: 'inferred',
      reason: 'matched complex reasoning cues in prompt',
    };
  }
  if (taskLengthTokens >= complexMinTokens || (hasToolHistory && messages.length >= 4)) {
    return {
      taskType: 'complex_reasoning',
      source: 'inferred',
      reason: taskLengthTokens >= complexMinTokens
        ? `large reasoning context (${taskLengthTokens} >= ${complexMinTokens} tokens)`
        : 'multi-step tool reasoning trajectory',
    };
  }

  // 5. 简单问答（短文本、无工具链、无多模态/结构化约束；按用户对话文本长度判定，不受 Agent 固定系统提示词和工具 Schema 干扰）
  const userMessageCount = messages.filter(m => m.role === 'user').length;
  if (taskLengthTokens <= simpleMaxTokens && !hasToolHistory && userMessageCount <= 2) {
    return {
      taskType: 'simple_qa',
      source: 'inferred',
      reason: `short Q&A (${taskLengthTokens} <= ${simpleMaxTokens} tokens)`,
    };
  }

  return {
    taskType: 'general',
    source: 'inferred',
    reason: 'default general task classification',
  };
}

interface CandidateRow {
  key: string;
  entry?: LlmModelOptions;
  compatible: boolean;
  currency?: string;
  cost?: number;
  latency?: number;
  active: number;
  multimodalExplicit: boolean;
  reasoningScore: number;
  structuredScore: number;
  longContext: boolean;
  contextWindow: number;
  tierRank: number;
  originalIndex: number;
}

function buildCandidateRow(
  key: string,
  originalIndex: number,
  entry: LlmModelOptions | undefined,
  llmPricing: Record<string, LlmModelPricing> | undefined,
  inputTokens: number,
  outputTokens: number,
  hasMedia: boolean,
  needsTools: boolean,
  explicitMaxTokens: number | undefined,
  longContextMinWindow: number,
  stats: ReadonlyMap<string, { latencyMs?: number; active: number }>,
): CandidateRow {
  const price = completePrice(
    entry?.pricing ?? llmPricing?.[key] ?? (entry?.model ? llmPricing?.[entry.model] : undefined),
  );
  const compatible = !(hasMedia && entry?.capabilities?.multimodal === false)
    && !(needsTools && entry?.capabilities?.toolCalling === false)
    && (!entry?.contextWindow || entry.contextWindow >= inputTokens + outputTokens)
    && (!entry?.maxTokens || entry.maxTokens >= outputTokens || explicitMaxTokens !== undefined);
  const observed = stats.get(key);
  const ctxWindow = typeof entry?.contextWindow === 'number' && entry.contextWindow > 0
    ? entry.contextWindow
    : 0;
  const longContext = entry?.capabilities?.longContext === true || ctxWindow >= longContextMinWindow;

  return {
    key,
    entry,
    compatible,
    currency: price?.currency,
    cost: price ? inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion : undefined,
    latency: observed?.latencyMs,
    active: observed?.active ?? 0,
    multimodalExplicit: entry?.capabilities?.multimodal === true,
    reasoningScore: capabilityLevelScore(entry?.capabilities?.reasoning),
    structuredScore: capabilityLevelScore(entry?.capabilities?.structuredOutput),
    longContext,
    contextWindow: ctxWindow,
    tierRank: tierRank(entry?.capabilities?.tier),
    originalIndex,
  };
}

function rankByStrategy(
  rows: CandidateRow[],
  strategy: 'cost' | 'latency' | 'balanced',
): string[] {
  const eligible = rows.filter(row => row.compatible);
  if (!eligible.length) return [];
  const currency = eligible.find(row => Boolean(row.currency))?.currency;
  const comparable = eligible.filter(row => strategy === 'latency' || (currency && row.currency === currency));
  if (!comparable.length) return [];
  const maxCost = Math.max(0, ...comparable.map(row => row.cost ?? 0)) || 1;
  const maxLatency = Math.max(1, ...comparable.map(row => row.latency ?? 1));
  const weight = strategy === 'cost' ? 1 : strategy === 'latency' ? 0 : 0.5;
  const score = (row: CandidateRow) => weight * (row.cost ?? 0) / maxCost
    + (1 - weight) * (row.latency ?? maxLatency) * (1 + row.active) / maxLatency;
  return [...comparable].sort((a, b) => score(a) - score(b) || a.originalIndex - b.originalIndex).map(r => r.key);
}

function sortCheapest(rows: CandidateRow[]): CandidateRow[] {
  return [...rows].sort((a, b) => {
    const aHasCost = a.cost !== undefined;
    const bHasCost = b.cost !== undefined;
    if (aHasCost && bHasCost && a.currency === b.currency && a.cost !== b.cost) {
      return a.cost! - b.cost!;
    }
    const aEco = a.tierRank === 1 ? 0 : 1;
    const bEco = b.tierRank === 1 ? 0 : 1;
    if (aEco !== bEco) return aEco - bEco;
    if (aHasCost !== bHasCost) return aHasCost ? -1 : 1;
    const aLat = a.latency ?? Number.MAX_SAFE_INTEGER;
    const bLat = b.latency ?? Number.MAX_SAFE_INTEGER;
    if (aLat !== bLat) return aLat - bLat;
    return a.originalIndex - b.originalIndex;
  });
}

function rankForTaskType(
  taskType: RoutingTaskType,
  rows: CandidateRow[],
  minContextWindow: number,
  preferTier?: ModelCostTier,
): { ordered: string[]; reason: string } {
  const compatible = rows.filter(r => r.compatible);
  if (!compatible.length) {
    return { ordered: [], reason: 'no compatible models found' };
  }

  const tierBonus = (row: CandidateRow) => (preferTier && row.entry?.capabilities?.tier === preferTier ? 1 : 0);

  switch (taskType) {
    case 'simple_qa': {
      // 低成本模型：优先 economy 分层与最低预估费用
      const sorted = sortCheapest(compatible);
      if (preferTier) {
        sorted.sort((a, b) => tierBonus(b) - tierBonus(a));
      }
      return {
        ordered: sorted.map(r => r.key),
        reason: 'selected lowest-cost compatible model for simple_qa',
      };
    }

    case 'complex_reasoning': {
      // 高能力推理模型：优先 reasoning 等级（high > medium/true > low）与 reasoning/premium 分层
      const sorted = [...compatible].sort((a, b) => {
        if (tierBonus(a) !== tierBonus(b)) return tierBonus(b) - tierBonus(a);
        if (a.reasoningScore !== b.reasoningScore) return b.reasoningScore - a.reasoningScore;
        if (a.tierRank !== b.tierRank) return b.tierRank - a.tierRank;
        // 若未显式声明 reasoning/tier，按高能力（通常上下文更大或更高规格定价）排序
        if (a.contextWindow !== b.contextWindow) return b.contextWindow - a.contextWindow;
        const aCost = a.cost ?? 0;
        const bCost = b.cost ?? 0;
        if (a.currency && a.currency === b.currency && aCost !== bCost) return bCost - aCost;
        return a.originalIndex - b.originalIndex;
      });
      return {
        ordered: sorted.map(r => r.key),
        reason: 'selected highest-capability reasoning model for complex_reasoning',
      };
    }

    case 'image_analysis': {
      // 多模态模型：优先显式支持 multimodal=true 的模型，严禁路由到 multimodal=false
      const explicitMultimodal = compatible.filter(r => r.multimodalExplicit);
      const pool = explicitMultimodal.length ? explicitMultimodal : compatible;
      const sorted = [...pool].sort((a, b) => {
        if (tierBonus(a) !== tierBonus(b)) return tierBonus(b) - tierBonus(a);
        const aHasCost = a.cost !== undefined;
        const bHasCost = b.cost !== undefined;
        if (aHasCost && bHasCost && a.currency === b.currency && a.cost !== b.cost) {
          return a.cost! - b.cost!;
        }
        return a.originalIndex - b.originalIndex;
      });
      return {
        ordered: sorted.map(r => r.key),
        reason: 'selected multimodal model for image_analysis',
      };
    }

    case 'kb_summary': {
      // 低成本长上下文模型：先筛选长上下文模型，再按低成本排序
      const longCtxModels = compatible.filter(r => r.longContext || r.contextWindow >= minContextWindow);
      const targetPool = longCtxModels.length ? longCtxModels : compatible;
      const sorted = sortCheapest(targetPool);
      if (preferTier) {
        sorted.sort((a, b) => tierBonus(b) - tierBonus(a));
      }
      return {
        ordered: sorted.map(r => r.key),
        reason: longCtxModels.length
          ? 'selected low-cost long-context model for kb_summary'
          : 'selected lowest-cost compatible model for kb_summary',
      };
    }

    case 'data_extraction': {
      // 结构化输出能力较强的模型：优先 structuredOutput 等级，其次工具调用/成本平衡
      const sorted = [...compatible].sort((a, b) => {
        if (tierBonus(a) !== tierBonus(b)) return tierBonus(b) - tierBonus(a);
        if (a.structuredScore !== b.structuredScore) return b.structuredScore - a.structuredScore;
        const aTool = a.entry?.capabilities?.toolCalling !== false ? 1 : 0;
        const bTool = b.entry?.capabilities?.toolCalling !== false ? 1 : 0;
        if (aTool !== bTool) return bTool - aTool;
        if (a.cost !== undefined && b.cost !== undefined && a.currency === b.currency && a.cost !== b.cost) {
          return a.cost - b.cost;
        }
        return a.originalIndex - b.originalIndex;
      });
      return {
        ordered: sorted.map(r => r.key),
        reason: 'selected strong structured-output model for data_extraction',
      };
    }

    default: {
      const balanced = rankByStrategy(compatible, 'balanced');
      return {
        ordered: balanced.length ? balanced : compatible.map(r => r.key),
        reason: 'balanced selection for general task',
      };
    }
  }
}

/**
 * 综合执行任务识别、模型能力路由、成本/延迟优化以及预算接近上限降级/提示策略。
 */
export function resolveRoutingDecision(
  config: ConfigService,
  keys: string[],
  messages: LlmMessage[],
  tools: unknown[],
  options: ModelRoutingOptions,
  stats: ReadonlyMap<string, { latencyMs?: number; active: number }>,
): RoutingEvaluationResult {
  const llm = readLlmConfig(config);
  const policy = llm?.routing;
  const strategy: RoutingStrategy = policy?.byPurpose?.[options.purpose ?? 'chat']
    ?? policy?.strategy
    ?? 'ordered';

  const inputTokens = messages.reduce((sum, msg) => sum + estimateLlmMessageTokens(msg), 0)
    + estimateToolsSchemaTokens(tools as ToolSchemaLike[]);
  const outputTokens = Math.min(
    options.maxTokens ?? Infinity,
    policy?.expectedOutputTokens && policy.expectedOutputTokens > 0 ? policy.expectedOutputTokens : 512,
  );
  const hasMedia = hasNonTextMedia(messages);
  const needsTools = tools.length > 0
    || messages.some(m => m.role === 'tool' || (m.role === 'assistant' && m.tool_calls?.length));
  const longContextMinWindow = policy?.longContextMinWindow && policy.longContextMinWindow > 0
    ? policy.longContextMinWindow
    : DEFAULT_LONG_CONTEXT_MIN_WINDOW;

  const autoClassify = policy?.autoClassify ?? (strategy === 'smart' || Boolean(policy?.tasks));
  const classification = autoClassify || options.taskType
    ? classifyTaskType({
      messages,
      tools,
      purpose: options.purpose,
      taskType: options.taskType,
      outputSchema: options.outputSchema,
      hasKnowledgeContext: options.hasKnowledgeContext,
      estimatedInputTokens: inputTokens,
      routing: policy,
    })
    : { taskType: 'general' as RoutingTaskType, source: 'inferred' as const, reason: 'classification disabled' };

  const reasons: string[] = [classification.reason];
  const explicitModelPinned = Boolean(options.model?.trim());
  const taskRoute = policy?.tasks?.[classification.taskType];
  const smartActive = strategy === 'smart' || Boolean(taskRoute) || Boolean(options.taskType);

  // 构建候选模型池
  let orderedCandidates = [...keys];

  const expandPoolKeys = (preferredKeys: readonly string[] = []): string[] => {
    const merged: string[] = [];
    const seen = new Set<string>();
    const add = (k: string) => {
      const trimmed = k.trim();
      if (!trimmed || seen.has(trimmed)) return;
      if (!llm?.models?.[trimmed]) return;
      seen.add(trimmed);
      merged.push(trimmed);
    };
    for (const k of preferredKeys) add(k);
    if (!policy?.restrictToFallbacks && Array.isArray(policy?.pool) && policy.pool.length > 0) {
      for (const k of policy.pool) add(k);
    }
    for (const k of keys) add(k);
    if (!policy?.restrictToFallbacks && !(Array.isArray(policy?.pool) && policy.pool.length > 0) && llm?.models) {
      for (const k of Object.keys(llm.models)) add(k);
    }
    return merged;
  };

  if (!explicitModelPinned && policy) {
    if (smartActive) {
      const taskExplicitModels = Array.isArray(taskRoute?.models)
        ? taskRoute.models.filter(k => Boolean(llm?.models?.[k]))
        : [];
      const poolKeys = expandPoolKeys(taskExplicitModels);
      const rows = poolKeys.map((key, idx) => buildCandidateRow(
        key,
        idx,
        llm?.models?.[key],
        llm?.pricing,
        inputTokens,
        outputTokens,
        hasMedia,
        needsTools,
        options.maxTokens,
        taskRoute?.minContextWindow ?? longContextMinWindow,
        stats,
      ));

      if (taskExplicitModels.length > 0) {
        // 先保留任务显式声明的兼容模型（若声明了 taskRoute.strategy 则对其再排序），其余兼容模型与原主备链作为兜底
        const taskExplicitSet = new Set(taskExplicitModels);
        const explicitRows = rows.filter(r => taskExplicitSet.has(r.key) && r.compatible);
        let prioritized: string[];
        if (
          taskRoute?.strategy === 'cost'
          || taskRoute?.strategy === 'latency'
          || taskRoute?.strategy === 'balanced'
        ) {
          prioritized = rankByStrategy(explicitRows, taskRoute.strategy);
          if (!prioritized.length) prioritized = explicitRows.map(r => r.key);
        } else {
          prioritized = explicitRows.map(r => r.key);
        }
        const fallbackTail = keys.filter(k => !prioritized.includes(k));
        if (prioritized.length > 0) {
          orderedCandidates = [...prioritized, ...fallbackTail];
          reasons.push(`applied task route models for ${classification.taskType}`);
        }
      } else if (strategy === 'smart') {
        const ranked = rankForTaskType(
          classification.taskType,
          rows,
          taskRoute?.minContextWindow ?? longContextMinWindow,
          taskRoute?.preferTier,
        );
        if (ranked.ordered.length > 0) {
          const tail = keys.filter(k => !ranked.ordered.includes(k));
          orderedCandidates = [...ranked.ordered, ...tail];
          reasons.push(ranked.reason);
        }
      }
    } else if (
      (strategy === 'cost' || strategy === 'latency' || strategy === 'balanced')
      && keys.length >= 2
    ) {
      const rows = keys.map((key, idx) => buildCandidateRow(
        key,
        idx,
        llm?.models?.[key],
        llm?.pricing,
        inputTokens,
        outputTokens,
        hasMedia,
        needsTools,
        options.maxTokens,
        longContextMinWindow,
        stats,
      ));
      const preferred = rankByStrategy(rows, strategy);
      if (preferred.length > 0) {
        orderedCandidates = [...preferred, ...keys.filter(key => !preferred.includes(key))];
        reasons.push(`ordered candidates by ${strategy} strategy`);
      }
    }
  }

  // 预算接近上限策略（降级 / 提示 / 降级并提示 / 拦截）
  const budgetCfg = policy?.budget;
  const budgetPolicyEnabled = budgetCfg?.enabled !== false && Boolean(options.budgetContext);
  let budgetStatus: RoutingDecision['budgetStatus'] = options.budgetContext ? 'ok' : undefined;
  let budgetUtilization = options.budgetContext?.utilization;
  let budgetAction: BudgetNearLimitAction | undefined;
  let downgraded = false;
  let downgradedFrom: string | undefined;
  let budgetWarning: BudgetAlert | undefined;
  let blockedByBudget = false;

  if (budgetPolicyEnabled && options.budgetContext) {
    const threshold = options.budgetContext.warningThresholdRatio
      ?? budgetCfg?.warningThresholdRatio
      ?? DEFAULT_BUDGET_WARNING_RATIO;
    const action: BudgetNearLimitAction = options.budgetContext.action
      ?? budgetCfg?.action
      ?? DEFAULT_BUDGET_ACTION;
    const utilization = Number(Math.max(0, options.budgetContext.utilization).toFixed(4));
    budgetUtilization = utilization;

    if (utilization >= threshold) {
      budgetStatus = utilization >= 1 ? 'exceeded' : 'near_limit';
      budgetAction = action;
      const beforeModel = orderedCandidates[0];
      const canDowngrade = (action === 'downgrade' || action === 'downgrade_and_warn')
        && (!explicitModelPinned || budgetCfg?.allowDowngradeOnExplicitModel === true);

      if (action === 'block') {
        blockedByBudget = true;
      } else if (canDowngrade) {
        const configuredDowngrades = Array.isArray(budgetCfg?.downgradeModels)
          ? budgetCfg.downgradeModels.filter(k => Boolean(llm?.models?.[k]))
          : [];
        const downgradePoolKeys = configuredDowngrades.length > 0
          ? configuredDowngrades
          : expandPoolKeys(orderedCandidates);
        const downgradeRows = downgradePoolKeys.map((key, idx) => buildCandidateRow(
          key,
          idx,
          llm?.models?.[key],
          llm?.pricing,
          inputTokens,
          outputTokens,
          hasMedia,
          needsTools,
          options.maxTokens,
          longContextMinWindow,
          stats,
        )).filter(r => r.compatible);

        const cheapest = configuredDowngrades.length > 0
          ? downgradeRows
          : sortCheapest(downgradeRows);
        const target = cheapest[0]?.key;
        if (target && target !== beforeModel) {
          downgraded = true;
          downgradedFrom = beforeModel;
          const orderedDowngradeKeys = cheapest.map(r => r.key);
          orderedCandidates = [
            ...orderedDowngradeKeys,
            ...orderedCandidates.filter(k => !orderedDowngradeKeys.includes(k)),
          ];
          reasons.push(`budget near limit (${Math.round(utilization * 100)}% >= ${Math.round(threshold * 100)}%): downgraded ${beforeModel} -> ${target}`);
        } else {
          reasons.push(`budget near limit (${Math.round(utilization * 100)}% >= ${Math.round(threshold * 100)}%): already on lowest-cost compatible model`);
        }
      }

      const pct = Math.round(utilization * 100);
      const defaultMsg = downgraded
        ? `预算使用率已达 ${pct}%，已按策略将模型从 ${downgradedFrom} 降级至 ${orderedCandidates[0]}。`
        : action === 'block'
          ? `预算使用率已达 ${pct}%（阈值 ${Math.round(threshold * 100)}%），已按策略拦截本次请求。`
          : `预算使用率已达 ${pct}%（接近上限阈值 ${Math.round(threshold * 100)}%），请注意控制调用成本。`;

      if (action === 'warn' || action === 'downgrade_and_warn' || action === 'block' || downgraded) {
        budgetWarning = {
          source: options.budgetContext.source ?? 'daily_quota',
          status: budgetStatus,
          utilization,
          threshold,
          action,
          ...(downgraded ? { downgraded: true, fromModel: downgradedFrom, toModel: orderedCandidates[0] } : {}),
          ...(options.budgetContext.spent !== undefined ? { spent: options.budgetContext.spent } : {}),
          ...(options.budgetContext.limit !== undefined ? { limit: options.budgetContext.limit } : {}),
          ...(options.budgetContext.currency ? { currency: options.budgetContext.currency } : {}),
          message: budgetCfg?.warningMessage ?? defaultMsg,
        };
      }
    }
  }

  return {
    candidates: orderedCandidates,
    blockedByBudget,
    decision: {
      taskType: classification.taskType,
      taskTypeSource: classification.source,
      strategy,
      selectedModel: orderedCandidates[0] ?? keys[0],
      candidates: orderedCandidates,
      ...(budgetStatus ? { budgetStatus } : {}),
      ...(budgetUtilization !== undefined ? { budgetUtilization } : {}),
      ...(budgetAction ? { budgetAction } : {}),
      ...(downgraded ? { downgraded: true, downgradedFrom } : {}),
      ...(budgetWarning ? { budgetWarning } : {}),
      reasons,
    },
  };
}

/** Reorder only the already-authorized fallback chain (or apply smart routing when configured). */
export function orderModels(
  config: ConfigService,
  keys: string[],
  messages: LlmMessage[],
  tools: unknown[],
  options: ModelRoutingOptions,
  stats: ReadonlyMap<string, { latencyMs?: number; active: number }>,
): string[] {
  return resolveRoutingDecision(config, keys, messages, tools, options, stats).candidates;
}

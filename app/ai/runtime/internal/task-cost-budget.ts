import { HttpException, HttpStatus } from '@nestjs/common';
import type {
  AiRuntimeOptions,
  BudgetNearLimitAction,
  LlmModelPricing,
  QuotaLimits,
} from '../../../config/bootstrap-options';
import type { ConfigService } from '../../../config/config.service';
import type {
  BudgetAlert,
  CostEstimate,
  TaskCostBudgetSnapshot,
  TokenUsage,
} from '../../contracts';
import {
  calculateUsageCost,
  normalizeModelPricing,
  type NormalizedModelPricing,
} from '../../trace/token-usage';
import { readLlmConfig } from './load-llm-config';

export const DEFAULT_TASK_BUDGET_WARNING_RATIO = 0.8;
export const DEFAULT_TASK_BUDGET_NEAR_LIMIT_ACTION: BudgetNearLimitAction = 'downgrade_and_warn';

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function validRatio(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1 ? value : undefined;
}

function validAction(value: unknown): BudgetNearLimitAction | undefined {
  if (value === 'downgrade' || value === 'warn' || value === 'downgrade_and_warn' || value === 'block') {
    return value;
  }
  return undefined;
}

function roundCost(value: number): number {
  return Number(value.toFixed(6));
}

function minDefined(values: Array<number | undefined>): number | undefined {
  let result: number | undefined;
  for (const v of values) {
    if (v === undefined) continue;
    result = result === undefined ? v : Math.min(result, v);
  }
  return result;
}

export interface TaskCostLimitErrorDetails {
  metric: 'task_cost' | 'task_tokens';
  limit: number;
  spent: number;
  estimatedCall?: number;
  currency?: string;
}

/**
 * 单次任务成本或 Token 超限时抛出的结构化异常（HTTP 429，code = TASK_COST_LIMIT_EXCEEDED）
 */
export class TaskCostLimitExceededError extends HttpException {
  readonly code = 'TASK_COST_LIMIT_EXCEEDED';
  readonly details: TaskCostLimitErrorDetails;

  constructor(message: string, details: TaskCostLimitErrorDetails) {
    super(
      {
        success: false,
        code: 'TASK_COST_LIMIT_EXCEEDED',
        message,
        ...details,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
    this.name = 'TaskCostLimitExceededError';
    this.details = details;
  }
}

export interface ResolvedTaskCostBudgetConfig {
  maxCostPerTask?: number;
  maxTokensPerTask?: number;
  warningRatio: number;
  nearLimitAction: BudgetNearLimitAction;
}

/**
 * 解析全局默认单次任务成本上限配置（兼容 ai.runtime 与 ai.llm.routing.budget）
 */
export function resolveTaskCostBudgetConfig(
  config?: Pick<ConfigService, 'get'>,
): ResolvedTaskCostBudgetConfig {
  const ai = config?.get<{ runtime?: AiRuntimeOptions }>('ai');
  const runtime = ai?.runtime ?? config?.get<AiRuntimeOptions>('ai.runtime');
  const routingBudget = config ? readLlmConfig(config as ConfigService)?.routing?.budget : undefined;

  const maxCostPerTask = positiveNumber(runtime?.maxCostPerTask ?? runtime?.maxCostPerRun);
  const maxTokensPerTask = positiveInt(runtime?.maxTokensPerTask ?? runtime?.maxTokensPerRun);
  const warningRatio = validRatio(runtime?.taskBudgetWarningRatio)
    ?? validRatio(routingBudget?.warningThresholdRatio)
    ?? DEFAULT_TASK_BUDGET_WARNING_RATIO;
  const nearLimitAction = validAction(runtime?.taskBudgetNearLimitAction)
    ?? validAction(routingBudget?.action)
    ?? DEFAULT_TASK_BUDGET_NEAR_LIMIT_ACTION;

  return {
    ...(maxCostPerTask !== undefined ? { maxCostPerTask } : {}),
    ...(maxTokensPerTask !== undefined ? { maxTokensPerTask } : {}),
    warningRatio,
    nearLimitAction,
  };
}

export interface TaskCostEvaluation {
  allowed: boolean;
  exceededMetric?: 'task_cost' | 'task_tokens';
  exceededMessage?: string;
  utilization: number;
  nearLimit: boolean;
  source: 'task_cost' | 'task_tokens';
  remainingCost?: number;
  remainingTokens?: number;
  /** 按剩余任务预算折算的最大允许输出 Token 上限（用于动态限制模型输出长度，防止单次调用直接击穿任务上限） */
  cappedMaxTokens?: number;
  spent: number;
  limit?: number;
  currency?: string;
}

/**
 * 单次任务成本上限跟踪器 (TaskCostBudgetTracker)
 *
 * - 支持在同一次运行的多轮迭代、辅助调用与子 Agent 委派树之间共享累计费用与 Token；
 * - 每次模型调用前执行前置成本/Token 检查与输出上限裁剪，防止超支；
 * - 每次模型调用后累加真实费用与 Token，并在接近上限时输出使用率供智能路由降级或提示。
 */
export class TaskCostBudgetTracker {
  readonly maxCost?: number;
  readonly maxTokens?: number;
  readonly warningRatio: number;
  readonly nearLimitAction: BudgetNearLimitAction;
  spentCost: number;
  spentTokens: number;
  currency?: string;
  readonly warnings: BudgetAlert[];

  constructor(options: {
    maxCost?: number;
    maxTokens?: number;
    spentCost?: number;
    spentTokens?: number;
    currency?: string;
    warningRatio?: number;
    nearLimitAction?: BudgetNearLimitAction;
    warnings?: BudgetAlert[];
  } = {}) {
    this.maxCost = positiveNumber(options.maxCost);
    this.maxTokens = positiveInt(options.maxTokens);
    this.spentCost = roundCost(Math.max(0, Number(options.spentCost ?? 0) || 0));
    this.spentTokens = Math.max(0, Math.floor(Number(options.spentTokens ?? 0) || 0));
    this.currency = options.currency;
    this.warningRatio = validRatio(options.warningRatio) ?? DEFAULT_TASK_BUDGET_WARNING_RATIO;
    this.nearLimitAction = validAction(options.nearLimitAction) ?? DEFAULT_TASK_BUDGET_NEAR_LIMIT_ACTION;
    this.warnings = Array.isArray(options.warnings) ? options.warnings.map(w => ({ ...w })) : [];
  }

  /**
   * 合并全局默认、配额限额、Agent 定义与单次请求覆盖，取最严格（最小正值）作为生效上限，
   * 防止低权限调用方通过请求参数放宽管理员配置的单次任务成本上限。
   */
  static createEffective(params: {
    config?: Pick<ConfigService, 'get'>;
    quotaLimits?: QuotaLimits;
    agentLimits?: {
      maxCostPerTask?: number;
      maxCostPerRun?: number;
      maxTokensPerTask?: number;
      maxTokensPerRun?: number;
    };
    requestLimits?: {
      maxCost?: number;
      maxTokens?: number;
    };
  }): TaskCostBudgetTracker | undefined {
    const base = resolveTaskCostBudgetConfig(params.config);
    const maxCost = minDefined([
      base.maxCostPerTask,
      positiveNumber(params.quotaLimits?.maxCostPerTask ?? params.quotaLimits?.maxCostPerRun),
      positiveNumber(params.agentLimits?.maxCostPerTask ?? params.agentLimits?.maxCostPerRun),
      positiveNumber(params.requestLimits?.maxCost),
    ]);
    const maxTokens = minDefined([
      base.maxTokensPerTask,
      positiveInt(params.quotaLimits?.maxTokensPerTask ?? params.quotaLimits?.maxTokensPerRun),
      positiveInt(params.agentLimits?.maxTokensPerTask ?? params.agentLimits?.maxTokensPerRun),
      positiveInt(params.requestLimits?.maxTokens),
    ]);
    if (maxCost === undefined && maxTokens === undefined) {
      return undefined;
    }
    return new TaskCostBudgetTracker({
      maxCost,
      maxTokens,
      warningRatio: base.warningRatio,
      nearLimitAction: base.nearLimitAction,
    });
  }

  static fromSnapshot(snapshot?: TaskCostBudgetSnapshot): TaskCostBudgetTracker | undefined {
    if (!snapshot) return undefined;
    if (snapshot.maxCost === undefined && snapshot.maxTokens === undefined) return undefined;
    return new TaskCostBudgetTracker(snapshot);
  }

  hasLimits(): boolean {
    return this.maxCost !== undefined || this.maxTokens !== undefined;
  }

  /**
   * 调用模型前执行单次任务预算评估：
   * 1. 已超限或本次最低输入+1输出成本必然超限时，返回 allowed=false；
   * 2. 计算在剩余任务预算内允许的最大输出 Token 上限；
   * 3. 计算当前使用率，判断是否达到接近上限预警阈值。
   */
  evaluateBeforeCall(params: {
    estimatedPromptTokens: number;
    pricing?: LlmModelPricing | NormalizedModelPricing;
    requestedMaxTokens?: number;
    expectedOutputTokens?: number;
  }): TaskCostEvaluation {
    const promptTokens = Math.max(1, Math.floor(params.estimatedPromptTokens || 0));
    const normalizedPricing = normalizeModelPricing(params.pricing);
    if (normalizedPricing && !this.currency) {
      this.currency = normalizedPricing.currency;
    }

    let cappedMaxTokens = params.requestedMaxTokens;
    let remainingTokens: number | undefined;
    let tokenUtil = 0;

    if (this.maxTokens !== undefined) {
      remainingTokens = Math.max(0, this.maxTokens - this.spentTokens);
      if (this.spentTokens >= this.maxTokens || remainingTokens < promptTokens + 1) {
        return {
          allowed: false,
          exceededMetric: 'task_tokens',
          exceededMessage: `Per-task token cap exceeded (${this.spentTokens}/${this.maxTokens}; prompt requires ${promptTokens} tokens)`,
          utilization: Math.max(1, this.spentTokens / this.maxTokens),
          nearLimit: true,
          source: 'task_tokens',
          remainingTokens: 0,
          spent: this.spentTokens,
          limit: this.maxTokens,
        };
      }
      const allowedOutputByTokens = remainingTokens - promptTokens;
      cappedMaxTokens = cappedMaxTokens !== undefined
        ? Math.min(cappedMaxTokens, allowedOutputByTokens)
        : allowedOutputByTokens;
      tokenUtil = this.spentTokens / this.maxTokens;
    }

    let remainingCost: number | undefined;
    let costUtil = 0;
    if (this.maxCost !== undefined) {
      remainingCost = roundCost(Math.max(0, this.maxCost - this.spentCost));
      if (this.spentCost >= this.maxCost) {
        return {
          allowed: false,
          exceededMetric: 'task_cost',
          exceededMessage: `Per-task cost cap exceeded (${this.spentCost}/${this.maxCost}${this.currency ? ` ${this.currency}` : ''})`,
          utilization: Math.max(1, this.spentCost / this.maxCost),
          nearLimit: true,
          source: 'task_cost',
          remainingCost: 0,
          ...(remainingTokens !== undefined ? { remainingTokens } : {}),
          spent: this.spentCost,
          limit: this.maxCost,
          currency: this.currency,
        };
      }

      if (normalizedPricing) {
        const minCallCost = calculateUsageCost(
          { inputTokens: promptTokens, outputTokens: 1, totalTokens: promptTokens + 1 },
          normalizedPricing,
        )?.totalCost ?? 0;
        if (roundCost(this.spentCost + minCallCost) > this.maxCost) {
          return {
            allowed: false,
            exceededMetric: 'task_cost',
            exceededMessage: `Per-task cost cap (${this.maxCost} ${normalizedPricing.currency}) cannot cover next call (spent=${this.spentCost}, minCall=${minCallCost})`,
            utilization: Math.max(1, (this.spentCost + minCallCost) / this.maxCost),
            nearLimit: true,
            source: 'task_cost',
            remainingCost,
            ...(remainingTokens !== undefined ? { remainingTokens } : {}),
            spent: this.spentCost,
            limit: this.maxCost,
            currency: normalizedPricing.currency,
          };
        }

        const promptCost = ((promptTokens * normalizedPricing.inputPerMillion) / 1_000_000);
        const remainingForOutput = Math.max(0, this.maxCost - this.spentCost - promptCost);
        if (normalizedPricing.outputPerMillion > 0) {
          const maxOutputByCost = Math.floor((remainingForOutput * 1_000_000) / normalizedPricing.outputPerMillion);
          if (maxOutputByCost < 1) {
            return {
              allowed: false,
              exceededMetric: 'task_cost',
              exceededMessage: `Per-task cost cap (${this.maxCost} ${normalizedPricing.currency}) leaves insufficient budget for output tokens`,
              utilization: 1,
              nearLimit: true,
              source: 'task_cost',
              remainingCost,
              spent: this.spentCost,
              limit: this.maxCost,
              currency: normalizedPricing.currency,
            };
          }
          cappedMaxTokens = cappedMaxTokens !== undefined
            ? Math.min(cappedMaxTokens, maxOutputByCost)
            : maxOutputByCost;
        }

        const expectedOutput = Math.min(
          cappedMaxTokens ?? Infinity,
          params.expectedOutputTokens ?? 256,
        );
        const projectedCallCost = calculateUsageCost(
          {
            inputTokens: promptTokens,
            outputTokens: Math.max(1, Number.isFinite(expectedOutput) ? Math.floor(expectedOutput) : 256),
            totalTokens: promptTokens + Math.max(1, Number.isFinite(expectedOutput) ? Math.floor(expectedOutput) : 256),
          },
          normalizedPricing,
        )?.totalCost ?? 0;
        costUtil = Math.max(
          this.spentCost / this.maxCost,
          (this.spentCost + projectedCallCost) / this.maxCost,
        );
      } else {
        costUtil = this.spentCost / this.maxCost;
      }
    }

    const useCost = this.maxCost !== undefined && (costUtil >= tokenUtil || this.maxTokens === undefined);
    const utilization = Number(Math.max(costUtil, tokenUtil).toFixed(4));
    return {
      allowed: true,
      utilization,
      nearLimit: utilization >= this.warningRatio,
      source: useCost ? 'task_cost' : 'task_tokens',
      ...(remainingCost !== undefined ? { remainingCost } : {}),
      ...(remainingTokens !== undefined ? { remainingTokens } : {}),
      ...(cappedMaxTokens !== undefined ? { cappedMaxTokens } : {}),
      spent: useCost ? this.spentCost : this.spentTokens,
      limit: useCost ? this.maxCost : this.maxTokens,
      ...(useCost && this.currency ? { currency: this.currency } : {}),
    };
  }

  /**
   * 强校验前置预算，超限时直接抛出 TaskCostLimitExceededError
   */
  assertBeforeCall(params: {
    estimatedPromptTokens: number;
    pricing?: LlmModelPricing | NormalizedModelPricing;
    requestedMaxTokens?: number;
    expectedOutputTokens?: number;
  }): TaskCostEvaluation {
    const evalResult = this.evaluateBeforeCall(params);
    if (!evalResult.allowed) {
      throw new TaskCostLimitExceededError(
        evalResult.exceededMessage ?? 'Per-task cost limit exceeded',
        {
          metric: evalResult.exceededMetric ?? 'task_cost',
          limit: evalResult.limit ?? 0,
          spent: evalResult.spent,
          ...(evalResult.currency ? { currency: evalResult.currency } : {}),
        },
      );
    }
    return evalResult;
  }

  /**
   * 累加一次实际模型调用消耗的 Token 与费用
   */
  recordActualCall(usage?: TokenUsage | null, cost?: CostEstimate): void {
    if (usage && typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) {
      this.spentTokens += Math.floor(usage.totalTokens);
    }
    if (cost && typeof cost.totalCost === 'number' && Number.isFinite(cost.totalCost) && cost.totalCost > 0) {
      if (!this.currency && cost.currency) {
        this.currency = cost.currency;
      }
      this.spentCost = roundCost(this.spentCost + cost.totalCost);
    }
  }

  recordWarning(alert?: BudgetAlert): void {
    if (!alert) return;
    this.warnings.push({ ...alert });
  }

  isExceeded(): boolean {
    if (this.maxCost !== undefined && this.spentCost > this.maxCost) return true;
    if (this.maxTokens !== undefined && this.spentTokens > this.maxTokens) return true;
    return false;
  }

  getUtilization(): {
    utilization: number;
    source: 'task_cost' | 'task_tokens';
    spent: number;
    limit?: number;
    currency?: string;
  } {
    const costRatio = this.maxCost ? this.spentCost / this.maxCost : 0;
    const tokenRatio = this.maxTokens ? this.spentTokens / this.maxTokens : 0;
    const useCost = this.maxCost !== undefined && (costRatio >= tokenRatio || this.maxTokens === undefined);
    return {
      utilization: Number(Math.max(costRatio, tokenRatio).toFixed(4)),
      source: useCost ? 'task_cost' : 'task_tokens',
      spent: useCost ? this.spentCost : this.spentTokens,
      limit: useCost ? this.maxCost : this.maxTokens,
      ...(useCost && this.currency ? { currency: this.currency } : {}),
    };
  }

  toSnapshot(): TaskCostBudgetSnapshot {
    return {
      ...(this.maxCost !== undefined ? { maxCost: this.maxCost } : {}),
      ...(this.maxTokens !== undefined ? { maxTokens: this.maxTokens } : {}),
      spentCost: this.spentCost,
      spentTokens: this.spentTokens,
      ...(this.currency ? { currency: this.currency } : {}),
      warningRatio: this.warningRatio,
      nearLimitAction: this.nearLimitAction,
      ...(this.warnings.length ? { warnings: this.warnings.map(w => ({ ...w })) } : {}),
    };
  }
}

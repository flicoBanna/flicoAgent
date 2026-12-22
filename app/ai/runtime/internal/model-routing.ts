import type { ConfigService } from '../../../config/config.service';
import type { LlmModelPricing } from '../../../config/bootstrap-options';
import type { LlmMessage } from '../../contracts';
import { normalizeModelPricing } from '../../trace/token-usage';
import { estimateLlmMessageTokens, estimateToolsSchemaTokens, type ToolSchemaLike } from './context-budget';
import { readLlmConfig } from './load-llm-config';

function completePrice(price?: LlmModelPricing) {
  if (!price) return undefined;
  const valid = (n?: number) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!(valid(price.inputPerMillion) || valid(price.inputPer1k))
    || !(valid(price.outputPerMillion) || valid(price.outputPer1k))) return undefined;
  return normalizeModelPricing(price);
}

/** Reorder only the already-authorized fallback chain. Never merge currencies or assume missing prices are zero. */
export function orderModels(
  config: ConfigService, keys: string[], messages: LlmMessage[], tools: unknown[],
  options: { model?: string; purpose?: string; maxTokens?: number },
  stats: ReadonlyMap<string, { latencyMs?: number; active: number }>,
): string[] {
  const llm = readLlmConfig(config);
  const policy = llm?.routing;
  if (!policy || options.model?.trim() || keys.length < 2) return keys;
  const strategy = policy.byPurpose?.[options.purpose ?? 'chat'] ?? policy.strategy;
  if (strategy !== 'cost' && strategy !== 'latency' && strategy !== 'balanced') return keys;
  const input = messages.reduce((sum, msg) => sum + estimateLlmMessageTokens(msg), 0)
    + estimateToolsSchemaTokens(tools as ToolSchemaLike[]);
  const output = Math.min(options.maxTokens ?? Infinity,
    policy.expectedOutputTokens && policy.expectedOutputTokens > 0 ? policy.expectedOutputTokens : 512);
  const media = messages.some(m => Array.isArray(m.content) && m.content.some(part => part.type !== 'text'));
  const needsTools = tools.length > 0 || messages.some(m => m.role === 'tool' || (m.role === 'assistant' && m.tool_calls?.length));
  const rows = keys.map(key => {
    const entry = llm?.models?.[key];
    const price = completePrice(entry?.pricing ?? llm?.pricing?.[key] ?? (entry?.model ? llm?.pricing?.[entry.model] : undefined));
    const compatible = !(media && entry?.capabilities?.multimodal === false)
      && !(needsTools && entry?.capabilities?.toolCalling === false)
      && (!entry?.contextWindow || entry.contextWindow >= input + output)
      && (!entry?.maxTokens || entry.maxTokens >= output || options.maxTokens !== undefined);
    const observed = stats.get(key);
    return { key, compatible, currency: price?.currency,
      cost: price ? input * price.inputPerMillion + output * price.outputPerMillion : undefined,
      latency: observed?.latencyMs, active: observed?.active ?? 0 };
  });
  const eligible = rows.filter(row => row.compatible);
  if (!eligible.length) return keys;
  const currency = eligible[0].currency;
  const comparable = eligible.filter(row => strategy === 'latency' || (currency && row.currency === currency));
  if (!comparable.length) return keys;
  const maxCost = Math.max(0, ...comparable.map(row => row.cost ?? 0)) || 1;
  const maxLatency = Math.max(1, ...comparable.map(row => row.latency ?? 1));
  const weight = strategy === 'cost' ? 1 : strategy === 'latency' ? 0 : 0.5;
  const score = (row: typeof rows[number]) => weight * (row.cost ?? 0) / maxCost
    + (1 - weight) * (row.latency ?? maxLatency) * (1 + row.active) / maxLatency;
  const preferred = comparable.sort((a, b) => score(a) - score(b)).map(row => row.key);
  return [...preferred, ...keys.filter(key => !preferred.includes(key))];
}

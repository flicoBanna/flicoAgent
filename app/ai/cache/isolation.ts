import { createHash } from 'node:crypto';
import type { ConfigService } from '../../config/config.service';
import type { AgentRunAccess, CacheIsolationContext } from '../contracts';
import { normalizeRagFilters } from '../rag/internal/metadata-filter';
import { readLlmConfig } from '../runtime/internal/load-llm-config';
import type { CacheIsolationInput } from './cache.interface';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 确定性递归规范化任意 JSON 值（对象键按字典序排列），避免键顺序漂移导致缓存误失配 */
export function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof RegExp) return value.toString();
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const entry = obj[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry);
    }
  }
  return sorted;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function uniqueSortedStrings(values?: readonly string[]): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const cleaned = [...new Set(values.map(v => String(v).trim()).filter(Boolean))].sort();
  return cleaned;
}

/**
 * 计算调用方有效权限集合的规范化 SHA-256 指纹。
 * 任何角色、部门、管理员标识、允许 Agent/Skill/Tool 列表或 RAG ACL 过滤条件的差异都会生成不同指纹，
 * 确保同租户内不同权限主体严禁共享缓存命中。
 */
export function computePermissionFingerprint(
  access?: AgentRunAccess,
  extra?: CacheIsolationInput['permissions'],
): string {
  const roles = uniqueSortedStrings([...(access?.roles ?? []), ...(extra?.roles ?? [])]);
  const agents = uniqueSortedStrings(
    extra?.agents !== undefined
      ? extra.agents
      : access?.agents,
  );
  const skills = uniqueSortedStrings(
    extra?.skills !== undefined
      ? extra.skills
      : access?.skills,
  );
  const tools = uniqueSortedStrings(extra?.tools);
  const mergedRagFilters = normalizeRagFilters([
    access?.ragFilter,
    ...(Array.isArray(extra?.ragFilter) ? extra.ragFilter : [extra?.ragFilter]),
  ]);

  const payload = {
    admin: Boolean(extra?.admin ?? access?.admin ?? false),
    department: extra?.department ?? access?.department ?? null,
    roles: roles ?? [],
    agents: agents ?? null,
    skills: skills ?? null,
    tools: tools ?? null,
    ragRead: extra?.ragRead ?? access?.ragRead ?? null,
    ingest: extra?.ingest ?? access?.ingest ?? null,
    approve: extra?.approve ?? access?.approve ?? null,
    ragFilter: mergedRagFilters,
    agent: extra?.agent ?? null,
    ...(extra?.extra ? { extra: extra.extra } : {}),
  };

  return sha256Hex(canonicalJson(payload));
}

/**
 * 解析 LLM 模型的规范化版本标识：`<modelKey>@<version || model || modelKey>`
 */
export function resolveModelVersion(
  config: Pick<ConfigService, 'get'> | undefined,
  modelKey?: string,
): string {
  const llm = config ? readLlmConfig(config as ConfigService) : undefined;
  const resolvedKey = (typeof modelKey === 'string' && modelKey.trim())
    ? modelKey.trim()
    : (typeof llm?.default === 'string' && llm.default.trim() ? llm.default.trim() : 'default');
  const entry = llm?.models?.[resolvedKey];
  const version = (typeof entry?.version === 'string' && entry.version.trim())
    ? entry.version.trim()
    : ((typeof entry?.model === 'string' && entry.model.trim()) ? entry.model.trim() : resolvedKey);
  return `${resolvedKey}@${version}`;
}

/**
 * 构造四维强隔离缓存上下文：
 * 1. 租户 (tenant)
 * 2. 权限指纹 (permissionHash)
 * 3. 模型版本 (modelVersion)
 * 4. 知识库版本 (kbVersion)
 */
export function buildCacheIsolationContext(
  input: CacheIsolationInput,
  config?: Pick<ConfigService, 'get'>,
): CacheIsolationContext {
  const rawTenant = input.tenant ?? input.scope ?? input.access?.scope;
  const tenant = typeof rawTenant === 'string' && rawTenant.trim()
    ? rawTenant.trim()
    : '__global__';

  const permissionHash = computePermissionFingerprint(input.access, input.permissions);

  const modelVersion = typeof input.modelVersion === 'string' && input.modelVersion.trim()
    ? input.modelVersion.trim()
    : resolveModelVersion(config, input.modelKey);

  const kbVersion = typeof input.kbVersion === 'string' && input.kbVersion.trim()
    ? input.kbVersion.trim()
    : 'kb:none';

  const partitionKey = sha256Hex(canonicalJson({
    tenant,
    permissionHash,
    modelVersion,
    kbVersion,
  }));

  return {
    tenant,
    permissionHash,
    modelVersion,
    kbVersion,
    partitionKey,
  };
}

import md5 from 'md5';
import { createSseParser } from './sse-parser.js';

const LEGACY_SIGN_KEY = 'klx05hb3n1c9ujp8uhxbs2ikkiowp212';
const AUTH_STORAGE_KEY = 'flico_ai_studio_auth_v1';

function toHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function getSubtleCrypto() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) {
    return globalThis.crypto.subtle;
  }
  return null;
}

function createNonce() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `n-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 从 sessionStorage 读取 AI Studio 鉴权配置（绝不写入 localStorage 持久化明文密钥）
 */
export function loadStudioAuth() {
  const fallback = { mode: 'session', keyId: '', secret: '' };
  if (typeof sessionStorage === 'undefined') return fallback;
  try {
    const raw = sessionStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return {
      mode: parsed && parsed.mode === 'hmac' ? 'hmac' : 'session',
      keyId: parsed && typeof parsed.keyId === 'string' ? parsed.keyId : '',
      secret: parsed && typeof parsed.secret === 'string' ? parsed.secret : '',
    };
  } catch (_) {
    return fallback;
  }
}

export function saveStudioAuth(auth) {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({
      mode: auth && auth.mode === 'hmac' ? 'hmac' : 'session',
      keyId: auth && typeof auth.keyId === 'string' ? auth.keyId.trim() : '',
      secret: auth && typeof auth.secret === 'string' ? auth.secret.trim() : '',
    }));
  } catch (_) {
    // 忽略隐私模式存储限制
  }
}

export function clearStudioAuth() {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.removeItem(AUTH_STORAGE_KEY);
  } catch (_) {
    // ignore
  }
}

/**
 * 生成与 ApiSignGuard 完全一致的请求鉴权头（支持 Session MD5 与 WebCrypto HMAC-SHA256）
 */
export async function buildAuthHeaders(method, pathWithQuery, rawBody, auth) {
  const active = auth || loadStudioAuth();
  const timestamp = String(Date.now());

  if (active.mode === 'hmac' && active.keyId && active.secret) {
    const subtle = getSubtleCrypto();
    if (!subtle) {
      throw new Error('当前浏览器环境不支持 WebCrypto HMAC 签名，请改用 HTTPS 或 Session 模式');
    }
    const encoder = new TextEncoder();
    const nonce = createNonce();
    const bodyBytes = encoder.encode(rawBody || '');
    const bodyHash = toHex(await subtle.digest('SHA-256', bodyBytes));
    const canonical = `${active.keyId}\n${method.toUpperCase()}\n${pathWithQuery}\n${timestamp}\n${nonce}\n${bodyHash}`;
    const cryptoKey = await subtle.importKey(
      'raw',
      encoder.encode(active.secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const sigBuffer = await subtle.sign('HMAC', cryptoKey, encoder.encode(canonical));
    return {
      'x-agent-key-id': active.keyId,
      'x-agent-nonce': nonce,
      s_t: timestamp,
      s_sign: toHex(sigBuffer),
    };
  }

  return {
    s_t: timestamp,
    s_sign: md5(`${LEGACY_SIGN_KEY}_${timestamp}`),
  };
}

function buildUrl(path, query) {
  if (!query || typeof query !== 'object') return path;
  const params = new URLSearchParams();
  Object.keys(query).forEach((key) => {
    const val = query[key];
    if (val !== undefined && val !== null && val !== '') {
      params.set(key, String(val));
    }
  });
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export async function aiRequest({ method = 'GET', path, query, body, auth, signal }) {
  const upper = method.toUpperCase();
  const url = buildUrl(path, query);
  const rawBody = body !== undefined ? JSON.stringify(body) : '';
  const headers = await buildAuthHeaders(upper, url, rawBody, auth);
  if (rawBody) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(url, {
    method: upper,
    headers,
    body: rawBody || undefined,
    credentials: 'same-origin',
    signal,
  });

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch (_) {
      payload = { message: text };
    }
  }

  if (!response.ok) {
    const message = (payload && (payload.message || payload.error)) || `请求失败 (HTTP ${response.status})`;
    const err = new Error(Array.isArray(message) ? message.join('; ') : String(message));
    err.status = response.status;
    err.code = payload && payload.code;
    err.payload = payload;
    throw err;
  }

  if (payload && payload.success === false) {
    const err = new Error(payload.message || '请求未通过服务端校验');
    err.status = response.status;
    err.code = payload.code;
    err.payload = payload;
    throw err;
  }

  return payload;
}

export async function aiTextRequest({ method = 'GET', path, query, auth, signal }) {
  const upper = method.toUpperCase();
  const url = buildUrl(path, query);
  const headers = await buildAuthHeaders(upper, url, '', auth);

  const response = await fetch(url, {
    method: upper,
    headers,
    credentials: 'same-origin',
    signal,
  });

  const text = await response.text();
  if (!response.ok) {
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch (_) {
      payload = { message: text };
    }
    const err = new Error((payload && (payload.message || payload.error)) || `请求失败 (HTTP ${response.status})`);
    err.status = response.status;
    throw err;
  }
  return text;
}

export async function aiStream({ method = 'POST', path, query, body, auth, signal, onEvent }) {
  const upper = method.toUpperCase();
  const url = buildUrl(path, query);
  const rawBody = body !== undefined ? JSON.stringify(body) : '';
  const headers = await buildAuthHeaders(upper, url, rawBody, auth);
  headers.Accept = 'text/event-stream';
  if (rawBody) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(url, {
    method: upper,
    headers,
    body: rawBody || undefined,
    credentials: 'same-origin',
    signal,
  });

  if (!response.ok) {
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch (_) {
      payload = { message: text };
    }
    const err = new Error((payload && payload.message) || `流式请求失败 (HTTP ${response.status})`);
    err.status = response.status;
    err.code = payload && payload.code;
    err.payload = payload;
    throw err;
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const fallbackText = await response.text();
    const parser = createSseParser(onEvent);
    parser.feed(fallbackText);
    parser.flush();
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parser = createSseParser(onEvent);

  try {
    let done = false;
    while (!done) {
      const chunk = await reader.read();
      done = Boolean(chunk.done);
      if (chunk.value) {
        parser.feed(decoder.decode(chunk.value, { stream: !done }));
      }
    }
    parser.feed(decoder.decode());
    parser.flush();
  } finally {
    try {
      reader.releaseLock();
    } catch (_) {
      // ignore
    }
  }
}

export const aiApi = {
  async workflow(route, body, auth) {
    const response = await aiRequest({
      method: body === undefined ? 'GET' : 'POST',
      path: '/api/ai/workflows' + route, body, auth,
    });
    return response.data;
  },
  getConfig(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/agent/config', auth });
  },
  listAgents(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/agent/list', auth });
  },
  listTools(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/tool/list', auth });
  },
  getGraph(mode, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/agent/graph', query: mode ? { mode } : undefined, auth });
  },
  getQuota(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/quota', auth });
  },
  runAgentStream(body, { auth, signal, onEvent }) {
    return aiStream({ method: 'POST', path: '/api/ai/agent/run/stream', body, auth, signal, onEvent });
  },
  modelStats(auth) {
    return aiRequest({ path: '/api/ai/agent/model-stats', auth });
  },
  listRuns(query, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/agent/runs', query, auth });
  },
  reviewRun(runId, action, body, auth) {
    return aiRequest({ method: body === undefined ? 'GET' : 'POST',
      path: '/api/ai/agent/runs/' + encodeURIComponent(runId) + '/' + action, body, auth });
  },
  getRun(runId, auth) {
    return aiRequest({ method: 'GET', path: `/api/ai/agent/runs/${encodeURIComponent(runId)}`, auth });
  },
  cancelRun(runId, auth) {
    return aiRequest({ method: 'POST', path: `/api/ai/agent/runs/${encodeURIComponent(runId)}/cancel`, auth });
  },
  decideApproval(runId, approvalId, approved, auth) {
    return aiRequest({
      method: 'POST',
      path: `/api/ai/agent/runs/${encodeURIComponent(runId)}/approval`,
      body: { approvalId, approved: Boolean(approved) },
      auth,
    });
  },
  listThreads(query, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/threads', query, auth });
  },
  getThread(threadId, auth) {
    return aiRequest({ method: 'GET', path: `/api/ai/threads/${encodeURIComponent(threadId)}`, auth });
  },
  renameThread(threadId, title, auth) {
    return aiRequest({
      method: 'PATCH',
      path: `/api/ai/threads/${encodeURIComponent(threadId)}`,
      body: { title },
      auth,
    });
  },
  clearThread(threadId, auth) {
    return aiRequest({
      method: 'POST',
      path: `/api/ai/threads/${encodeURIComponent(threadId)}/clear`,
      auth,
    });
  },
  deleteThread(threadId, auth) {
    return aiRequest({
      method: 'DELETE',
      path: `/api/ai/threads/${encodeURIComponent(threadId)}`,
      auth,
    });
  },
  listRagDocuments(auth, options) {
    const query = options && options.includeMeta ? { includeMeta: 'true' } : undefined;
    return aiRequest({ method: 'GET', path: '/api/ai/rag/documents', query, auth });
  },
  upsertRagDocument(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/rag/documents', body, auth });
  },
  deleteRagDocument(docId, auth) {
    return aiRequest({ method: 'DELETE', path: '/api/ai/rag/documents', body: { docId }, auth });
  },
  updateRagDocumentTags(body, auth) {
    return aiRequest({ method: 'PATCH', path: '/api/ai/rag/documents/tags', body, auth });
  },
  rebuildRag(auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/rag/rebuild', auth });
  },
  rebuildRagAsync(auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/rag/rebuild/async', auth });
  },
  listRagRebuildJobs(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/rag/rebuild/jobs', auth });
  },
  getRagRebuildJob(jobId, auth) {
    return aiRequest({
      method: 'GET',
      path: `/api/ai/rag/rebuild/jobs/${encodeURIComponent(jobId)}`,
      auth,
    });
  },
  previewRag(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/rag/preview', body, auth });
  },
  getRagChunk(id, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/rag/chunk', query: { id }, auth });
  },
  listRagChunks(query, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/rag/chunks', query, auth });
  },
  updateRagChunksTags(body, auth) {
    return aiRequest({ method: 'PATCH', path: '/api/ai/rag/chunks/tags', body, auth });
  },
  listRagTags(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/rag/tags', auth });
  },
  getRagTaggingRules(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/rag/tagging/rules', auth });
  },
  autoTagRag(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/rag/tags/auto', body, auth });
  },
  listWikiPages(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/rag/wiki/pages', auth });
  },
  getWikiPage(id, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/rag/wiki/page', query: { id }, auth });
  },
  getAccessMe(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/access/me', auth });
  },
  getAccessOverview(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/access/overview', auth });
  },
  saveAccessScope(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/access/scopes', body, auth });
  },
  deleteAccessScope(scope, auth) {
    return aiRequest({ method: 'DELETE', path: `/api/ai/access/scopes/${encodeURIComponent(scope)}`, auth });
  },
  createAccessKey(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/access/keys', body, auth });
  },
  updateAccessKey(keyId, body, auth) {
    return aiRequest({ method: 'PATCH', path: `/api/ai/access/keys/${encodeURIComponent(keyId)}`, body, auth });
  },
  rotateAccessKey(keyId, body, auth) {
    return aiRequest({ method: 'POST', path: `/api/ai/access/keys/${encodeURIComponent(keyId)}/rotate`, body: body || {}, auth });
  },
  deleteAccessKey(keyId, auth) {
    return aiRequest({ method: 'DELETE', path: `/api/ai/access/keys/${encodeURIComponent(keyId)}`, auth });
  },
  createAccessBinding(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/access/bindings', body, auth });
  },
  updateAccessBinding(id, body, auth) {
    return aiRequest({ method: 'PATCH', path: `/api/ai/access/bindings/${encodeURIComponent(id)}`, body, auth });
  },
  deleteAccessBinding(id, auth) {
    return aiRequest({ method: 'DELETE', path: `/api/ai/access/bindings/${encodeURIComponent(id)}`, auth });
  },
  previewAccess(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/access/preview', body, auth });
  },
  // E13: OpenTelemetry 可观测性与聚合统计
  getObservabilityMetrics(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/observability/metrics', auth });
  },
  getObservabilityPrometheus(auth) {
    return aiTextRequest({ method: 'GET', path: '/api/ai/observability/prometheus', auth });
  },
  listObservabilitySpans(query, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/observability/spans', query, auth });
  },
  flushObservability(auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/observability/flush', auth });
  },
  // E14: Cron 与 Webhook 自动化触发器
  listTriggers(auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/triggers', auth });
  },
  saveCronTrigger(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/triggers/cron', body, auth });
  },
  deleteCronTrigger(id, auth) {
    return aiRequest({ method: 'DELETE', path: `/api/ai/triggers/cron/${encodeURIComponent(id)}`, auth });
  },
  fireCronTrigger(id, auth) {
    return aiRequest({ method: 'POST', path: `/api/ai/triggers/cron/${encodeURIComponent(id)}/fire`, auth });
  },
  saveWebhookTrigger(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/triggers/webhooks', body, auth });
  },
  deleteWebhookTrigger(id, auth) {
    return aiRequest({ method: 'DELETE', path: `/api/ai/triggers/webhooks/${encodeURIComponent(id)}`, auth });
  },
  listTriggerExecutions(query, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/triggers/executions', query, auth });
  },
  // E15: 跨会话长期记忆（User Profile）
  getMemoryProfile(userId, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/memory/profile', query: userId ? { userId } : undefined, auth });
  },
  upsertMemoryFact(body, auth) {
    return aiRequest({ method: 'POST', path: '/api/ai/memory/profile/facts', body, auth });
  },
  deleteMemoryFact(factId, userId, auth) {
    return aiRequest({
      method: 'DELETE',
      path: `/api/ai/memory/profile/facts/${encodeURIComponent(factId)}`,
      query: userId ? { userId } : undefined,
      auth,
    });
  },
  clearMemoryProfile(userId, auth) {
    return aiRequest({ method: 'DELETE', path: '/api/ai/memory/profile', query: userId ? { userId } : undefined, auth });
  },
  listMemoryProfiles(query, auth) {
    return aiRequest({ method: 'GET', path: '/api/ai/memory/profiles', query, auth });
  },
};

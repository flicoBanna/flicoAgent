'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { IncomingMessage, ServerResponse } = require('node:http');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Duplex } = require('node:stream');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { ConfigService } = require('../../dist/config/config.service');
const {
  AiCacheService,
  BudgetNearLimitException,
  RedisCacheStore,
  LangChainPlannerService,
  LangGraphOrchestratorService,
  TaskCostBudgetTracker,
  TaskCostLimitExceededError,
  buildCacheIsolationContext,
  classifyTaskType,
  resolveRoutingDecision,
} = require('../../dist/core-public');
const { RetrieverService } = require('../../dist/ai/rag/retriever.service');
const { FileVectorStore } = require('../../dist/ai/store/reference/file-vector.store');
const { AgentScannerService } = require('../../dist/ai/agent/agent-scanner.service');
const { SkillScannerService } = require('../../dist/ai/skill/skill-scanner.service');
const { ToolRegistryService } = require('../../dist/ai/tool/tool-registry.service');
const { ExecutorService } = require('../../dist/ai/tool/executor.service');
const { TraceService } = require('../../dist/ai/trace/trace.service');
const { ThreadService } = require('../../dist/ai/memory/thread.service');
const { CheckpointService } = require('../../dist/ai/memory/checkpoint.service');
const { GuardrailService } = require('../../dist/ai/guardrail/guardrail.service');
const { QuotaService } = require('../../dist/ai/governance/quota.service');
const { InMemoryQuotaStore } = require('../../dist/ai/governance/quota-store');
const { createAtomicRedis } = require('../helpers/atomic-redis');

function dispatch(app, method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    let raw = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        raw += chunk;
        cb();
      },
    });
    socket.remoteAddress = '127.0.0.1';
    const payload = body !== undefined ? JSON.stringify(body) : '';
    const reqHeaders = {
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
      ...headers,
    };
    const req = new IncomingMessage(socket);
    Object.assign(req, {
      method,
      url,
      headers: Object.fromEntries(Object.entries(reqHeaders).map(([k, v]) => [k.toLowerCase(), String(v)])),
      httpVersion: '1.1',
    });
    req.complete = true;

    const res = new ServerResponse(req);
    const timeout = setTimeout(() => reject(new Error(`No response for ${method} ${url}`)), 3000);
    res.assignSocket(socket);
    res.useChunkedEncodingByDefault = false;
    res.on('error', reject);
    res.on('finish', () => {
      clearTimeout(timeout);
      const sep = raw.indexOf('\r\n\r\n');
      const text = sep === -1 ? raw : raw.slice(sep + 4);
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // leave as string
      }
      resolve({ status: res.statusCode, body: parsed });
    });

    app.getHttpAdapter().getInstance()(req, res);
    req.push(payload || null);
    if (payload) req.push(null);
  });
}

function makeConfig(ai) {
  return new ConfigService({ ai });
}

function makeModelPool(callLog = [], overrides = {}) {
  const createProvider = (name, fixedUsage, customHandler) => ({
    chat: async (messages, options) => {
      callLog.push({ model: name, messages, options });
      if (customHandler) {
        return customHandler(messages, options);
      }
      return {
        output: `reply-from-${name}`,
        message: { role: 'assistant', content: `reply-from-${name}` },
        usage: fixedUsage ?? { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      };
    },
  });

  return {
    default: 'standard',
    fallbacks: ['cheap', 'reasoning', 'vision', 'longctx_cheap', 'structured'],
    models: {
      standard: {
        model: 'standard-v1',
        version: 'v1',
        contextWindow: 16000,
        pricing: { inputPerMillion: 3, outputPerMillion: 6, currency: 'USD' },
        capabilities: { toolCalling: true, multimodal: false, tier: 'standard' },
        use: createProvider('standard'),
        ...overrides.standard,
      },
      cheap: {
        model: 'mini-v1',
        version: 'v1',
        contextWindow: 16000,
        pricing: { inputPerMillion: 0.2, outputPerMillion: 0.4, currency: 'USD' },
        capabilities: { toolCalling: true, multimodal: false, tier: 'economy' },
        use: createProvider('cheap'),
        ...overrides.cheap,
      },
      reasoning: {
        model: 'reasoner-r1',
        version: 'v1',
        contextWindow: 64000,
        pricing: { inputPerMillion: 10, outputPerMillion: 30, currency: 'USD' },
        capabilities: { toolCalling: true, multimodal: false, reasoning: 'high', tier: 'reasoning' },
        use: createProvider('reasoning'),
        ...overrides.reasoning,
      },
      vision: {
        model: 'vision-vl',
        version: 'v1',
        contextWindow: 32000,
        pricing: { inputPerMillion: 2, outputPerMillion: 4, currency: 'USD' },
        capabilities: { toolCalling: true, multimodal: true, tier: 'standard' },
        use: createProvider('vision'),
        ...overrides.vision,
      },
      longctx_cheap: {
        model: 'long-lite',
        version: 'v1',
        contextWindow: 128000,
        pricing: { inputPerMillion: 0.3, outputPerMillion: 0.6, currency: 'USD' },
        capabilities: { toolCalling: true, multimodal: false, longContext: true, tier: 'economy' },
        use: createProvider('longctx_cheap'),
        ...overrides.longctx_cheap,
      },
      structured: {
        model: 'struct-pro',
        version: 'v1',
        contextWindow: 32000,
        pricing: { inputPerMillion: 1.5, outputPerMillion: 3, currency: 'USD' },
        capabilities: { toolCalling: true, multimodal: false, structuredOutput: 'high', tier: 'standard' },
        use: createProvider('structured'),
        ...overrides.structured,
      },
    },
  };
}

describe('模型智能路由、三层隔离缓存与单次任务成本上限', () => {
  describe('1. 智能模型路由策略（6 类任务与预算降级/预警）', () => {
    it('按任务类型自动路由：简单问答→低成本、复杂推理→高推理、图片分析→多模态、知识库摘要→低成本长上下文、数据提取→强结构化', async () => {
      const calls = [];
      const llm = {
        ...makeModelPool(calls),
        routing: {
          strategy: 'smart',
          autoClassify: true,
        },
      };
      const planner = new LangChainPlannerService(makeConfig({ llm }));

      // 1) 简单问答 -> 低成本模型 cheap
      const simple = await planner.chat([{ role: 'user', content: '你好，今天的天气怎么样？' }]);
      assert.equal(simple.model, 'cheap');
      assert.equal(simple.routing.taskType, 'simple_qa');

      // 2) 复杂推理 -> 高能力推理模型 reasoning
      const complex = await planner.chat([{ role: 'user', content: '请逐步推导并深度分析分布式共识算法的架构设计权衡与根因排查方案。' }]);
      assert.equal(complex.model, 'reasoning');
      assert.equal(complex.routing.taskType, 'complex_reasoning');

      // 3) 图片分析 -> 多模态模型 vision
      const visionRes = await planner.chat([{
        role: 'user',
        content: [
          { type: 'text', text: '分析这张图片里的图表趋势' },
          { type: 'image_url', image_url: { url: 'https://example.com/chart.png' } },
        ],
      }]);
      assert.equal(visionRes.model, 'vision');
      assert.equal(visionRes.routing.taskType, 'image_analysis');

      // 4) 知识库摘要 -> 低成本长上下文模型 longctx_cheap
      const kbSummary = await planner.chat(
        [{ role: 'user', content: '请根据知识库文档内容给出要点摘要总结。' }],
        { hasKnowledgeContext: true },
      );
      assert.equal(kbSummary.model, 'longctx_cheap');
      assert.equal(kbSummary.routing.taskType, 'kb_summary');

      // 5) 数据提取 -> 结构化输出能力较强的模型 structured
      const extractRes = await planner.chat(
        [{ role: 'user', content: '张三，邮箱 zhangsan@example.com，金额 1200 元' }],
        {
          outputSchema: {
            type: 'object',
            properties: { name: { type: 'string' }, amount: { type: 'number' } },
            required: ['name', 'amount'],
          },
        },
      );
      assert.equal(extractRes.model, 'structured');
      assert.equal(extractRes.routing.taskType, 'data_extraction');

      // 6) 自然语言数据提取意图自动识别
      const cls = classifyTaskType({
        messages: [{ role: 'user', content: '请从下面合同中提取甲方名称、金额字段并输出 JSON' }],
      });
      assert.equal(cls.taskType, 'data_extraction');
    });

    it('支持按业务策略配置预算接近上限：自动降级并提示 / 仅提示 / 直接拦截，且降级尊重多模态兼容约束', async () => {
      const llm = {
        ...makeModelPool(),
        routing: {
          strategy: 'smart',
          budget: {
            enabled: true,
            warningThresholdRatio: 0.8,
            action: 'downgrade_and_warn',
          },
        },
      };
      const cfg = makeConfig({ llm });
      const planner = new LangChainPlannerService(cfg);

      // 复杂推理在预算使用率 85% 时自动降级到最低成本兼容模型 cheap，并附带 budgetWarning
      const downgraded = await planner.chat(
        [{ role: 'user', content: '请进行复杂推理和系统架构设计分析' }],
        {
          budgetContext: {
            utilization: 0.85,
            source: 'daily_quota',
            spent: 8.5,
            limit: 10,
            currency: 'USD',
          },
        },
      );
      assert.equal(downgraded.model, 'cheap');
      assert.equal(downgraded.routing.downgraded, true);
      assert.equal(downgraded.routing.downgradedFrom, 'reasoning');
      assert.equal(downgraded.budgetWarning.status, 'near_limit');
      assert.equal(downgraded.budgetWarning.downgraded, true);
      assert.equal(downgraded.budgetWarning.toModel, 'cheap');

      // 图片分析在预算接近上限时不会降级到不支持多模态的 cheap，仍保持兼容的 vision 模型但给出提示
      const visionNearLimit = await planner.chat(
        [{
          role: 'user',
          content: [
            { type: 'text', text: '识别图片中的错误日志' },
            { type: 'image_url', image_url: { url: 'https://example.com/err.png' } },
          ],
        }],
        {
          budgetContext: { utilization: 0.9, source: 'daily_quota', spent: 9, limit: 10, currency: 'USD' },
        },
      );
      assert.equal(visionNearLimit.model, 'vision');
      assert.ok(visionNearLimit.budgetWarning);
      assert.equal(visionNearLimit.budgetWarning.status, 'near_limit');

      // 仅提示模式 (warn)：保持高推理模型不降级，仅输出预警提示
      const warnOnly = await planner.chat(
        [{ role: 'user', content: '请进行深度架构设计分析' }],
        {
          budgetContext: { utilization: 0.88, source: 'daily_quota', action: 'warn' },
        },
      );
      assert.equal(warnOnly.model, 'reasoning');
      assert.equal(warnOnly.routing.downgraded, undefined);
      assert.ok(warnOnly.budgetWarning);

      // 拦截模式 (block)：直接抛出 429 BUDGET_NEAR_LIMIT
      await assert.rejects(
        () => planner.chat(
          [{ role: 'user', content: '你好' }],
          {
            budgetContext: { utilization: 0.95, source: 'daily_quota', action: 'block' },
          },
        ),
        (err) => err instanceof BudgetNearLimitException && err.code === 'BUDGET_NEAR_LIMIT' && err.getStatus() === 429,
      );
    });

    it('支持 tasks 显式业务映射覆盖默认自动选择', () => {
      const llm = {
        ...makeModelPool(),
        routing: {
          strategy: 'smart',
          tasks: {
            kb_summary: { models: ['standard', 'longctx_cheap'] },
          },
        },
      };
      const decision = resolveRoutingDecision(
        makeConfig({ llm }),
        ['standard', 'cheap', 'longctx_cheap'],
        [{ role: 'user', content: '总结知识库文档' }],
        [],
        { taskType: 'kb_summary' },
        new Map(),
      );
      assert.equal(decision.decision.selectedModel, 'standard');
      assert.equal(decision.decision.taskType, 'kb_summary');
    });
  });

  describe('2. 语义缓存、模型响应缓存、Embedding 缓存与四维严格隔离', () => {
    it('模型响应缓存与语义缓存命中零调用，且按租户、权限、模型版本、知识库版本四维严格隔离', async () => {
      const calls = [];
      let modelVersion = 'v1';
      const llm = {
        default: 'main',
        models: {
          main: {
            model: 'gpt-demo',
            get version() { return modelVersion; },
            pricing: { inputPerMillion: 10, outputPerMillion: 20, currency: 'USD' },
            use: {
              chat: async (messages) => {
                calls.push({ modelVersion, messages });
                const text = typeof messages[0]?.content === 'string' ? messages[0].content : '';
                return {
                  output: `ans#${calls.length}:${text.slice(0, 12)}`,
                  message: { role: 'assistant', content: `ans#${calls.length}:${text.slice(0, 12)}` },
                  usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
                };
              },
            },
          },
        },
      };

      // 自定义语义向量器：使语义等价句相似度 > 0.99，不相关句相似度 < 0.2
      let embedCalls = 0;
      const semanticEmbedder = {
        embed: async (texts) => {
          embedCalls++;
          return texts.map((t) => {
            if (t.includes('退款') || t.includes('退货')) return [0.99, 0.14, 0.0];
            return [0.0, 0.1, 0.995];
          });
        },
      };

      const cfg = makeConfig({
        llm,
        cache: {
          enabled: true,
          response: { enabled: true, ttlMs: 60_000 },
          semantic: { enabled: true, ttlMs: 60_000, similarityThreshold: 0.95, embedder: semanticEmbedder },
          embedding: { enabled: true, ttlMs: 60_000 },
        },
      });
      const cacheService = new AiCacheService(cfg);
      const planner = new LangChainPlannerService(cfg, undefined, cacheService);

      const baseAccess = {
        scope: 'tenant-a',
        roles: ['sales'],
        department: 'east',
        ragFilter: { eq: { region: 'east' } },
      };

      // 首次请求 -> miss
      const r1 = await planner.chat([{ role: 'user', content: '请问如何申请订单退款？' }], {
        cacheContext: { access: baseAccess, kbVersion: 'kb:v1' },
      });
      assert.equal(calls.length, 1);
      assert.equal(r1.cache.hit, false);

      // 1) 完全相同请求 -> 命中模型响应缓存 (response)
      const r2 = await planner.chat([{ role: 'user', content: '请问如何申请订单退款？' }], {
        cacheContext: { access: baseAccess, kbVersion: 'kb:v1' },
      });
      assert.equal(calls.length, 1);
      assert.equal(r2.cache.hit, true);
      assert.equal(r2.cache.layer, 'response');
      assert.equal(r2.output, r1.output);
      assert.equal(r2.usage, undefined);

      // 2) 流式对话也能直接命中响应缓存并推送 delta
      const deltas = [];
      const rStream = await planner.chatStream([{ role: 'user', content: '请问如何申请订单退款？' }], {
        cacheContext: { access: baseAccess, kbVersion: 'kb:v1' },
        onDelta: (chunk) => deltas.push(chunk),
      });
      assert.equal(calls.length, 1);
      assert.equal(rStream.cache.hit, true);
      assert.equal(rStream.cache.layer, 'response');
      assert.equal(deltas.join(''), r1.output);

      // 3) 语义等价不同表述 -> 命中语义缓存 (semantic)
      const rSem = await planner.chat([{ role: 'user', content: '订单退货退款流程怎么走？' }], {
        cacheContext: { access: baseAccess, kbVersion: 'kb:v1' },
      });
      assert.equal(calls.length, 1);
      assert.equal(rSem.cache.hit, true);
      assert.equal(rSem.cache.layer, 'semantic');
      assert.ok(rSem.cache.similarity >= 0.99);
      assert.equal(rSem.output, r1.output);

      // 4) 租户隔离：tenant-b 不可命中 tenant-a 缓存
      const rTenantB = await planner.chat([{ role: 'user', content: '请问如何申请订单退款？' }], {
        cacheContext: { access: { ...baseAccess, scope: 'tenant-b' }, kbVersion: 'kb:v1' },
      });
      assert.equal(calls.length, 2);
      assert.equal(rTenantB.cache.hit, false);
      assert.notEqual(rTenantB.output, r1.output);

      // 5) 权限隔离：同租户不同 ragFilter / 角色不可命中缓存
      const rDiffPerm = await planner.chat([{ role: 'user', content: '请问如何申请订单退款？' }], {
        cacheContext: {
          access: { ...baseAccess, ragFilter: { eq: { region: 'west' } } },
          kbVersion: 'kb:v1',
        },
      });
      assert.equal(calls.length, 3);
      assert.equal(rDiffPerm.cache.hit, false);

      // 6) 知识库版本隔离：kbVersion 从 kb:v1 升级到 kb:v2 后不命中旧缓存
      const rKbV2 = await planner.chat([{ role: 'user', content: '请问如何申请订单退款？' }], {
        cacheContext: { access: baseAccess, kbVersion: 'kb:v2' },
      });
      assert.equal(calls.length, 4);
      assert.equal(rKbV2.cache.hit, false);

      // 7) 模型版本隔离：modelVersion 从 v1 升级到 v2 后不命中旧缓存
      modelVersion = 'v2';
      const rModelV2 = await planner.chat([{ role: 'user', content: '请问如何申请订单退款？' }], {
        cacheContext: { access: baseAccess, kbVersion: 'kb:v1' },
      });
      assert.equal(calls.length, 5);
      assert.equal(rModelV2.cache.hit, false);

      // 8) 统计与精准维度失效验证
      const stats = await cacheService.getStats();
      assert.equal(stats.response.hits, 2);
      assert.equal(stats.semantic.hits, 1);
      assert.ok(stats.response.estimatedSavedCost > 0);
      assert.ok(embedCalls >= 1);

      const inv = await cacheService.invalidate({ tenant: 'tenant-b' });
      assert.ok(inv.response >= 1);
      // tenant-a 的 v2 依然可用
      const rStillHit = await planner.chat([{ role: 'user', content: '请问如何申请订单退款？' }], {
        cacheContext: { access: baseAccess, kbVersion: 'kb:v1' },
      });
      assert.equal(rStillHit.cache.hit, true);
      assert.equal(calls.length, 5);
    });

    it('Embedding 缓存批量复用 + 与 RetrieverService 知识库版本联动隔离', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'flico-emb-cache-'));
      try {
        let embedBatchCount = 0;
        let embeddedTexts = [];
        const customEmbedder = {
          embed: async (texts) => {
            embedBatchCount++;
            embeddedTexts.push(...texts);
            return texts.map((t) => {
              const score = t.includes('退款') ? 1 : 0;
              return [score, 1 - score, 0.5];
            });
          },
        };

        const cfg = makeConfig({
          embedding: {
            default: 'emb-main',
            models: {
              'emb-main': {
                model: 'emb-model',
                version: 'e1',
                use: customEmbedder,
              },
            },
          },
          rag: {
            mode: 'rag',
            topK: 3,
            acl: { enforceScope: true },
          },
          cache: {
            enabled: true,
            embedding: { enabled: true, ttlMs: 60_000 },
          },
        });

        const cacheService = new AiCacheService(cfg);
        const vectorStore = new FileVectorStore(join(workDir, 'vectors.json'));
        const retriever = new RetrieverService(vectorStore, cfg, undefined, cacheService);

        await retriever.upsertDocument(
          { docId: 'refund-policy.md', content: '申请退款请在 7 天内提交工单。' },
          { scope: 'tenant-a' },
        );
        const kbV1 = await retriever.getKnowledgeBaseVersion();
        assert.ok(kbV1.startsWith('kb:'));

        const callsBeforeQuery = embedBatchCount;
        // 同租户连续查询两次 -> 第二次完全命中 Embedding 缓存，不触发底层 embedder
        const q1 = await retriever.retrieve('如何退款', 3, undefined, { scope: 'tenant-a' });
        assert.equal(q1.hits.length, 1);
        assert.equal(embedBatchCount, callsBeforeQuery + 1);

        const q2 = await retriever.retrieve('如何退款', 3, undefined, { scope: 'tenant-a' });
        assert.equal(q2.hits.length, 1);
        assert.equal(embedBatchCount, callsBeforeQuery + 1);

        // 不同租户查询相同词 -> 按租户隔离，不会复用 tenant-a 的 Embedding 缓存
        await retriever.retrieve('如何退款', 3, undefined, { scope: 'tenant-b' });
        assert.equal(embedBatchCount, callsBeforeQuery + 2);

        // 知识库发生文档更新 -> kbVersion 自动变更，重新查询不复用旧知识库版本缓存
        await retriever.upsertDocument(
          { docId: 'refund-policy.md', content: '申请退款请在 15 天内提交工单（新版）。' },
          { scope: 'tenant-a' },
        );
        const kbV2 = await retriever.getKnowledgeBaseVersion();
        assert.notEqual(kbV2, kbV1);

        const callsAfterUpdate = embedBatchCount;
        await retriever.retrieve('如何退款', 3, undefined, { scope: 'tenant-a' });
        assert.equal(embedBatchCount, callsAfterUpdate + 1);

        // 直接批量测试：混合命中与未命中只计算缺失项
        const iso = buildCacheIsolationContext({
          tenant: 't1',
          permissions: { roles: ['reader'] },
          modelVersion: 'emb@v1',
          kbVersion: 'kb:100',
        });
        const beforeBatch = embedBatchCount;
        await cacheService.embedWithCache(['alpha', 'beta', 'alpha'], customEmbedder, iso);
        assert.equal(embedBatchCount, beforeBatch + 1);
        const mixed = await cacheService.embedWithCache(['alpha', 'gamma'], customEmbedder, iso);
        assert.equal(mixed.hits, 1);
        assert.equal(mixed.misses, 1);
        assert.equal(embedBatchCount, beforeBatch + 2);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    it('RedisCacheStore 完整支持精确响应缓存、语义缓存与按维度失效', async () => {
      const baseRedis = createAtomicRedis();
      const zsets = new Map();
      const getZset = (key) => {
        let m = zsets.get(key);
        if (!m) {
          m = new Map();
          zsets.set(key, m);
        }
        return m;
      };
      const redis = {
        ...baseRedis,
        async zadd(key, score, member) { getZset(key).set(String(member), Number(score)); return 1; },
        async zrange(key, start, stop) {
          const items = [...getZset(key).entries()].sort((a, b) => a[1] - b[1]).map(e => e[0]);
          const end = stop < 0 ? items.length + stop + 1 : stop + 1;
          return items.slice(start, end);
        },
        async zrevrange(key, start, stop) {
          const items = [...getZset(key).entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
          const end = stop < 0 ? items.length + stop + 1 : stop + 1;
          return items.slice(start, end);
        },
        async zrem(key, ...members) {
          const m = getZset(key);
          return members.reduce((n, k) => n + (m.delete(String(k)) ? 1 : 0), 0);
        },
        async zcard(key) { return getZset(key).size; },
        async mget(...keys) { return Promise.all(keys.map(k => baseRedis.get(k))); },
        async pexpire() { return 1; },
      };
      const store = new RedisCacheStore(redis, { prefix: 'test-cache' });
      const cfg = makeConfig({
        cache: {
          enabled: true,
          response: { enabled: true, ttlMs: 60_000 },
          semantic: { enabled: true, ttlMs: 60_000, similarityThreshold: 0.85, fallbackLocalEmbedding: true },
          embedding: { enabled: true, ttlMs: 60_000 },
        },
      });
      const cache = new AiCacheService(cfg, store);
      const isoA = cache.buildIsolationContext({ tenant: 't-redis-a', modelVersion: 'm@1', kbVersion: 'kb@1' });
      const isoB = cache.buildIsolationContext({ tenant: 't-redis-b', modelVersion: 'm@1', kbVersion: 'kb@1' });

      await cache.storeResponse({
        isolation: isoA,
        messages: [{ role: 'user', content: '如何使用企业知识库检索功能？' }],
        response: { output: 'redis-cached-answer', model: 'm', createdAt: Date.now() },
      });

      const exact = await cache.lookupResponse({
        isolation: isoA,
        messages: [{ role: 'user', content: '如何使用企业知识库检索功能？' }],
      });
      assert.equal(exact.hit, true);
      assert.equal(exact.layer, 'response');
      assert.equal(exact.response.output, 'redis-cached-answer');

      // 跨租户不可命中
      const cross = await cache.lookupResponse({
        isolation: isoB,
        messages: [{ role: 'user', content: '如何使用企业知识库检索功能？' }],
      });
      assert.equal(cross.hit, false);

      // 失效 t-redis-a 后不再命中
      const removed = await cache.invalidate({ tenant: 't-redis-a' });
      assert.ok(removed.response >= 1);
      const afterInv = await cache.lookupResponse({
        isolation: isoA,
        messages: [{ role: 'user', content: '如何使用企业知识库检索功能？' }],
      });
      assert.equal(afterInv.hit, false);
    });
  });

  describe('3. 单次任务成本上限（TaskCostBudgetTracker + Orchestrator 运行时强制执行）', () => {
    it('单次任务多轮调用超出 maxCostPerTask 时在下一轮前置拦截并标记 TASK_COST_LIMIT_EXCEEDED，接近上限时自动降级并推送 warning', async () => {
      let round = 0;
      const seenModels = [];
      const llm = {
        default: 'expensive',
        fallbacks: ['cheap'],
        routing: {
          strategy: 'smart',
          budget: {
            enabled: true,
            warningThresholdRatio: 0.7,
            action: 'downgrade_and_warn',
          },
        },
        models: {
          expensive: {
            model: 'exp-1',
            version: 'v1',
            pricing: { inputPerMillion: 1000, outputPerMillion: 1000, currency: 'USD' },
            capabilities: { toolCalling: true, reasoning: 'high', tier: 'reasoning' },
            use: {
              chat: async () => {
                round++;
                seenModels.push('expensive');
                return {
                  output: '',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{
                      id: `call_${round}`,
                      type: 'function',
                      function: { name: 'echo_tool', arguments: JSON.stringify({ step: round }) },
                    }],
                  },
                  // 1000 tokens * $1000/1M = $1.00
                  usage: { inputTokens: 500, outputTokens: 500, totalTokens: 1000 },
                };
              },
            },
          },
          cheap: {
            model: 'cheap-1',
            version: 'v1',
            pricing: { inputPerMillion: 100, outputPerMillion: 100, currency: 'USD' },
            capabilities: { toolCalling: true, tier: 'economy' },
            use: {
              chat: async () => {
                round++;
                seenModels.push('cheap');
                return {
                  output: '',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{
                      id: `call_${round}`,
                      type: 'function',
                      function: { name: 'echo_tool', arguments: JSON.stringify({ step: round }) },
                    }],
                  },
                  // 4000 tokens * $100/1M = $0.40
                  usage: { inputTokens: 2000, outputTokens: 2000, totalTokens: 4000 },
                };
              },
            },
          },
        },
      };

      const cfg = makeConfig({
        llm,
        runtime: {
          maxIterations: 6,
          maxCostPerTask: 1.2,
          taskBudgetWarningRatio: 0.7,
          taskBudgetNearLimitAction: 'downgrade_and_warn',
        },
      });

      const agents = new AgentScannerService();
      agents.agents.set('cost-guarded', {
        name: 'cost-guarded',
        skills: [],
        tools: ['echo_tool'],
        prompt: 'You are a careful assistant.',
      });
      const skills = new SkillScannerService();
      const tools = new ToolRegistryService();
      tools.register({
        name: 'echo_tool',
        description: 'Echoes input',
        inputSchema: { type: 'object', properties: { step: { type: 'number' } } },
        execute: async (input) => ({ echoed: input }),
      });

      const planner = new LangChainPlannerService(cfg);
      const guardrail = new GuardrailService(cfg);
      const executor = new ExecutorService(skills, tools, cfg, guardrail);
      const traceRuns = new Map();
      const traceStore = {
        save: async (run) => { traceRuns.set(run.runId, structuredClone(run)); },
        load: async (id) => (traceRuns.has(id) ? structuredClone(traceRuns.get(id)) : null),
        update: async (id, fn) => {
          const cur = traceRuns.get(id);
          if (!cur) return null;
          const next = (await fn(cur)) ?? cur;
          traceRuns.set(id, structuredClone(next));
          return structuredClone(next);
        },
      };
      const trace = new TraceService(traceStore, cfg);
      const threadService = new ThreadService(cfg);
      const checkpointStore = { save: async () => {}, load: async () => null };
      const checkpointService = new CheckpointService(checkpointStore);
      const quotaService = new QuotaService(cfg, new InMemoryQuotaStore());

      const orchestrator = new LangGraphOrchestratorService(
        agents, skills, tools, planner, executor, trace, threadService, checkpointService, guardrail, cfg, quotaService,
      );

      const events = [];
      await assert.rejects(
        () => orchestrator.run(
          'cost-guarded',
          '请进行复杂推理分析并逐步执行',
          (ev) => { events.push(ev); },
          undefined,
          { scope: 'tenant-cost' },
        ),
        (err) => err instanceof TaskCostLimitExceededError && err.code === 'TASK_COST_LIMIT_EXCEEDED',
      );

      // 第 1 轮走高推理模型 expensive ($1.00)，使用率 83% >= 70%
      // 第 2 轮触发预算接近上限：自动降级到 cheap ($0.40) 并推送 warning 事件，累计 $1.40 > $1.20
      // 第 3 轮前置校验直接以 TASK_COST_LIMIT_EXCEEDED 拦截，阻止继续烧钱
      assert.equal(seenModels[0], 'expensive');
      assert.equal(seenModels[1], 'cheap');
      assert.equal(seenModels.length, 2);
      assert.ok(events.some(e => e.type === 'warning' && e.warning.downgraded === true));

      const savedRun = [...traceRuns.values()][0];
      assert.equal(savedRun.status, 'failed');
      assert.equal(savedRun.failure.code, 'TASK_COST_LIMIT_EXCEEDED');
    });

    it('TaskCostBudgetTracker 合并限额遵循最严格原则：请求覆盖只能收紧，不可放宽管理员/Agent 上限', () => {
      const tracker = TaskCostBudgetTracker.createEffective({
        config: makeConfig({ runtime: { maxCostPerTask: 2.0 } }),
        quotaLimits: { maxCostPerTask: 1.5 },
        agentLimits: { maxCostPerTask: 1.0 },
        requestLimits: { maxCost: 5.0 }, // 试图放宽 -> 被忽略
      });
      assert.equal(tracker.maxCost, 1.0);

      const tighter = TaskCostBudgetTracker.createEffective({
        config: makeConfig({ runtime: { maxCostPerTask: 2.0 } }),
        requestLimits: { maxCost: 0.5 }, // 主动收紧 -> 生效
      });
      assert.equal(tighter.maxCost, 0.5);
    });
  });

  describe('4. HTTP 端到端集成（Chat / Cache Stats / Cache Invalidate / Model Stats / Config）', () => {
    it('完整贯通 /api/ai/chat、/api/ai/cache/stats、/api/ai/cache/invalidate、/api/ai/agent/model-stats 与 /api/ai/agent/config', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'flico-e2e-routing-cache-'));
      let app;
      try {
        let llmCalls = 0;
        const ai = {
          access: {
            keys: {
              'key-a': { secret: 'secret-a', scope: 'tenant-a', admin: true },
              'key-b': { secret: 'secret-b', scope: 'tenant-b' },
            },
          },
          store: {
            trace: { driver: 'file', path: join(workDir, 'traces') },
            memory: { driver: 'file', path: join(workDir, 'memory') },
            vector: { driver: 'file', path: join(workDir, 'vectors.json') },
          },
          llm: {
            default: 'standard',
            fallbacks: ['cheap', 'vision'],
            routing: {
              strategy: 'smart',
              budget: {
                enabled: true,
                warningThresholdRatio: 0.8,
                action: 'downgrade_and_warn',
              },
            },
            models: {
              standard: {
                model: 'std-1',
                version: 'v1',
                pricing: { inputPerMillion: 5, outputPerMillion: 10, currency: 'USD' },
                capabilities: { toolCalling: true, multimodal: false, reasoning: 'high', tier: 'reasoning' },
                use: {
                  chat: async () => {
                    llmCalls++;
                    return {
                      output: `std-answer-${llmCalls}`,
                      message: { role: 'assistant', content: `std-answer-${llmCalls}` },
                      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                    };
                  },
                },
              },
              cheap: {
                model: 'mini-1',
                version: 'v1',
                pricing: { inputPerMillion: 0.5, outputPerMillion: 1, currency: 'USD' },
                capabilities: { toolCalling: true, multimodal: false, tier: 'economy' },
                use: {
                  chat: async () => {
                    llmCalls++;
                    return {
                      output: `cheap-answer-${llmCalls}`,
                      message: { role: 'assistant', content: `cheap-answer-${llmCalls}` },
                      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                    };
                  },
                },
              },
              vision: {
                model: 'vl-1',
                version: 'v1',
                pricing: { inputPerMillion: 2, outputPerMillion: 4, currency: 'USD' },
                capabilities: { toolCalling: true, multimodal: true, tier: 'standard' },
                use: {
                  chat: async () => {
                    llmCalls++;
                    return {
                      output: `vision-answer-${llmCalls}`,
                      message: { role: 'assistant', content: `vision-answer-${llmCalls}` },
                      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                    };
                  },
                },
              },
            },
          },
          cache: {
            enabled: true,
            response: { enabled: true, ttlMs: 60_000 },
            semantic: { enabled: true, ttlMs: 60_000, similarityThreshold: 0.9, fallbackLocalEmbedding: true },
            embedding: { enabled: true, ttlMs: 60_000 },
          },
          runtime: {
            maxCostPerTask: 0.5,
          },
        };

        app = await NestFactory.create(AppModule.register({ ai }), { logger: false, rawBody: true });
        await app.init();

        const signed = (keyId, secret, method, url, bodyObj) => {
          const bodyStr = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
          const time = String(Date.now());
          const nonce = randomUUID();
          const digest = createHash('sha256').update(bodyStr).digest('hex');
          const sig = createHmac('sha256', secret)
            .update([keyId, method, url, time, nonce, digest].join('\n'))
            .digest('hex');
          return dispatch(app, method, url, bodyObj, {
            'x-agent-key-id': keyId,
            'x-agent-nonce': nonce,
            s_t: time,
            s_sign: sig,
          });
        };

        // 1) tenant-a 简单问答 -> 自动路由到 cheap 并写入缓存
        const first = await signed('key-a', 'secret-a', 'POST', '/api/ai/chat', { message: '你好，1+1等于几？' });
        assert.equal(first.status, 201);
        assert.equal(first.body.model, 'cheap');
        assert.equal(first.body.routing.taskType, 'simple_qa');
        assert.equal(first.body.cache.hit, false);
        assert.equal(llmCalls, 1);

        // 2) tenant-a 重复请求 -> 直接命中响应缓存
        const second = await signed('key-a', 'secret-a', 'POST', '/api/ai/chat', { message: '你好，1+1等于几？' });
        assert.equal(second.status, 201);
        assert.equal(second.body.cache.hit, true);
        assert.equal(second.body.cache.layer, 'response');
        assert.equal(second.body.output, first.body.output);
        assert.equal(llmCalls, 1);

        // 2b) tenant-b 相同问题 -> 租户隔离不命中 tenant-a 的缓存
        const tenantBRes = await signed('key-b', 'secret-b', 'POST', '/api/ai/chat', { message: '你好，1+1等于几？' });
        assert.equal(tenantBRes.status, 201);
        assert.equal(tenantBRes.body.cache.hit, false);
        assert.equal(llmCalls, 2);

        // 3) 单次任务成本上限校验：超小 maxCost 直接 429 TASK_COST_LIMIT_EXCEEDED
        const overCap = await signed('key-a', 'secret-a', 'POST', '/api/ai/chat', {
          message: '请用一万字详细解释操作系统内核',
          maxCost: 0.0000001,
        });
        assert.equal(overCap.status, 429);
        assert.equal(overCap.body.code, 'TASK_COST_LIMIT_EXCEEDED');

        // 4) 查询缓存统计接口（管理员 key-a 允许，非管理员 key-b 403）
        const forbiddenStats = await signed('key-b', 'secret-b', 'GET', '/api/ai/cache/stats');
        assert.equal(forbiddenStats.status, 403);

        const statsRes = await signed('key-a', 'secret-a', 'GET', '/api/ai/cache/stats');
        assert.equal(statsRes.status, 200);
        assert.equal(statsRes.body.success, true);
        assert.equal(statsRes.body.data.enabled, true);
        assert.equal(statsRes.body.data.response.hits, 1);

        // 5) 查询 /api/ai/agent/config 与 /api/ai/agent/model-stats
        const cfgRes = await signed('key-a', 'secret-a', 'GET', '/api/ai/agent/config');
        assert.equal(cfgRes.status, 200);
        assert.equal(cfgRes.body.llm.routing.strategy, 'smart');
        assert.equal(cfgRes.body.cache.enabled, true);
        assert.equal(cfgRes.body.taskCostBudget.maxCostPerTask, 0.5);

        const modelStatsRes = await signed('key-a', 'secret-a', 'GET', '/api/ai/agent/model-stats');
        assert.equal(modelStatsRes.status, 200);
        assert.equal(modelStatsRes.body.data.strategy, 'smart');
        assert.ok(modelStatsRes.body.data.cache);

        // 6) 调用 /api/ai/cache/invalidate 仅清空 tenant-a 缓存后，tenant-a 重新走模型，tenant-b 仍命中缓存
        const invRes = await signed('key-a', 'secret-a', 'POST', '/api/ai/cache/invalidate', { tenant: 'tenant-a' });
        assert.equal(invRes.status, 200);
        assert.ok(invRes.body.data.removed.response >= 1);

        const third = await signed('key-a', 'secret-a', 'POST', '/api/ai/chat', { message: '你好，1+1等于几？' });
        assert.equal(third.status, 201);
        assert.equal(third.body.cache.hit, false);
        assert.equal(llmCalls, 3);

        const tenantBHit = await signed('key-b', 'secret-b', 'POST', '/api/ai/chat', { message: '你好，1+1等于几？' });
        assert.equal(tenantBHit.status, 201);
        assert.equal(tenantBHit.body.cache.hit, true);
        assert.equal(llmCalls, 3);
      } finally {
        if (app) await app.close();
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    it('回归：带系统提示词与工具的 Agent 简单问答正确走 simple_qa、同步/异步 Agent 透传 routing 与 taskType、流式接口正确透传预算 warning 与 429 拦截', async () => {
      // 1) 系统提示词 + 大工具 Schema 下短问答依然识别为 simple_qa，且存在未定价模型时 balanced/smart 仍优先已配置链与定价模型
      const cls = classifyTaskType({
        messages: [
          { role: 'system', content: '你是项目助手，必须遵循所有规范。'.repeat(30) },
          { role: 'user', content: '你好' },
        ],
        tools: [
          { name: 't1', description: 'desc '.repeat(60), schema: { type: 'object', properties: { a: { type: 'string' } } } },
          { name: 't2', description: 'desc '.repeat(60), schema: { type: 'object', properties: { b: { type: 'string' } } } },
        ],
      });
      assert.equal(cls.taskType, 'simple_qa');

      const poolWithUnpriced = makeModelPool();
      const decision = resolveRoutingDecision(
        makeConfig({
          llm: {
            default: 'standard',
            fallbacks: ['cheap'],
            routing: { strategy: 'smart' },
            models: {
              unpriced_legacy: { model: 'legacy-1', use: { chat: async () => ({ output: 'legacy' }) } },
              ...poolWithUnpriced.models,
            },
          },
        }),
        ['standard', 'cheap'],
        [{ role: 'user', content: '介绍一下这个项目的模块组织和目录职责。'.repeat(15) }],
        [],
        {},
        new Map(),
      );
      assert.notEqual(decision.decision.selectedModel, 'unpriced_legacy');

      // 2) HTTP 端到端：验证 chat/stream 在日预算接近上限时的 warning 事件、block 429，以及异步 /api/ai/agent/runs 透传 taskType 与同步返回 routing
      const workDir = mkdtempSync(join(tmpdir(), 'flico-e2e-routing-regress-'));
      let appWarn;
      let appBlock;
      try {
        const buildApp = async (budgetAction) => {
          const ai = {
            access: { keys: { 'k1': { secret: 's1', scope: 't1', admin: true } } },
            store: {
              trace: { driver: 'file', path: join(workDir, `traces-${budgetAction}`) },
              memory: { driver: 'file', path: join(workDir, `memory-${budgetAction}`) },
              vector: { driver: 'file', path: join(workDir, `vectors-${budgetAction}.json`) },
            },
            quota: { enabled: true, default: { dailyCost: 1.0 } },
            llm: {
              default: 'standard',
              fallbacks: ['cheap', 'reasoning', 'structured'],
              routing: {
                strategy: 'smart',
                autoClassify: true,
                budget: { enabled: true, warningThresholdRatio: 0.8, action: budgetAction },
              },
              models: {
                standard: {
                  model: 'std-1',
                  pricing: { inputPerMillion: 3, outputPerMillion: 6, currency: 'USD' },
                  capabilities: { toolCalling: true, tier: 'standard' },
                  use: { chat: async () => ({ output: 'std', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } }) },
                },
                cheap: {
                  model: 'mini-1',
                  pricing: { inputPerMillion: 0.2, outputPerMillion: 0.4, currency: 'USD' },
                  capabilities: { toolCalling: true, tier: 'economy' },
                  use: {
                    chat: async (_m, opts) => {
                      if (opts?.stream) {
                        return (async function* () { yield 'cheap-stream'; }());
                      }
                      return { output: 'cheap-ok', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } };
                    },
                  },
                },
                reasoning: {
                  model: 'r1',
                  pricing: { inputPerMillion: 10, outputPerMillion: 30, currency: 'USD' },
                  capabilities: { toolCalling: true, reasoning: 'high', tier: 'reasoning' },
                  use: { chat: async () => ({ output: 'reason-ok', usage: { inputTokens: 50000, outputTokens: 12000, totalTokens: 62000 } }) },
                },
                structured: {
                  model: 'struct-1',
                  pricing: { inputPerMillion: 1.5, outputPerMillion: 3, currency: 'USD' },
                  capabilities: { toolCalling: true, structuredOutput: 'high', tier: 'standard' },
                  use: { chat: async () => ({ output: '{"ok":true}', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } }) },
                },
              },
            },
          };
          const instance = await NestFactory.create(AppModule.register({ ai }), { logger: false, rawBody: true });
          await instance.init();
          instance.get(AgentScannerService).agents.set('demo-agent', {
            name: 'demo-agent',
            skills: [],
            tools: [],
            prompt: 'You are a concise helper.',
          });
          return instance;
        };

        const signed = (instance, method, url, bodyObj) => {
          const bodyStr = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
          const time = String(Date.now());
          const nonce = randomUUID();
          const digest = createHash('sha256').update(bodyStr).digest('hex');
          const sig = createHmac('sha256', 's1')
            .update(['k1', method, url, time, nonce, digest].join('\n'))
            .digest('hex');
          return dispatch(instance, method, url, bodyObj, {
            'x-agent-key-id': 'k1',
            'x-agent-nonce': nonce,
            s_t: time,
            s_sign: sig,
          });
        };

        appWarn = await buildApp('downgrade_and_warn');
        // 紧凑 maxCost 下简单问答走 cheap 不应被默认昂贵模型定价误伤
        const tightSimple = await signed(appWarn, 'POST', '/api/ai/chat', { message: '你好', maxCost: 0.0015 });
        assert.equal(tightSimple.status, 201);
        assert.equal(tightSimple.body.model, 'cheap');
        assert.equal(tightSimple.body.budgetWarning, undefined);

        // 同步 Agent run 返回 routing
        const syncRun = await signed(appWarn, 'POST', '/api/ai/agent/run', { agent: 'demo-agent', input: '你好' });
        assert.equal(syncRun.status, 201);
        assert.equal(syncRun.body.data.routing.taskType, 'simple_qa');
        assert.equal(syncRun.body.data.routing.selectedModel, 'cheap');

        // 异步 Agent runs 透传 taskType
        const asyncSub = await signed(appWarn, 'POST', '/api/ai/agent/runs', {
          agent: 'demo-agent',
          input: '张三 100',
          taskType: 'data_extraction',
        });
        assert.equal(asyncSub.status, 202);
        let detail;
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 60));
          const polled = await signed(appWarn, 'GET', `/api/ai/agent/runs/${asyncSub.body.data.runId}`);
          detail = polled.body.data;
          if (detail && detail.status !== 'queued' && detail.status !== 'running') break;
        }
        assert.equal(detail.status, 'succeeded');
        assert.equal(detail.routing.taskType, 'data_extraction');
        assert.equal(detail.routing.selectedModel, 'structured');

        // 消耗 $0.86 / $1.00 日预算 -> 流式 chat/stream 推送 warning 且降级到 cheap
        const warm = await signed(appWarn, 'POST', '/api/ai/chat', { message: '请深度分析分布式系统架构权衡' });
        assert.equal(warm.status, 201);
        assert.equal(warm.body.model, 'reasoning');

        const streamWarn = await signed(appWarn, 'POST', '/api/ai/chat/stream', { message: '请继续深度分析架构权衡' });
        assert.equal(streamWarn.status, 201);
        assert.match(String(streamWarn.body), /event: warning\n/);
        assert.match(String(streamWarn.body), /"toModel":"cheap"/);
        assert.match(String(streamWarn.body), /event: done\ndata: \{"output":"cheap-stream"\}/);

        // block 模式：chat/stream 在未开始输出前直接返回 HTTP 429 BUDGET_NEAR_LIMIT
        appBlock = await buildApp('block');
        await signed(appBlock, 'POST', '/api/ai/chat', { message: '请深度分析分布式系统架构权衡' });
        const streamBlock = await signed(appBlock, 'POST', '/api/ai/chat/stream', { message: '你好' });
        assert.equal(streamBlock.status, 429);
        assert.equal(streamBlock.body.code, 'BUDGET_NEAR_LIMIT');
      } finally {
        if (appWarn) await appWarn.close();
        if (appBlock) await appBlock.close();
        rmSync(workDir, { recursive: true, force: true });
      }
    });
  });
});

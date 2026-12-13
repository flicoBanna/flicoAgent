const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { IncomingMessage, ServerResponse } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Duplex } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { NestFactory } = require('@nestjs/core');

const {
  AgentScannerService,
  CheckpointService,
  ConfigService,
  ExecutorService,
  FileMemoryStore,
  FileTraceStore,
  GuardrailService,
  LangChainPlannerService,
  LangGraphOrchestratorService,
  QuotaService,
  SkillScannerService,
  ThreadService,
  ToolRegistryService,
  TraceService,
  defineAgent,
} = require('../../dist/core-public');
const {
  InMemoryLongTermMemoryStore,
  InMemoryQuotaStore,
  LongTermMemoryService,
  OtlpHttpSpanExporter,
  generateSpanId,
  generateTraceId,
} = require('../../dist/nest-public');
const { AppModule } = require('../../dist/app.module');

function dispatch(app, method, url, headers, body) {
  return new Promise((resolve, reject) => {
    let raw = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) { raw += chunk; done(); },
    });
    socket.remoteAddress = '127.0.0.1';
    const req = new IncomingMessage(socket);
    Object.assign(req, { method, url, headers, httpVersion: '1.1' });
    req.complete = true;
    const res = new ServerResponse(req);
    const timeout = setTimeout(() => reject(new Error('No response for ' + method + ' ' + url)), 2000);
    res.assignSocket(socket);
    res.useChunkedEncodingByDefault = false;
    res.on('error', reject);
    res.on('finish', () => {
      clearTimeout(timeout);
      const sep = raw.indexOf('\r\n\r\n');
      const text = sep >= 0 ? raw.slice(sep + 4) : raw;
      resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {} });
    });
    app.getHttpAdapter().getInstance()(req, res);
    req.push(body || null);
    if (body) req.push(null);
  });
}

describe('P1/P2 预算计费、预留幂等、记忆代次与遥测可靠性闭环', () => {
  let tmpRoot;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'flico-p1p2-bmt-'));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  });

  it('共享队列跨实例接管预留，领取故障恢复后只执行一次，结算确认丢失后重启对账不重复', async () => {
    const { FileJobStore, RunBillingService } = require('../../dist/nest-public');
    const cfg = new ConfigService({
      agentConfig: { threadEnabled: false },
      ai: {
        runtime: { jobs: { pollIntervalMs: 10 } },
        quota: { enabled: true, budgetMode: 'hard', reserveTokensPerCall: 256, default: { dailyTokens: 256 } },
      },
    });
    const agents = new AgentScannerService(cfg);
    agents.agents.set('worker', defineAgent({ name: 'worker', prompt: 'test', tools: [], skills: [] }));
    const skills = new SkillScannerService(cfg);
    const tools = new ToolRegistryService(cfg);
    const store = new InMemoryQuotaStore();
    let calls = 0;
    const planner = {
      async plan() {
        calls++;
        return { planner: 'langchain', finalAnswer: 'ok', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      },
    };
    const create = () => {
      const trace = new TraceService(new FileTraceStore(join(tmpRoot, 'trace')));
      const jobs = new FileJobStore(join(tmpRoot, 'jobs.json'));
      const quota = new QuotaService(cfg, store);
      const orch = new LangGraphOrchestratorService(
        agents, skills, tools, planner, new ExecutorService(skills, tools), trace,
        new ThreadService(cfg), new CheckpointService(new FileMemoryStore(join(tmpRoot, 'mem'))),
        new GuardrailService(cfg), cfg, quota, ...Array(8).fill(undefined), jobs,
      );
      return { trace, jobs, quota, orch };
    };
    const a = create();
    const b = create();
    const access = { scope: 'tenant' };
    try {
      a.jobs.claimNext = async () => ({ claimed: null, deadLettered: [] });
      const cancelled = await a.orch.submit('worker', 'cancel', undefined, { scope: 'cancel' });
      await b.orch.cancel(cancelled.runId, { scope: 'cancel' });
      assert.equal((await b.quota.getQuotaStatus({ scope: 'cancel' })).reserved, undefined);

      const orphan = await a.orch.submit('worker', 'orphan', undefined, { scope: 'orphan' });
      a.orch.leaseService.stopRunLease(orphan.runId);
      await a.jobs.cancelByRunId(orphan.runId);
      await a.trace.updateRun(orphan.runId, { leaseExpiresAt: new Date(0).toISOString() });
      assert.equal((await b.orch.find(orphan.runId)).status, 'interrupted');
      assert.equal((await b.quota.getQuotaStatus({ scope: 'orphan' })).reserved, undefined);

      const { runId } = await a.orch.submit('worker', 'hello', undefined, access);
      a.orch.onModuleDestroy();
      assert.equal((await b.quota.getQuotaStatus(access)).reserved.tokens, 256);
      const claim = b.jobs.claimNext.bind(b.jobs);
      let attempts = 0;
      b.jobs.claimNext = async (...args) => {
        if (!attempts++) throw new Error('simulated claim failure');
        return claim(...args);
      };
      const update = b.trace.updateRun.bind(b.trace);
      let lost = false;
      b.trace.updateRun = (id, mutate) => update(id, record => {
        const pending = Object.values(record.quotaSettlements || {}).some(entry => entry.reservation);
        mutate(record);
        if (pending && !Object.values(record.quotaSettlements).some(entry => entry.reservation)) {
          lost = true;
          throw new Error('simulated confirmation failure');
        }
      });
      b.orch.schedulerService.startPolling();
      for (let i = 0; i < 120 && (await b.trace.load(runId)).status !== 'succeeded'; i++) await delay(15);
      const final = await b.trace.load(runId);
      assert.equal(final.status, 'succeeded', JSON.stringify(final.failure));
      assert.equal(calls, 1);
      assert.equal(lost, true);
      assert.equal(final.quotaBilled.tokens, 10);
      b.orch.onModuleDestroy();
      const quota = new QuotaService(cfg, store);
      const billing = new RunBillingService(cfg, a.trace, agents, quota);
      await billing.reconcilePendingQuota(runId);
      await billing.reconcilePendingQuota(runId);
      const status = await quota.getQuotaStatus(access);
      assert.equal(status.used.tokens, 10);
      assert.equal(status.reserved, undefined);
      assert.equal(Object.values((await a.trace.load(runId)).quotaSettlements)[0].reservation, undefined);
      billing.dispose();
    } finally {
      a.orch.onModuleDestroy();
      b.orch.onModuleDestroy();
    }
  });

  describe('1. 子 Agent 运行树共享预算账户（不漏计、不重复计费、硬预算拦截）', () => {
    it('soft 模式下父 Agent (20 Token) + 子 Agent (1500 Token) 均准确计入租户配额（总计 1520）', async () => {
      const cfg = new ConfigService({
        agentConfig: { threadEnabled: false },
        ai: {
          quota: {
            enabled: true,
            budgetMode: 'soft',
            default: { dailyTokens: 5000 },
          },
        },
      });
      const agents = new AgentScannerService(cfg);
      agents.agents.set('child', defineAgent({
        name: 'child',
        prompt: 'CHILD_SYS',
        skills: [],
        tools: [],
      }));
      agents.agents.set('parent', defineAgent({
        name: 'parent',
        prompt: 'PARENT_SYS',
        skills: [],
        tools: [],
        delegates: ['child'],
      }));
      const skills = new SkillScannerService(cfg);
      const tools = new ToolRegistryService(cfg);
      const quotaStore = new InMemoryQuotaStore();
      const quotaService = new QuotaService(cfg, quotaStore);
      const trace = new TraceService(new FileTraceStore(join(tmpRoot, 'sub-soft-trace')));

      let parentTurn = 0;
      const planner = {
        async plan(messages) {
          const sys = String(messages[0]?.content ?? '');
          if (sys.includes('CHILD_SYS')) {
            return {
              planner: 'langchain',
              finalAnswer: 'child-result',
              usage: { inputTokens: 500, outputTokens: 1000, totalTokens: 1500 },
            };
          }
          parentTurn++;
          if (parentTurn === 1) {
            return {
              planner: 'langchain',
              toolCalls: [{ id: 'del-1', name: 'agent-delegate', args: { agent: 'child', input: 'do heavy work' } }],
              response: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'del-1', type: 'function', function: { name: 'agent-delegate', arguments: '{"agent":"child","input":"do heavy work"}' } }],
              },
              usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
            };
          }
          return {
            planner: 'langchain',
            finalAnswer: 'parent-done',
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          };
        },
      };

      const orch = new LangGraphOrchestratorService(
        agents, skills, tools, planner,
        new ExecutorService(skills, tools),
        trace,
        new ThreadService(cfg),
        new CheckpointService(new FileMemoryStore(join(tmpRoot, 'sub-soft-mem'))),
        new GuardrailService(cfg),
        cfg,
        quotaService,
      );
      try {
        const res = await orch.run('parent', 'start', undefined, undefined, { scope: 'tenant-a' });
        assert.equal(res.output, 'parent-done');
        const st = await quotaService.getQuotaStatus({ scope: 'tenant-a' });
        assert.equal(st.used.tokens, 1520);
      } finally {
        orch.onModuleDestroy();
      }
    });

    it('hard 模式下日限额 1000 时，子 Agent 消耗受共享预算账户约束并在超额时拒绝整棵运行树', async () => {
      const cfg = new ConfigService({
        agentConfig: { threadEnabled: false },
        ai: {
          quota: {
            enabled: true,
            budgetMode: 'hard',
            default: { dailyTokens: 1000 },
          },
        },
      });
      const agents = new AgentScannerService(cfg);
      agents.agents.set('child', defineAgent({
        name: 'child',
        prompt: 'CHILD_HARD_SYS ' + 'x'.repeat(3500),
        skills: [],
        tools: [],
      }));
      agents.agents.set('parent', defineAgent({
        name: 'parent',
        prompt: 'PARENT_HARD_SYS',
        skills: [],
        tools: [],
        delegates: ['child'],
      }));
      const skills = new SkillScannerService(cfg);
      const tools = new ToolRegistryService(cfg);
      const quotaStore = new InMemoryQuotaStore();
      const quotaService = new QuotaService(cfg, quotaStore);
      const trace = new TraceService(new FileTraceStore(join(tmpRoot, 'sub-hard-trace')));

      let childLlmCalled = 0;
      const planner = {
        async plan(messages) {
          const sys = String(messages[0]?.content ?? '');
          if (sys.includes('CHILD_HARD_SYS')) {
            childLlmCalled++;
            return {
              planner: 'langchain',
              finalAnswer: 'should-not-run',
              usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
            };
          }
          return {
            planner: 'langchain',
            toolCalls: [{ id: 'del-h1', name: 'agent-delegate', args: { agent: 'child', input: 'big child' } }],
            response: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'del-h1', type: 'function', function: { name: 'agent-delegate', arguments: '{"agent":"child","input":"big child"}' } }],
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        },
      };

      const orch = new LangGraphOrchestratorService(
        agents, skills, tools, planner,
        new ExecutorService(skills, tools),
        trace,
        new ThreadService(cfg),
        new CheckpointService(new FileMemoryStore(join(tmpRoot, 'sub-hard-mem'))),
        new GuardrailService(cfg),
        cfg,
        quotaService,
      );
      try {
        await assert.rejects(
          () => orch.run('parent', 'start', undefined, undefined, { scope: 'tenant-hard' }),
          err => err.code === 'QUOTA_EXCEEDED' || err.status === 429,
        );
        assert.equal(childLlmCalled, 0);
        const st = await quotaService.getQuotaStatus({ scope: 'tenant-hard' });
        assert.equal(st.used.tokens, 20);
        assert.equal(st.reserved, undefined);
      } finally {
        orch.onModuleDestroy();
      }
    });
  });

  describe('2. 硬预算约束模型输出上限 maxTokens 并在切备后重算', () => {
    it('Chat 接口按获批额度限制传入模型的 maxTokens，额度不足以容纳提示词与输出时直接 429 拒绝', async () => {
      const seenMaxTokens = [];
      const nestApp = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: false },
        apiSignVerify: { whiteList: ['/api/ai/chat'] },
        ai: {
          store: {
            trace: join(tmpRoot, 'cap-trace'),
            memory: { path: join(tmpRoot, 'cap-mem') },
            vector: { path: join(tmpRoot, 'cap-vec.json') },
          },
          quota: {
            enabled: true,
            budgetMode: 'hard',
            reserveTokensPerCall: 256,
            default: { dailyTokens: 100 },
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                maxTokens: 500,
                use: {
                  async chat(_messages, opts) {
                    seenMaxTokens.push(opts.maxTokens);
                    const outTok = Math.min(opts.maxTokens || 500, 70);
                    return { output: 'capped-ok', usage: { inputTokens: 15, outputTokens: outTok, totalTokens: 15 + outTok } };
                  },
                },
              },
            },
          },
        },
      }), { logger: false });
      await nestApp.init();
      try {
        const raw1 = JSON.stringify({ message: 'short prompt' });
        const r1 = await dispatch(nestApp, 'POST', '/api/ai/chat', {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw1),
        }, raw1);
        assert.equal(r1.status, 201);
        assert.equal(seenMaxTokens.length, 1);
        assert.ok(seenMaxTokens[0] > 0 && seenMaxTokens[0] < 100, 'Expected maxTokens capped below 100, got ' + seenMaxTokens[0]);

        // 此时剩余日额度约 15 tokens；发送超长提示词应因不足输出上限在模型调用前直接 429 拒绝
        const raw2 = JSON.stringify({ message: 'long prompt '.repeat(40) });
        const r2 = await dispatch(nestApp, 'POST', '/api/ai/chat', {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw2),
        }, raw2);
        assert.equal(r2.status, 429);
        assert.equal(r2.body.code, 'QUOTA_EXCEEDED');
        assert.equal(seenMaxTokens.length, 1);

        const st = await nestApp.get(QuotaService).getQuotaStatus({});
        assert.equal(st.reserved, undefined);
      } finally {
        await nestApp.close();
      }
    });

    it('Fallback 切备后按候选模型重算剩余输出 maxTokens 上限', async () => {
      const seenFallbackOpts = [];
      const cfg = new ConfigService({
        ai: {
          llm: {
            default: 'primary',
            models: {
              primary: {
                maxTokens: 2048,
                fallbacks: ['backup'],
                use: {
                  async chat() {
                    throw Object.assign(new Error('503 primary down'), { status: 503 });
                  },
                },
              },
              backup: {
                maxTokens: 1024,
                use: {
                  async chat(_msgs, opts) {
                    seenFallbackOpts.push(opts.maxTokens);
                    return { output: 'backup-ok', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } };
                  },
                },
              },
            },
          },
        },
      });
      const planner = new LangChainPlannerService(cfg);
      const res = await planner.chat([{ role: 'user', content: 'hello fallback' }], {
        hardBudgetTokens: 60,
      });
      assert.equal(res.output, 'backup-ok');
      assert.equal(seenFallbackOpts.length, 1);
      assert.ok(seenFallbackOpts[0] > 0 && seenFallbackOpts[0] < 60, 'Expected fallback maxTokens < 60, got ' + seenFallbackOpts[0]);
    });
  });

  describe('3. 预留结算存储端幂等、失败重试与超时回收', () => {
    it('存储失败后重试可继续释放预留；复制同一预留记录重复结算不会重复扣费或误释放其他请求预留；超时自动回收', async () => {
      const baseStore = new InMemoryQuotaStore();
      let failSettleOnce = true;
      const flakyStore = {
        incrementWindow: (k, w, n) => baseStore.incrementWindow(k, w, n),
        getDailyUsage: (k, d) => baseStore.getDailyUsage(k, d),
        addDailyUsage: (k, d, delta) => baseStore.addDailyUsage(k, d, delta),
        tryReserveDailyUsage: (k, d, r, l, n) => baseStore.tryReserveDailyUsage(k, d, r, l, n),
        settleDailyUsage: async (k, d, r, a, o) => {
          if (failSettleOnce) {
            failSettleOnce = false;
            throw new Error('transient store failure');
          }
          return baseStore.settleDailyUsage(k, d, r, a, o);
        },
      };

      const cfg = new ConfigService({
        ai: {
          quota: {
            enabled: true,
            budgetMode: 'hard',
            reservationTtlMs: 80,
            default: { dailyTokens: 200 },
          },
        },
      });
      const quota = new QuotaService(cfg, flakyStore);

      const d1 = await quota.reserveBudget({}, { tokens: 50 });
      assert.equal(d1.allowed, true);
      const res1 = d1.reservation;

      // 另一笔并发请求占用 40 预留额度
      const d2 = await quota.reserveBudget({}, { tokens: 40 });
      assert.equal(d2.allowed, true);

      // 1) 第一次结算存储失败：settled 保持 false，重试可成功释放 res1 并写入 30
      await assert.rejects(() => quota.settleReservation(res1, { tokens: 30 }), /transient store failure/);
      assert.equal(res1.settled, false);

      await quota.settleReservation(res1, { tokens: 30 });
      assert.equal(res1.settled, true);

      let st = await quota.getQuotaStatus({});
      assert.equal(st.used.tokens, 30);
      assert.equal(st.reserved.tokens, 40);

      // 2) 复制 res1 并重置 settled/settledSubjects 再次结算：存储端按 reservation.id 严格去重，不重复扣费且不误减 d2 的 40
      const clonedRes1 = {
        ...res1,
        settled: false,
        settledSubjects: {},
      };
      await quota.settleReservation(clonedRes1, { tokens: 30 });
      st = await quota.getQuotaStatus({});
      assert.equal(st.used.tokens, 30);
      assert.equal(st.reserved.tokens, 40);

      // 3) 超过 reservationTtlMs 后 d2 的遗留预留自动回收
      await delay(100);
      st = await quota.getQuotaStatus({});
      assert.equal(st.used.tokens, 30);
      assert.equal(st.reserved, undefined);
      assert.equal(st.remaining.tokens, 170);
    });
  });

  describe('4. 参数错误自动释放预留额度（无 400 泄漏）', () => {
    it('POST /api/ai/chat 参数非法抛出 400 时，Guard 已预留的 40 Token 立即回收不泄漏', async () => {
      const nestApp = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: false },
        apiSignVerify: { whiteList: ['/api/ai/chat'] },
        ai: {
          store: {
            trace: join(tmpRoot, 'leak-trace'),
            memory: { path: join(tmpRoot, 'leak-mem') },
            vector: { path: join(tmpRoot, 'leak-vec.json') },
          },
          quota: {
            enabled: true,
            budgetMode: 'hard',
            reserveTokensPerCall: 40,
            default: { dailyTokens: 100 },
          },
          llm: {
            default: 'mock',
            models: {
              mock: { use: { async chat() { return { output: 'ok', usage: { totalTokens: 10 } }; } } },
            },
          },
        },
      }), { logger: false });
      await nestApp.init();
      try {
        const badRaw = JSON.stringify({});
        const res = await dispatch(nestApp, 'POST', '/api/ai/chat', {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(badRaw),
        }, badRaw);
        assert.equal(res.status, 400);

        const st = await nestApp.get(QuotaService).getQuotaStatus({});
        assert.equal(st.used.tokens, 0);
        assert.equal(st.reserved, undefined);
        assert.equal(st.remaining.tokens, 100);
      } finally {
        await nestApp.close();
      }
    });
  });

  describe('5. 清空长期记忆后旧提取任务无法写回（删除代次/墓碑 + 取消信号）', () => {
    it('clearProfile 立即中止进行中的提取任务，即使提取器忽略 AbortSignal 返回结果也无法写回已清空画像', async () => {
      const cfg = new ConfigService({
        ai: {
          memory: {
            longTerm: {
              enabled: true,
              mode: 'llm',
              asyncExtraction: true,
            },
          },
        },
      });
      const store = new InMemoryLongTermMemoryStore();
      const ltm = new LongTermMemoryService(cfg, store);

      await ltm.upsertFact({
        scope: 't1',
        userId: 'u1',
        category: 'preference',
        content: '偏好深色模式',
      });

      let observedSignalAborted = false;
      let releaseExtractor;
      const extractorStarted = new Promise((resolve) => {
        ltm.scheduleExtraction({
          scope: 't1',
          userId: 'u1',
          userText: '我喜欢用 TypeScript 写后端',
          assistantOutput: '好的',
          extractor: async (_msgs, opts) => {
            resolve();
            await new Promise(r => { releaseExtractor = r; });
            observedSignalAborted = Boolean(opts.signal && opts.signal.aborted);
            // 即使提取器忽略 signal 强行返回事实，也必须被 clearEpoch 拒绝
            return JSON.stringify([{ category: 'preference', content: '喜欢用 TypeScript 写后端', confidence: 0.95 }]);
          },
        });
      });

      await extractorStarted;
      await ltm.clearProfile('t1', 'u1');
      assert.equal(await ltm.getProfile('t1', 'u1'), null);

      releaseExtractor();
      await ltm.flushPendingExtractions();

      assert.equal(observedSignalAborted, true);
      assert.equal(await ltm.getProfile('t1', 'u1'), null);
      assert.equal((await ltm.listProfiles('t1')).length, 0);

      // 清空之后新发起的写入仍可正常落盘
      await ltm.upsertFact({
        scope: 't1',
        userId: 'u1',
        category: 'preference',
        content: '清空后的新偏好',
      });
      const fresh = await ltm.getProfile('t1', 'u1');
      assert.equal(fresh.facts.length, 1);
      assert.equal(fresh.facts[0].content, '清空后的新偏好');
    });
  });

  describe('6. OTLP 遥测有界重试、准确丢弃计数与持久化缓冲', () => {
    const makeSpan = (name) => ({
      traceId: generateTraceId(),
      spanId: generateSpanId(),
      name,
      kind: 'INTERNAL',
      startTimeUnixNano: '1000000',
      endTimeUnixNano: '2000000',
      durationMs: 1,
      attributes: { 'gen_ai.operation.name': 'chat' },
      status: { code: 'OK' },
    });

    it('遇到临时 503 时按有界退避重试并在恢复后成功导出；耗尽重试且无缓冲时准确计入 droppedSpans', async () => {
      let attempts = 0;
      const recovering = new OtlpHttpSpanExporter(
        {
          endpoint: 'http://otel.local/v1/traces',
          batchSize: 10,
          flushIntervalMs: 60000,
          maxRetries: 2,
          retryDelayMs: 15,
          maxRetryDelayMs: 50,
        },
        { serviceName: 'flico-agent', serviceVersion: '1.0.7' },
        async () => {
          attempts++;
          if (attempts <= 2) {
            return new Response('unavailable', { status: 503 });
          }
          return new Response('', { status: 200 });
        },
      );
      recovering.export([makeSpan('a'), makeSpan('b')]);
      await recovering.flush();
      assert.equal(attempts, 3);
      assert.equal(recovering.getStats().exportedSpans, 2);
      assert.equal(recovering.getStats().droppedSpans, 0);
      assert.equal(recovering.getStats().retriedBatches, 2);
      await recovering.shutdown();

      let failAttempts = 0;
      const failing = new OtlpHttpSpanExporter(
        {
          endpoint: 'http://otel.local/v1/traces',
          batchSize: 10,
          flushIntervalMs: 60000,
          maxRetries: 1,
          retryDelayMs: 10,
        },
        { serviceName: 'flico-agent', serviceVersion: '1.0.7' },
        async () => {
          failAttempts++;
          return new Response('unavailable', { status: 503 });
        },
      );
      failing.export([makeSpan('c'), makeSpan('d')]);
      await failing.flush();
      assert.equal(failAttempts, 2);
      assert.equal(failing.getStats().exportErrors, 1);
      assert.equal(failing.getStats().droppedSpans, 2);
      assert.equal(failing.getStats().exportedSpans, 0);
      await failing.shutdown();
    });

    it('配置 spoolPath 时临时故障落盘缓冲，新实例在远端恢复后自动重放并清空缓冲', async () => {
      const spoolPath = join(tmpRoot, 'otlp-spool.json');
      const downExporter = new OtlpHttpSpanExporter(
        {
          endpoint: 'http://otel.local/v1/traces',
          batchSize: 10,
          flushIntervalMs: 60000,
          maxRetries: 1,
          retryDelayMs: 10,
          spoolPath,
        },
        { serviceName: 'flico-agent', serviceVersion: '1.0.7' },
        async () => new Response('down', { status: 503 }),
      );
      downExporter.export([makeSpan('audit-1'), makeSpan('audit-2')]);
      await downExporter.flush();
      assert.equal(downExporter.getStats().droppedSpans, 0);
      assert.equal(downExporter.getStats().spooledSpans, 2);
      await downExporter.shutdown();

      const received = [];
      const recoveredExporter = new OtlpHttpSpanExporter(
        {
          endpoint: 'http://otel.local/v1/traces',
          batchSize: 10,
          flushIntervalMs: 60000,
          maxRetries: 1,
          retryDelayMs: 10,
          spoolPath,
        },
        { serviceName: 'flico-agent', serviceVersion: '1.0.7' },
        async (_url, init) => {
          received.push(JSON.parse(init.body));
          return new Response('', { status: 200 });
        },
      );
      await recoveredExporter.flush();
      assert.equal(received.length, 1);
      assert.equal(recoveredExporter.getStats().exportedSpans, 2);
      assert.equal(recoveredExporter.getStats().spooledSpans, 0);
      assert.equal(recoveredExporter.getStats().droppedSpans, 0);
      await recoveredExporter.shutdown();
    });
  });
});

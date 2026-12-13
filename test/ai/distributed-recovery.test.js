const assert = require('node:assert/strict');
const { mkdtemp, rm, mkdir, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { MysqlJobStore, FileJobStore } = require('../../dist/ai/runtime/jobs/job-store');
const { RetrieverService } = require('../../dist/ai/rag/retriever.service');
const { FileVectorStore } = require('../../dist/ai/store/reference/file-vector.store');
const { directoryRagSource } = require('../../dist/ai/rag/rag-source');
const {
  ConfigService, TraceService, FileTraceStore, AgentScannerService, SkillScannerService,
  ToolRegistryService, LangGraphOrchestratorService, ExecutorService, ThreadService,
  CheckpointService, FileMemoryStore, GuardrailService, defineAgent,
} = require('../../dist/core-public');

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(15);
  }
  assert.fail('timed out waiting for distributed state');
}

describe('1.0.10 distributed recovery', function () {
  this.timeout(10000);
  let root;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'flico-recovery-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3 }); });

  it('retries MySQL DDL independently and shares concurrent initialization', async () => {
    const calls = { main: 0, archive: 0 };
    const db = () => ({
      where() { return this; }, orderBy() { return this; }, select: async () => [],
    });
    db.transaction = async () => {};
    db.raw = async sql => {
      const key = sql.includes('jobs_archive') ? 'archive' : 'main';
      if (++calls[key] === 1) throw new Error(key + ' offline');
    };
    const store = new MysqlJobStore(db);
    await assert.rejects(store.list(), /main offline/);
    await Promise.all([store.list(), store.list(), store.list()]);
    await assert.rejects(store.archiveTerminalJobs(), /archive offline/);
    await Promise.all([store.archiveTerminalJobs(), store.archiveTerminalJobs()]);
    assert.deepEqual(calls, { main: 2, archive: 2 });
  });

  it('streams remote steps while the shared job is running, respects cursor and sends done once', async () => {
    const cfg = new ConfigService({ agentConfig: { threadEnabled: false },
      ai: { runtime: { remoteSubscribePollMs: 20 } } });
    const agents = new AgentScannerService(cfg);
    agents.agents.set('worker', defineAgent({ name: 'worker', prompt: 'demo', skills: [], tools: [] }));
    const skills = new SkillScannerService(cfg);
    const tools = new ToolRegistryService(cfg);
    const jobs = new FileJobStore(join(root, 'jobs.json'));
    jobs.claimNext = async () => ({ claimed: null, deadLettered: [] });
    const trace = () => new TraceService(new FileTraceStore(join(root, 'trace')));
    const orch = new LangGraphOrchestratorService(agents, skills, tools, {}, new ExecutorService(skills, tools),
      trace(), new ThreadService(cfg), new CheckpointService(new FileMemoryStore(join(root, 'memory'))),
      new GuardrailService(cfg), cfg, ...Array(9).fill(undefined), jobs);
    const access = { scope: 'tenant' };
    try {
      const { runId } = await orch.submit('worker', 'demo', undefined, access);
      const events = [];
      const stop = await orch.subscribe(runId, 0, access, e => events.push(e));
      await assert.rejects(orch.subscribe(runId, 0, { scope: 'other' }, () => {}));
      const remote = new FileJobStore(join(root, 'jobs.json'));
      const { claimed } = await remote.claimNext('remote', 30000);
      assert.equal(claimed.runId, runId);
      const writer = trace();
      await writer.updateRun(runId, { status: 'running', workerId: 'remote' });
      await writer.addStep(runId, { type: 'plan', output: 'one' });
      await until(() => events.some(e => e.event === 'step'));
      assert.equal(events.some(e => e.event === 'done'), false);
      const replay = [];
      const unsubscribe = await orch.subscribe(runId, 1, access, e => replay.push(e));
      await writer.addStep(runId, { type: 'final', output: 'two' });
      await writer.updateRun(runId, { status: 'succeeded' });
      await until(() => replay.some(e => e.event === 'done') && events.some(e => e.event === 'done'));
      await delay(50);
      assert.deepEqual(events.filter(e => e.event === 'step').map(e => e.id), ['1', '2']);
      assert.deepEqual(replay.filter(e => e.event === 'step').map(e => e.id), ['2']);
      assert.equal(events.filter(e => e.event === 'done').length, 1);
      stop();
      unsubscribe();
    } finally { orch.onModuleDestroy(); }
  });

  it('renews the transferred budget across a blocked thread turn without reserving twice', async () => {
    const { InMemoryQuotaStore } = require('../../dist/nest-public');
    const { QuotaService } = require('../../dist/core-public');
    const cfg = new ConfigService({ agentConfig: { threadEnabled: true }, ai: {
      runtime: { jobs: { pollIntervalMs: 10 } },
      quota: { enabled: true, budgetMode: 'hard', reservationTtlMs: 300,
        reserveTokensPerCall: 256, default: { dailyTokens: 256 } },
    } });
    const store = new InMemoryQuotaStore();
    const agents = new AgentScannerService(cfg);
    agents.agents.set('worker', defineAgent({ name: 'worker', prompt: 'test', skills: [], tools: [] }));
    const skills = new SkillScannerService(cfg);
    const tools = new ToolRegistryService(cfg);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const trace = new TraceService(new FileTraceStore(join(root, 'trace')));
    const planner = { async plan() {
      return { planner: 'langchain', finalAnswer: 'ok', usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 } };
    } };
    const create = () => {
      const jobs = new FileJobStore(join(root, 'jobs.json'));
      const quota = new QuotaService(cfg, store);
      const checkpoint = new CheckpointService(new FileMemoryStore(join(root, 'memory')));
      checkpoint.runTurn = async (_key, task) => { await gate; return task(); };
      const orch = new LangGraphOrchestratorService(agents, skills, tools, planner,
        new ExecutorService(skills, tools), trace, new ThreadService(cfg), checkpoint,
        new GuardrailService(cfg), cfg, quota, ...Array(8).fill(undefined), jobs);
      return { jobs, quota, orch };
    };
    const a = create();
    const b = create();
    try {
      a.jobs.claimNext = async () => ({ claimed: null, deadLettered: [] });
      const access = { scope: 'demo' };
      const { runId } = await a.orch.submit('worker', 'test', 'thread', access);
      const reservationId = (await trace.load(runId)).admissionReservation.id;
      b.orch.schedulerService.startPolling();
      await until(async () => (await trace.load(runId)).status === 'running');
      await delay(450);
      assert.equal((await trace.load(runId)).admissionReservation.id, reservationId);
      assert.equal((await a.quota.getQuotaStatus(access)).reserved.tokens, 256);
      release();
      await until(async () => (await trace.load(runId)).status === 'succeeded');
      const result = await trace.load(runId);
      assert.deepEqual(Object.keys(result.quotaSettlements), [reservationId]);
      const status = await b.quota.getQuotaStatus(access);
      assert.equal(status.used.tokens, 10);
      assert.equal(status.reserved, undefined);
    } finally {
      release();
      a.orch.onModuleDestroy();
      b.orch.onModuleDestroy();
    }
  });

  it('reports failed when all documents fail embedding and keeps per-document errors', async () => {
    const dir = join(root, 'docs');
    await mkdir(dir);
    await writeFile(join(dir, 'demo.md'), 'hello');
    const cfg = new ConfigService({ ai: { embedding: { use: {
      async embed() { throw new Error('offline'); },
    } } } });
    const service = new RetrieverService(new FileVectorStore(join(root, 'vectors.json')), cfg, directoryRagSource(dir));
    try {
      const { jobId } = service.startRebuildJob();
      await until(() => service.scheduled.size === 0);
      const job = service.getRebuildJob(jobId);
      assert.equal(job.status, 'failed');
      assert.deepEqual(job.result.failed, [{ docId: 'demo.md', stage: 'embed' }]);
    } finally { service.onModuleDestroy(); }
  });

  it('keeps 21 active jobs visible to another instance, prunes only completed jobs and recovers interrupted work', async () => {
    const dir = join(root, 'docs');
    await mkdir(dir);
    await writeFile(join(dir, 'demo.md'), 'hello');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let calls = 0;
    const cfg = new ConfigService({ ai: { embedding: { use: { async embed(texts) {
      calls++;
      await gate;
      return texts.map(() => [1, 0]);
    } } } } });
    const create = () => new RetrieverService(new FileVectorStore(join(root, 'vector.json')), cfg, directoryRagSource(dir));
    const a = create();
    const b = create();
    const owner = { scope: 'a' };
    try {
      const jobs = Array.from({ length: 21 }, () => a.startRebuildJob(undefined, owner));
      await until(() => calls === 1);
      assert.equal(b.listRebuildJobs(owner).length, 21);
      assert.equal(b.getRebuildJob(jobs[0].jobId, owner).status, 'running');
      assert.equal(b.getRebuildJob(jobs[0].jobId, { scope: 'b' }), null);
      assert.equal(b.getRebuildJob('../secret', owner), null);
      a.onModuleDestroy();
      release();
      await until(() => a.scheduled.size === 0);
      for (const entry of b.rebuildJobs.list()) {
        entry.job.updatedAt = new Date(0).toISOString();
        b.rebuildJobs.save(entry);
      }
      b.onModuleInit();
      await until(() => b.scheduled.size === 0);
      const finished = create().listRebuildJobs(owner);
      assert.equal(finished.length, 20);
      assert.ok(finished.every(job => job.status === 'succeeded'));
      assert.equal(calls, 22);
    } finally {
      release();
      a.onModuleDestroy();
      b.onModuleDestroy();
    }
  });
});

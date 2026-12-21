const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { WorkflowService } = require('../../dist/ai/workflow/workflow.service');
const { WorkflowCapabilities } = require('../../dist/ai/workflow/capabilities.service');
const { validateDefinition, resolveInput } = require('../../dist/ai/workflow/definition');
const { ToolRegistryService } = require('../../dist/ai/tool/tool-registry.service');
const { AgentScannerService } = require('../../dist/ai/agent/agent-scanner.service');
const { RetrieverService } = require('../../dist/ai/rag/retriever.service');
const { LangGraphOrchestratorService } = require('../../dist/ai/runtime/langgraph/langgraph-orchestrator.service');

const node = (id, type, settings) => ({ id, type, position: { x: 0, y: 0 }, ...settings });
const edge = (source, target, port) => ({ source, target, ...(port ? { port } : {}) });
const start = node('start', 'start');
const end = input => node('end', 'end', { input });
const chain = (...nodes) => ({
  name: 'test', nodes,
  edges: nodes.slice(1).map((n, i) => edge(nodes[i].id, n.id)),
});
const access = { scope: 'tenant/a', userId: 'owner', admin: true, approve: true };
const status = code => err => err.getStatus() === code;

describe('Visual Agent workflows', function () {
  this.timeout(15000);
  let app, dir, service, ui, tools;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'flico-visual-'));
    ui = await import('../../app/pages/ai-studio/utils/workflow.js');
    app = await NestFactory.create(AppModule.register({
      ai: {
        workflows: { path: join(dir, 'workflows') },
        store: {
          trace: join(dir, 'trace'), memory: join(dir, 'memory'), vector: { path: join(dir, 'vector.json') },
          toolLedger: { driver: 'memory' },
        },
        llm: { default: 'mock', models: { mock: { use: {
          async chat(messages) {
            return { output: 'model:' + messages[0].content, usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } };
          },
        } } } },
      },
    }), { logger: false, rawBody: true, abortOnError: false });
    await app.init();
    service = app.get(WorkflowService);
    tools = app.get(ToolRegistryService);
  });

  after(async () => {
    if (app) await app.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('round-trips Vue Flow data and runs both sample branches via the registered calculator', async () => {
    const g = ui.example();
    const imported = ui.definitionOf(g.name, g.nodes.map(ui.toNode), g.edges.map(ui.toEdge));
    assert.deepEqual(imported, g);
    assert.deepEqual(ui.initialWorkflowInput({ ...imported, name: '审批副本' }), { price: 128, qty: 3 });
    assert.deepEqual(ui.initialWorkflowInput({ ...ui.example(true), name: g.name }), {});
    const run = await service.start('order', true, { definition: imported, input: { price: 12, qty: 2 } }, access);
    assert.deepEqual(run.output, { status: '已通过', amount: 24, manual: false });
    const waiting = await service.start('order', true, { definition: imported, input: { price: 250, qty: 2 } }, access);
    assert.equal(waiting.pause.kind, 'approval');
    assert.equal(waiting.pause.input, 500);
    const rejected = await service.resume(waiting.id, { pauseId: waiting.pause.id, approved: false }, access);
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.steps.length, 3);
    assert.equal((await service.getRun(waiting.id, access)).status, 'rejected');
  });

  it('rejects invalid structure, unsafe templates and unregistered resources before execution', async () => {
    const g = chain(start, node('step', 'map'), end('{{vars.step}}'));
    const invalid = [
      { ...g, nodes: [start, start] },
      { ...g, edges: [edge('start', 'missing')] },
      { ...g, edges: [...g.edges, edge('end', 'step')] },
      { ...g, edges: [edge('start', 'step'), edge('step', 'step')] },
      chain(start, node('bad', 'script'), end(1)),
      chain(start, node('bad', 'map', { code: 'bad' }), end(1)),
      chain(start, node('bad', 'map', { output: 'start' }), end(1)),
      chain(start, node('bad', 'loop', { iterations: 999 }), end(1)),
      chain(start, node('bad', 'condition', { operator: 'truthy' }), end(1)),
      chain(start, end('{{vars.unknown}}')),
      chain(start, end('{{input.__proto__.value}}')),
      chain(start, end('{{process.env}}')),
    ];
    for (const bad of invalid) assert.throws(() => validateDefinition(bad), status(400));
    for (const type of ['agent', 'model', 'tool']) {
      assert.throws(() => service.validate(chain(start, node('bad', type, { resource: 'no-such-resource' }), end(1)), access), status(400));
    }
    assert.throws(() => service.validate(chain(start, node('kb', 'knowledge'), end(1)), access), status(403));
    assert.throws(() => resolveInput('{{input.toString}}', { input: {}, vars: {} }), status(400));
    await assert.rejects(service.start('../x', true, { definition: g }, access), status(400));
    const missing = await service.start('fail', true, { definition: chain(start, end('{{input.none}}')) }, access);
    assert.equal(missing.status, 'failed');
    assert.match(missing.error, /input.none/);
  });

  it('filters the workflow list by name, ID and publication state, clamping stale page numbers', () => {
    const rows = [
      { id: 'wf-a', name: '订单审批', published: 2, hasChanges: true },
      { id: 'wf-b', name: '订单汇总', published: 1 },
      { id: 'wf-c', name: 'Order', published: undefined },
    ];
    const list = (query, status = 'all', page = 1) => ui.workflowList(rows, { query, status, page }, 2);
    assert.deepEqual(list('订单').counts, { all: 2, draft: 0, published: 2, changed: 1 });
    assert.deepEqual(list('  WF-A ').rows, [rows[0]]);
    assert.deepEqual(list('order', 'draft').rows, [rows[2]]);
    assert.deepEqual(list('', 'changed').rows, [rows[0]]);
    assert.deepEqual(list('', 'published', 2).rows, rows.slice(0, 2));
    assert.deepEqual(list('', 'all', 2).rows, [rows[2]]);
    assert.equal(list('missing').total, 0);
    assert.deepEqual(ui.workflowEditor('wf-a', { mode: 'run' }), {
      name: 'ai-studio-workflow-editor', params: { id: 'wf-a' }, query: { mode: 'run' },
    });
  });

  it('saves incomplete drafts, applies revision CAS, isolates tenants and switches immutable published snapshots', async () => {
    const one = chain(start, end(1));
    const two = chain(start, end(2));
    const save = (definition, revision) => service.update('demo', 'save', { definition, revision }, access);
    const publish = revision => service.update('demo', 'publish', { revision }, access);
    await save({ ...one, edges: [] }, 0);
    const summary = async () => (await service.list(access)).find(item => item.id === 'demo');
    const draft = await summary();
    assert.equal(draft.nodeCount, 2);
    assert.equal(draft.published, undefined);
    assert.equal(draft.hasChanges, false);
    assert.ok(Number.isFinite(Date.parse(draft.updatedAt)));
    await assert.rejects(publish(1), status(400));
    await assert.rejects(service.start('demo', false, {}, access), status(400));
    const results = await Promise.allSettled([save(one, 1), save(one, 1)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.find(r => r.status === 'rejected').reason.getStatus(), 409);
    await publish(2);
    assert.equal((await summary()).hasChanges, false);
    await save(two, 3);
    assert.equal((await summary()).hasChanges, true);
    assert.equal((await service.start('demo', false, { definition: two, single: 'start' }, access)).output, 1);
    await publish(4);
    assert.equal((await summary()).hasChanges, false);
    assert.equal((await service.start('demo', false, {}, access)).output, 2);
    await service.update('demo', 'rollback', { revision: 5, version: 1 }, access);
    const run = await service.start('demo', false, {}, access);
    assert.equal(run.output, 1);
    assert.equal(run.version, 1);
    assert.deepEqual((await service.get('demo', access)).draft, two);
    assert.deepEqual(await service.list({ ...access, scope: 'tenant/b' }), []);
    await assert.rejects(service.getRun(run.id, { ...access, userId: 'other' }), status(404));
  });

  it('persists breakpoints, consumes one pause token once and never repeats the prior tool', async () => {
    let count = 0;
    tools.register({ name: 'count', inputSchema: {}, execute: async () => ++count });
    const definition = chain(start, node('count', 'tool', { resource: 'count' }),
      node('wait', 'map', { input: '{{vars.count}}', breakpoint: true }), end('{{vars.wait}}'));
    const run = await service.start('bp', true, { definition }, access);
    assert.equal(run.pause.kind, 'breakpoint');
    assert.equal(run.pause.input, 1);
    const other = new WorkflowService({ get: () => join(dir, 'workflows') }, app.get(WorkflowCapabilities));
    assert.equal((await other.pending(access))[0].id, run.id);
    const body = { pauseId: run.pause.id };
    await assert.rejects(other.resume(run.id, body, { ...access, userId: 'other' }), status(403));
    const attempts = await Promise.allSettled([service.resume(run.id, body, access), other.resume(run.id, body, access)]);
    assert.equal(attempts.find(r => r.status === 'fulfilled').value.output, 1);
    assert.equal(attempts.find(r => r.status === 'rejected').reason.getStatus(), 409);
    assert.equal(count, 1);
    assert.deepEqual(await other.pending(access), []);
  });

  it('keeps approval on single-node runs, supports distinct reviewers and resumes only under the initiator', async () => {
    let calls = 0;
    tools.register({
      name: 'sensitive', approval: 'required', inputSchema: {}, async execute(input, ctx) {
        calls++;
        assert.equal(ctx.userId, 'owner');
        return input;
      },
    });
    const definition = chain(node('send', 'tool', { resource: 'sensitive', input: '{{vars.mock}}' }));
    const actor = { ...access, approve: false };
    const reviewer = { scope: actor.scope, userId: 'reviewer', approve: true };
    const run = await service.start('only', true, { definition, single: 'send', vars: { mock: { x: 1 } } }, actor);
    assert.equal(run.steps.length, 0);
    assert.equal(calls, 0);
    const body = { pauseId: run.pause.id, approved: true };
    await assert.rejects(service.resume(run.id, body, actor), status(403));
    assert.equal((await service.pending(reviewer))[0].mine, false);
    await service.resume(run.id, body, reviewer);
    assert.equal(calls, 0);
    const approved = await service.getRun(run.id, actor);
    assert.equal(approved.pause.kind, 'approved');
    const completed = await service.resume(run.id, { pauseId: approved.pause.id }, actor);
    assert.equal(completed.decisions[0].by, 'reviewer');
    assert.deepEqual(completed.output, { x: 1 });
    assert.equal(calls, 1);
  });

  it('runs bounded cycles with typed variables and stops before the next iteration at a breakpoint', async () => {
    const definition = {
      name: 'loop',
      nodes: [start, node('loop', 'loop', { iterations: 3 }), node('body', 'map', { input: '第{{vars.loop}}轮', breakpoint: true }), end('{{vars.body}}')],
      edges: [edge('start', 'loop'), edge('loop', 'body', 'body'), edge('body', 'loop'), edge('loop', 'end', 'done')],
    };
    let run = await service.start('cycle', true, { definition }, access);
    for (let n = 1; n <= 3; n++) {
      assert.equal(run.pause.input, '第' + n + '轮');
      run = await service.resume(run.id, { pauseId: run.pause.id }, access);
    }
    assert.equal(run.output, '第3轮');
    assert.equal(run.steps.length, 9);
  });

  it('fans out concurrently, waits for unequal branches and executes the join once', async () => {
    let active = 0, peak = 0;
    tools.register({ name: 'parallelTest', inputSchema: {}, async execute(input) {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 50));
      active--;
      return input;
    } });
    const branch = id => node(id, 'tool', { resource: 'parallelTest', input: id });
    const definition = {
      name: 'parallel',
      nodes: [start, node('split', 'parallel', { join: 'end' }), branch('a'), branch('b'),
        node('extra', 'map', { input: '{{vars.b}}!' }), end(['{{vars.a}}', '{{vars.extra}}'])],
      edges: [edge('start', 'split'), edge('split', 'a'), edge('split', 'b'), edge('a', 'end'), edge('b', 'extra'), edge('extra', 'end')],
    };
    const run = await service.start('concurrent', true, { definition }, access);
    assert.equal(peak, 2);
    assert.deepEqual(run.output, ['a', 'b!']);
    assert.equal(run.steps.filter(s => s.nodeId === 'end').length, 1);
    definition.nodes[1].join = 'extra';
    assert.throws(() => validateDefinition(definition), status(400));
  });

  it('executes a real LangGraph Agent with the configured mock provider and retains its trace ID', async () => {
    const agents = app.get(AgentScannerService);
    const get = agents.get;
    agents.get = name => name === 'demoAgent' ? { name, tools: [], skills: [], prompt: 'answer' } : undefined;
    try {
      const definition = chain(start, node('writer', 'agent', { resource: 'demoAgent' }), end('{{vars.writer}}'));
      const run = await service.start('agentDemo', true, { definition, input: 'hello' }, access);
      assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
      assert.match(run.output, /^model:/);
      const child = await app.get(LangGraphOrchestratorService).find(run.steps[1].childRunId, access);
      assert.equal(child.output, run.output);
      assert.equal(child.scope, access.scope);
    } finally {
      agents.get = get;
    }
  });

  it('forwards RAG ACL, invokes the configured model and resumes an existing Agent child after its approval', async () => {
    const allowed = { ...access, ragRead: true, ragFilter: { department: 'docs' }, agents: ['writer'] };
    const definition = chain(start, node('kb', 'knowledge', { topK: 3 }),
      node('model', 'model', { resource: 'mock', input: 'hits={{vars.kb.hits}}' }),
      node('agent', 'agent', { resource: 'writer', input: '{{vars.model}}' }), end('{{vars.agent.answer}}'));
    const agents = app.get(AgentScannerService);
    agents.get = name => name === 'writer' ? { name, tools: [], skills: [] } : undefined;
    assert.throws(() => service.validate(definition, { ...allowed, agents: [] }), status(403));
    app.get(RetrieverService).preview = async (_, text, topK, options) => {
      assert.deepEqual([text, topK, options], ['q', 3, { scope: allowed.scope, filter: allowed.ragFilter }]);
      return { hits: [] };
    };
    let calls = 0;
    const runtime = app.get(LangGraphOrchestratorService);
    runtime.run = async (name, input, _emit, _thread, context) => {
      assert.deepEqual([name, input, context.userId], ['writer', 'model:hits=[]', 'owner']);
      calls++;
      return { runId: 'child', status: 'waiting_approval' };
    };
    runtime.find = async id => ({ runId: id, status: 'succeeded', structuredOutput: { answer: 'ok' } });
    const paused = await service.start('writer', true, { definition, input: 'q' }, allowed);
    assert.equal(paused.pause?.childRunId, 'child', JSON.stringify(paused.steps));
    const result = await service.resume(paused.id, { pauseId: paused.pause.id }, allowed);
    assert.equal(result.output, 'ok');
    assert.equal(calls, 1);
  });
});

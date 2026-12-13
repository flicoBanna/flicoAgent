const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '../..');

function importStudioModule(relPath) {
  return import(pathToFileURL(path.join(ROOT, relPath)).href);
}

describe('AI Studio frontend console (E10)', () => {
  it('运行列表与详情使用 approval.id，防止重复提交并提示缺失 ID', async () => {
    const view = fs.readFileSync(path.join(ROOT, 'app/pages/ai-studio/views/runs-view.vue'), 'utf8');
    const handler = view.slice(view.indexOf('async function handleApproval('), view.indexOf('function prevPage('));
    const calls = [];
    const errors = [];
    const handle = require('node:vm').runInNewContext(handler + '\nhandleApproval', {
      decidingRunId: { value: '' },
      aiApi: { decideApproval: async (...args) => calls.push(args) },
      studioStore: { auth: 'session' },
      ElMessage: { success() {}, error: message => errors.push(message) },
      loadRuns: async () => {},
      selectRun: async () => {},
    });
    const run = { runId: 'run', approval: { id: 'approval' } };
    await Promise.all([handle(run, true), handle(run, true)]);
    await handle(run, false);
    await handle({ runId: 'run', approval: {} }, true);
    assert.deepEqual(calls, [['run', 'approval', true, 'session'], ['run', 'approval', false, 'session']]);
    assert.equal(errors.length, 1);
  });

  describe('SSE stream parser', () => {
    it('parses chunked frames, CRLF, heartbeats, multiline data, and non-JSON payloads', async () => {
      const { createSseParser } = await importStudioModule('app/pages/ai-studio/api/sse-parser.js');
      const events = [];
      const parser = createSseParser(evt => events.push(evt));

      parser.feed(': heartbeat\r\n\r\n');
      parser.feed('event: start\r\ndata: {"runId":"r-1"}\r\n\r\n');
      parser.feed('event: delta\ndata: {"content":"hel');
      parser.feed('lo"}\n\n');
      parser.feed('event: note\ndata: line1\ndata: line2\n\n');
      parser.feed('event: done\ndata: {"success":true,"data":{"output":"hello"}}');
      parser.flush();

      assert.equal(events.length, 4);
      assert.deepEqual(events[0], { event: 'start', data: { runId: 'r-1' }, raw: '{"runId":"r-1"}' });
      assert.deepEqual(events[1], { event: 'delta', data: { content: 'hello' }, raw: '{"content":"hello"}' });
      assert.deepEqual(events[2], { event: 'note', data: 'line1\nline2', raw: 'line1\nline2' });
      assert.deepEqual(events[3], {
        event: 'done',
        data: { success: true, data: { output: 'hello' } },
        raw: '{"success":true,"data":{"output":"hello"}}',
      });
    });
  });

  describe('XSS-safe Markdown & citation renderer', () => {
    it('escapes raw HTML, blocks javascript: links, and converts [cite:...] pills outside code spans', async () => {
      const { renderMarkdownWithCitations, renderSafeWikiMarkdown } = await importStudioModule(
        'app/pages/ai-studio/utils/markdown.js',
      );
      const citeRef = '[cite:abcdef0123456789abcdef01]';
      const md = [
        '安全文本 <script>alert(1)</script> [xss](javascript:alert(1))',
        `参考出处 ${citeRef} 与代码内 \`${citeRef}\``,
      ].join('\n\n');

      const html = renderMarkdownWithCitations(md, [
        { ref: citeRef, docId: 'docs/policy.md', chunkId: 'c1', score: 0.923 },
      ]);

      assert.equal(html.includes('<script>'), false);
      assert.equal(html.includes('&lt;script&gt;'), true);
      assert.equal(html.includes('href="javascript:'), false);
      assert.equal(html.includes('class="studio-cite-pill"'), true);
      assert.equal(html.includes(`data-cite-ref="${citeRef}"`), true);
      assert.equal(html.includes(`<code>${citeRef}</code>`), true);

      const wikiHtml = renderSafeWikiMarkdown('# 标题\n\n<img src=x onerror=alert(1)>');
      assert.equal(wikiHtml.includes('<img'), false);
      assert.equal(wikiHtml.includes('&lt;img'), true);
    });
  });

  describe('Auth headers (Session MD5 & WebCrypto HMAC-SHA256)', () => {
    it('builds valid Session MD5 and ApiSignGuard-compatible HMAC-SHA256 headers', async () => {
      const { buildAuthHeaders } = await importStudioModule('app/pages/ai-studio/api/ai-client.js');

      const sessionHeaders = await buildAuthHeaders('GET', '/api/ai/agent/config', '', {
        mode: 'session',
        keyId: '',
        secret: '',
      });
      assert.ok(sessionHeaders.s_t);
      assert.match(sessionHeaders.s_sign, /^[a-f0-9]{32}$/);
      assert.equal(sessionHeaders['x-agent-key-id'], undefined);

      const body = JSON.stringify({ agent: 'demo', input: 'hi' });
      const hmacHeaders = await buildAuthHeaders('POST', '/api/ai/agent/run?foo=1', body, {
        mode: 'hmac',
        keyId: 'studio-key',
        secret: 'top-secret-123',
      });
      assert.equal(hmacHeaders['x-agent-key-id'], 'studio-key');
      assert.ok(hmacHeaders['x-agent-nonce']);
      assert.ok(hmacHeaders.s_t);

      const bodyHash = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
      const canonical = `studio-key\nPOST\n/api/ai/agent/run?foo=1\n${hmacHeaders.s_t}\n${hmacHeaders['x-agent-nonce']}\n${bodyHash}`;
      const expected = crypto.createHmac('sha256', 'top-secret-123').update(canonical).digest('hex');
      assert.equal(hmacHeaders.s_sign, expected);
    });
  });

  describe('Graph, Delegation Tree & Analytics metrics helpers', () => {
    it('builds highlighted graph options, delegation tree, and aggregated ECharts series', async () => {
      const {
        aggregateRunMetrics,
        buildDelegationTree,
        buildGraphChartOption,
        buildLatencyChartOption,
        buildStatusPieChartOption,
        buildTokenTrendChartOption,
        extractVisitedGraphNodes,
      } = await importStudioModule('app/pages/ai-studio/utils/studio-metrics.js');

      const visited = extractVisitedGraphNodes([
        { type: 'plan', iteration: 1 },
        { type: 'tool', iteration: 1, name: 'retrieve' },
        { type: 'final', iteration: 2 },
      ]);
      assert.ok(visited.includes('__start__'));
      assert.ok(visited.includes('plan'));
      assert.ok(visited.includes('execute'));
      assert.ok(visited.includes('__end__'));

      const graphOption = buildGraphChartOption({
        nodes: [
          { id: '__start__', name: '__start__' },
          { id: 'plan', name: 'plan' },
          { id: 'execute', name: 'execute' },
          { id: '__end__', name: '__end__' },
        ],
        edges: [
          { source: '__start__', target: 'plan' },
          { source: 'plan', target: 'execute', conditional: true },
        ],
      }, visited);
      const planNode = graphOption.series[0].data.find(n => n.id === 'plan');
      assert.equal(planNode.itemStyle.color, '#409EFF');
      assert.equal(graphOption.series[0].links[1].lineStyle.type, 'dashed');

      const tree = buildDelegationTree(
        [
          { runId: 'root-1', agent: 'coordinator', status: 'succeeded' },
          { runId: 'child-1', agent: 'worker-a', status: 'succeeded', parentRunId: 'root-1', rootRunId: 'root-1' },
        ],
        {
          runId: 'root-1',
          agent: 'coordinator',
          status: 'succeeded',
          steps: [{ type: 'tool', childRunId: 'child-2', input: { agent: 'worker-b' } }],
        },
      );
      assert.equal(tree.length, 1);
      assert.equal(tree[0].runId, 'root-1');
      assert.equal(tree[0].children.length, 2);

      const metrics = aggregateRunMetrics([
        {
          runId: 'r2',
          agent: 'a',
          status: 'waiting_approval',
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          cost: { totalCost: 0.002, currency: 'USD' },
          modelDurationMs: 420,
          createdAt: '2026-01-01T10:02:00.000Z',
        },
        {
          runId: 'r1',
          agent: 'a',
          status: 'succeeded',
          usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
          cost: { totalCost: 0.004, currency: 'USD' },
          modelDurationMs: 180,
          createdAt: '2026-01-01T10:01:00.000Z',
        },
      ]);
      assert.equal(metrics.summary.totalRuns, 2);
      assert.equal(metrics.summary.succeeded, 1);
      assert.equal(metrics.summary.waitingApproval, 1);
      assert.equal(metrics.summary.successRate, 50);
      assert.equal(metrics.summary.totalTokens, 450);
      assert.equal(metrics.summary.totalCost, 0.006);
      assert.equal(metrics.summary.avgDurationMs, 300);

      assert.equal(buildTokenTrendChartOption(metrics).series.length, 2);
      assert.equal(buildLatencyChartOption(metrics).series[0].data.length, 2);
      assert.equal(buildStatusPieChartOption(metrics).series[0].data.length, 2);
    });
  });

  describe('Vite auto-discovery & ViewController rendering', () => {
    it('auto-discovers entry.ai-studio in vite.base.js without touching dashboard entries', () => {
      const { allEntries } = require('../../app/vite/config/vite.base.js');
      assert.ok(allEntries['entry.ai-studio'], 'entry.ai-studio should be discovered by vite.base.js');
      assert.ok(
        allEntries['entry.ai-studio'].endsWith(path.join('app', 'pages', 'ai-studio', 'entry.ai-studio.js')),
      );
    });

    it('renders /view/ai-studio template via ViewController', () => {
      const { ViewController } = require('../../dist/modules/view/view.controller');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-studio-view-'));
      const origCwd = process.cwd();
      try {
        const distDir = path.join(tmpDir, 'app', 'public', 'dist');
        fs.mkdirSync(distDir, { recursive: true });
        fs.writeFileSync(
          path.join(distDir, 'entry.ai-studio.tpl'),
          '<!doctype html><html><head><title>{{ name }}</title></head><body data-env="{{ env }}"><div id="root"></div></body></html>',
          'utf8',
        );
        process.chdir(tmpDir);
        const controller = new ViewController(
          {
            get: key => (key === 'name' ? 'AI Studio Test' : undefined),
            getBootstrapOptions: () => ({ name: 'AI Studio Test' }),
          },
          { logger: { info: () => undefined } },
        );
        const html = controller.renderPage('ai-studio', undefined);
        assert.ok(html.includes('<title>AI Studio Test</title>'));
        assert.ok(html.includes('<div id="root"></div>'));
      } finally {
        process.chdir(origCwd);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('exposes E13/E14/E15 client methods and registers /view/ai-studio/triggers route', async () => {
      const { aiApi } = await importStudioModule('app/pages/ai-studio/api/ai-client.js');
      for (const method of [
        'getObservabilityMetrics',
        'getObservabilityPrometheus',
        'listObservabilitySpans',
        'flushObservability',
        'listTriggers',
        'saveCronTrigger',
        'deleteCronTrigger',
        'fireCronTrigger',
        'saveWebhookTrigger',
        'deleteWebhookTrigger',
        'listTriggerExecutions',
        'getMemoryProfile',
        'upsertMemoryFact',
        'deleteMemoryFact',
        'clearMemoryProfile',
        'listMemoryProfiles',
      ]) {
        assert.equal(typeof aiApi[method], 'function', `aiApi.${method} should be a function`);
      }

      const entrySource = fs.readFileSync(
        path.join(ROOT, 'app/pages/ai-studio/entry.ai-studio.js'),
        'utf8',
      );
      assert.ok(entrySource.includes('/view/ai-studio/triggers'));
      assert.ok(entrySource.includes('./views/triggers-view.vue'));

      // H03：Studio 停止生成按钮同时中止前端流并调用 cancelRun 终止服务端任务
      const playgroundSource = fs.readFileSync(
        path.join(ROOT, 'app/pages/ai-studio/views/playground-view.vue'),
        'utf8',
      );
      assert.ok(playgroundSource.includes('activeRunId'), 'playground-view.vue should track activeRunId');
      assert.ok(playgroundSource.includes('aiApi.cancelRun('), 'abortStream should invoke aiApi.cancelRun');
    });
  });
});

const assert = require('node:assert/strict');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const { IncomingMessage, ServerResponse } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Duplex } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { AgentScannerService } = require('../../dist/ai/agent/agent-scanner.service');
const { SkillScannerService } = require('../../dist/ai/skill/skill-scanner.service');
const { ToolRegistryService } = require('../../dist/ai/tool/tool-registry.service');
const { LangGraphOrchestratorService } = require('../../dist/ai/runtime/langgraph/langgraph-orchestrator.service');
const { McpLoader } = require('../../dist/ai/mcp/mcp.loader');
const { McpClient } = require('../../dist/ai/mcp/mcp.client');
const { bootstrap, resolveListenPort } = require('../../dist/main');
const {
  InMemoryNonceStore,
  MysqlNonceStore,
  RedisNonceStore,
  MysqlTraceStore,
  MysqlMemoryStore,
  RedisTraceStore,
  RedisMemoryStore,
} = require('../../dist/nest-public');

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
    const timeout = setTimeout(() => reject(new Error('No response for ' + method + ' ' + url)), 3000);
    res.assignSocket(socket);
    res.useChunkedEncodingByDefault = false;
    res.on('error', reject);
    res.on('finish', () => {
      clearTimeout(timeout);
      resolve({ status: res.statusCode, body: raw.slice(raw.indexOf('\r\n\r\n') + 4) });
    });
    app.getHttpAdapter().getInstance()(req, res);
    req.push(body || null);
    if (body) req.push(null);
  });
}

function createFakeRedis() {
  const kv = new Map();
  const zsets = new Map();
  const isExpired = entry => entry && entry.expiresAt !== undefined && Date.now() > entry.expiresAt;
  const getEntry = key => {
    const entry = kv.get(key);
    if (!entry) return null;
    if (isExpired(entry)) {
      kv.delete(key);
      return null;
    }
    return entry;
  };
  return {
    async get(key) {
      return getEntry(key)?.value ?? null;
    },
    async set(key, value, ...args) {
      let ttlMs;
      let nx = false;
      let xx = false;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === 'PX') ttlMs = Number(args[++i]);
        if (args[i] === 'NX') nx = true;
        if (args[i] === 'XX') xx = true;
      }
      const existing = getEntry(key);
      if (nx && existing) return null;
      if (xx && !existing) return null;
      kv.set(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : undefined });
      return 'OK';
    },
    async del(...keys) {
      let removed = 0;
      for (const k of keys) if (kv.delete(k)) removed++;
      return removed;
    },
    async pexpire(key, ms) {
      const entry = getEntry(key);
      if (!entry) return 0;
      entry.expiresAt = Date.now() + Number(ms);
      return 1;
    },
    async eval(script, _numKeys, key, token, ttlArg) {
      const entry = getEntry(key);
      if (!entry || entry.value !== token) {
        return 0;
      }
      if (String(script).includes('pexpire')) {
        entry.expiresAt = Date.now() + Number(ttlArg);
        return 1;
      }
      kv.delete(key);
      return 1;
    },
    async zadd(key, score, member) {
      const set = zsets.get(key) ?? new Map();
      set.set(member, score);
      zsets.set(key, set);
      return 1;
    },
    async zrevrange(key, start, stop) {
      const set = zsets.get(key);
      if (!set) return [];
      const sorted = [...set.entries()]
        .sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))
        .map(([member]) => member);
      return sorted.slice(start, stop + 1);
    },
    async expire() { return 1; },
  };
}

function createFakeMysqlKnex() {
  const traces = new Map();
  const memories = new Map();
  const nonces = new Map();
  const locks = new Set();

  const makeBuilder = (table) => {
    const filters = [];
    let whereInFilter = null;
    let orderBys = [];
    let offsetVal = 0;
    let limitVal = Infinity;

    const matchRows = () => {
      const source = table === 'flico_ai_traces'
        ? [...traces.values()]
        : table === 'flico_ai_memory'
          ? [...memories.values()]
          : [...nonces.values()];
      return source.filter(row => {
        for (const [col, op, val] of filters) {
          if (op === '=' && row[col] !== val) return false;
          if (op === '<' && !(row[col] < val)) return false;
        }
        if (whereInFilter && !whereInFilter.values.includes(row[whereInFilter.col])) return false;
        return true;
      });
    };

    const builder = {
      where(col, opOrVal, maybeVal) {
        if (maybeVal === undefined) filters.push([col, '=', opOrVal]);
        else filters.push([col, opOrVal, maybeVal]);
        return builder;
      },
      whereIn(col, values) {
        whereInFilter = { col, values };
        return builder;
      },
      orderBy(col, dir = 'asc') {
        orderBys.push({ col, dir: dir.toLowerCase() });
        return builder;
      },
      offset(n) { offsetVal = n; return builder; },
      limit(n) { limitVal = n; return builder; },
      async first() {
        return matchRows()[0];
      },
      async select() {
        const rows = matchRows();
        if (orderBys.length) {
          rows.sort((a, b) => {
            for (const { col, dir } of orderBys) {
              const cmp = String(a[col]).localeCompare(String(b[col]));
              if (cmp !== 0) return dir === 'desc' ? -cmp : cmp;
            }
            return 0;
          });
        }
        return rows.slice(offsetVal, offsetVal + limitVal);
      },
      async insert(row) {
        if (table === 'flico_ai_nonces') {
          const pk = `${row.namespace_key}:${row.nonce_key}`;
          if (nonces.has(pk)) {
            const err = new Error('Duplicate entry');
            err.code = 'ER_DUP_ENTRY';
            err.errno = 1062;
            throw err;
          }
          nonces.set(pk, { ...row });
        }
        return [1];
      },
      async del() {
        const target = table === 'flico_ai_traces' ? traces : table === 'flico_ai_memory' ? memories : nonces;
        let removed = 0;
        for (const [pk, row] of [...target.entries()]) {
          let ok = true;
          for (const [col, op, val] of filters) {
            if (op === '=' && row[col] !== val) ok = false;
            if (op === '<' && !(row[col] < val)) ok = false;
          }
          if (ok) {
            target.delete(pk);
            removed++;
          }
        }
        return removed;
      },
    };
    return builder;
  };

  const knexFn = table => makeBuilder(table);
  knexFn.client = { dialect: 'mysql' };
  knexFn.raw = async (sql, bindings = []) => {
    if (sql.includes('INSERT INTO ??') && bindings[0] === 'flico_ai_traces') {
      const [, namespace_key, run_id, scope_key, agent, status, created_at, updated_at, payload] = bindings;
      traces.set(`${namespace_key}:${run_id}`, {
        namespace_key, run_id, scope_key, agent, status, created_at, updated_at, payload,
      });
      return [[]];
    }
    if (sql.includes('INSERT INTO ??') && bindings[0] === 'flico_ai_memory') {
      const [, namespace_key, thread_key, thread_id, updated_at, payload] = bindings;
      memories.set(`${namespace_key}:${thread_key}`, {
        namespace_key, thread_key, thread_id, updated_at, payload,
      });
      return [[]];
    }
    if (sql.startsWith('SELECT GET_LOCK')) {
      const lockName = bindings[0];
      while (locks.has(lockName)) await delay(5);
      locks.add(lockName);
      return [[{ acquired: 1 }]];
    }
    if (sql.startsWith('SELECT RELEASE_LOCK')) {
      locks.delete(bindings[0]);
      return [[{ released: 1 }]];
    }
    return [[]];
  };
  knexFn.transaction = async fn => fn(knexFn);
  return knexFn;
}

describe('P0 生产底座加固（E01–E03）', () => {
  it('E01: HTTP 异步运行、分页隔离、审批、直调 Skill、Chat 与 service-invoke 端到端闭环', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'p0-e01-'));
    const redis = createFakeRedis();
    const executedSkills = [];
    const app = await NestFactory.create(AppModule.register({
      ai: {
        access: {
          nonceStore: { driver: 'redis', namespace: 'p0-e01', client: redis },
          keys: {
            approver: { secret: 'secret-approver', scope: 's1', approve: true, skills: ['safe-skill', 'danger-skill'] },
            viewer: { secret: 'secret-viewer', scope: 's1', skills: ['safe-skill'] },
            other: { secret: 'secret-other', scope: 's2', approve: true },
          },
        },
        store: {
          trace: { driver: 'redis', namespace: 'p0-e01', client: redis },
          memory: { driver: 'redis', namespace: 'p0-e01', client: redis },
          vector: { path: join(fixture, 'vector.json') },
        },
        tools: {
          serviceInvoke: { ProjectService: ['getProjectList'] },
          serviceInvokeApproval: true,
        },
        llm: {
          default: 'mock',
          models: {
            mock: {
              use: {
                async chat(messages) {
                  const last = messages.at(-1);
                  if (last.role === 'tool') {
                    return { output: 'approved-done', usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } };
                  }
                  if (last.content === 'run-approval') {
                    return {
                      output: '',
                      usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
                      message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'danger-skill', arguments: '{"op":"delete"}' } }],
                      },
                    };
                  }
                  return { output: 'chat-ok:' + last.content, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
                },
              },
            },
          },
        },
      },
    }), { logger: false, rawBody: true });

    const sign = (method, url, keyId, body = '') => {
      const time = String(Date.now());
      const nonce = randomUUID();
      const digest = createHash('sha256').update(body).digest('hex');
      const sig = createHmac('sha256', 'secret-' + keyId)
        .update([keyId, method.toUpperCase(), url, time, nonce, digest].join('\n'))
        .digest('hex');
      return dispatch(app, method.toUpperCase(), url, {
        'x-agent-key-id': keyId, 'x-agent-nonce': nonce, s_t: time, s_sign: sig,
        ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
      }, body);
    };

    try {
      await app.init();
      const skills = app.get(SkillScannerService);
      const safeSkill = {
        name: 'safe-skill',
        description: 'safe',
        inputSchema: { type: 'object', required: ['msg'], properties: { msg: { type: 'string' } } },
        execute: async input => ({ echoed: input.msg }),
      };
      const dangerSkill = {
        name: 'danger-skill',
        approval: 'required',
        description: 'danger',
        inputSchema: { type: 'object', required: ['op'], properties: { op: { type: 'string' } } },
        execute: async input => { executedSkills.push(input.op); return { done: input.op }; },
      };
      skills.get = name => (name === 'safe-skill' ? safeSkill : name === 'danger-skill' ? dangerSkill : undefined);
      app.get(AgentScannerService).get = name => name === 'ops'
        ? { name: 'ops', skills: ['safe-skill', 'danger-skill'], tools: ['service-invoke'] }
        : undefined;

      // 1. 内置 service-invoke 带审批标记
      const serviceInvoke = app.get(ToolRegistryService).get('service-invoke');
      assert.equal(serviceInvoke.approval, 'required');

      // 2. Chat 同步与流式
      const chatRes = await sign('POST', '/api/ai/chat', 'viewer', JSON.stringify({ message: 'hi' }));
      assert.equal(chatRes.status, 201);
      assert.equal(JSON.parse(chatRes.body).output, 'chat-ok:hi');
      const chatStreamRes = await sign('POST', '/api/ai/chat/stream', 'viewer', JSON.stringify({ message: 'hi' }));
      assert.equal(chatStreamRes.status, 201);
      assert.match(chatStreamRes.body, /event: delta/);
      assert.match(chatStreamRes.body, /event: done/);

      // 3. 直调 Skill：正常、Schema 校验 400、白名单 403、审批能力 403 不可绕过
      const okInvoke = await sign('POST', '/api/ai/skill/safe-skill/invoke', 'viewer', JSON.stringify({ msg: 'ok' }));
      assert.equal(okInvoke.status, 201);
      assert.deepEqual(JSON.parse(okInvoke.body).data, { echoed: 'ok' });
      assert.equal((await sign('POST', '/api/ai/skill/safe-skill/invoke', 'viewer', JSON.stringify({ msg: 123 }))).status, 400);
      assert.equal((await sign('POST', '/api/ai/skill/danger-skill/invoke', 'viewer', JSON.stringify({ op: 'x' }))).status, 403);
      assert.equal((await sign('POST', '/api/ai/skill/danger-skill/invoke', 'approver', JSON.stringify({ op: 'x' }))).status, 403);
      assert.deepEqual(executedSkills, []);

      // 4. 异步提交 -> 等待审批 -> 权限/跨 scope 校验 -> 批准 -> 成功 -> SSE 重放
      const submitted = await sign('POST', '/api/ai/agent/runs', 'approver', JSON.stringify({ agent: 'ops', input: 'run-approval' }));
      assert.equal(submitted.status, 202);
      const { runId } = JSON.parse(submitted.body).data;

      let detail;
      for (let i = 0; i < 60; i++) {
        const res = await sign('GET', `/api/ai/agent/runs/${runId}`, 'approver');
        detail = JSON.parse(res.body).data;
        if (detail.status === 'waiting_approval') break;
        await delay(10);
      }
      assert.equal(detail.status, 'waiting_approval');
      assert.equal(detail.approval.name, 'danger-skill');
      assert.deepEqual(executedSkills, []);

      // 跨 scope 不可见、无 approve 权限返回 403
      assert.equal((await sign('GET', `/api/ai/agent/runs/${runId}`, 'other')).status, 404);
      const noApprove = await sign('POST', `/api/ai/agent/runs/${runId}/approval`, 'viewer', JSON.stringify({
        approvalId: detail.approval.id, approved: true,
      }));
      assert.equal(noApprove.status, 403);

      // 批准并等待成功
      const approved = await sign('POST', `/api/ai/agent/runs/${runId}/approval`, 'approver', JSON.stringify({
        approvalId: detail.approval.id, approved: true,
      }));
      assert.equal(approved.status, 202);

      for (let i = 0; i < 60; i++) {
        const res = await sign('GET', `/api/ai/agent/runs/${runId}`, 'approver');
        detail = JSON.parse(res.body).data;
        if (detail.status === 'succeeded') break;
        await delay(10);
      }
      assert.equal(detail.status, 'succeeded');
      assert.equal(detail.output, 'approved-done');
      assert.deepEqual(executedSkills, ['delete']);

      // 已终态重放 SSE（after 过滤）与列表隔离
      const replay = await sign('GET', `/api/ai/agent/runs/${runId}/events?after=1`, 'approver');
      assert.equal(replay.status, 200);
      assert.match(replay.body, /event: start/);
      assert.match(replay.body, /event: done/);

      const listS1 = JSON.parse((await sign('GET', '/api/ai/agent/runs?limit=10&offset=0', 'approver')).body).data;
      const listS2 = JSON.parse((await sign('GET', '/api/ai/agent/runs?limit=10&offset=0', 'other')).body).data;
      assert.equal(listS1.items.length, 1);
      assert.equal(listS2.items.length, 0);
    } finally {
      await app.close();
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('E02: 端口解析遵循 options > config > env > 8080 且拒绝非法端口', () => {
    assert.equal(resolveListenPort(9000, 7000, '6000'), 9000);
    assert.equal(resolveListenPort(undefined, 7000, '6000'), 7000);
    assert.equal(resolveListenPort(undefined, undefined, '6000'), 6000);
    assert.equal(resolveListenPort(undefined, undefined, undefined), 8080);
    assert.throws(() => resolveListenPort(undefined, 'not-a-port', undefined), /Invalid server port/);
    assert.throws(() => resolveListenPort(70000, undefined, undefined), /Invalid server port/);
  });

  it('E01 修复回归：docs/openapi.json 全量覆盖所有 AI Controller 路由且对齐 Skill 直调 404/408 响应', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { PATH_METADATA, METHOD_METADATA } = require('@nestjs/common/constants');
    const { RequestMethod } = require('@nestjs/common');
    const methodNames = Object.fromEntries(Object.entries(RequestMethod).map(([k, v]) => [v, k.toLowerCase()]));
    const controllers = [
      require('../../dist/ai/ai.controller').AiController,
      require('../../dist/ai/eval/run-review.controller').RunReviewController,
      require('../../dist/ai/rag/rag.controller').RagController,
      require('../../dist/ai/access/access.controller').AccessController,
      require('../../dist/ai/mcp/mcp.controller').McpController,
      require('../../dist/ai/observability/observability.controller').ObservabilityController,
      require('../../dist/ai/trigger/trigger.controller').TriggerController,
      require('../../dist/ai/workflow/workflow.controller').WorkflowController,
      require('../../dist/ai/memory/long-term-memory.controller').LongTermMemoryController,
    ];
    const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '../../docs/openapi.json'), 'utf8'));
    const missing = [];
    for (const ctrl of controllers) {
      const prefix = Reflect.getMetadata(PATH_METADATA, ctrl) || '';
      for (const prop of Object.getOwnPropertyNames(ctrl.prototype)) {
        if (prop === 'constructor') continue;
        const fn = ctrl.prototype[prop];
        const route = Reflect.getMetadata(PATH_METADATA, fn);
        const methodCode = Reflect.getMetadata(METHOD_METADATA, fn);
        if (route === undefined || methodCode === undefined) continue;
        const raw = ('/' + prefix + '/' + route).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
        const oaPath = raw.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
        const verb = methodNames[methodCode];
        if (!spec.paths[oaPath] || !spec.paths[oaPath][verb]) {
          missing.push(`${verb.toUpperCase()} ${oaPath}`);
        }
      }
    }
    assert.deepEqual(missing, [], `OpenAPI missing routes: ${missing.join(', ')}`);

    const skillResponses = spec.paths['/api/ai/skill/{name}/invoke'].post.responses;
    assert.ok(skillResponses['404'], 'Skill invoke OpenAPI must document 404');
    assert.ok(skillResponses['408'], 'Skill invoke OpenAPI must document 408');
    assert.ok(spec.paths['/api/ai/agent/runs'].post.responses['400']);
    assert.ok(spec.paths['/api/ai/agent/runs/{runId}/approval'].post.responses['400']);
  });

  it('E03: MySQL 与 Redis Trace/Memory/Nonce 存储支持命名空间隔离、跨实例锁与防重放', async () => {
    // 1. InMemoryNonceStore
    const memNonce = new InMemoryNonceStore();
    assert.equal(memNonce.consume('k1', 1000), true);
    assert.equal(memNonce.consume('k1', 1000), false);

    // 2. RedisTraceStore / RedisMemoryStore / RedisNonceStore
    const redis = createFakeRedis();
    const rTraceA = new RedisTraceStore(redis, { namespace: 'ns-a' });
    const rTraceB = new RedisTraceStore(redis, { namespace: 'ns-b' });
    await rTraceA.save({
      runId: 'r1', agent: 'support', input: 'q', output: 'a', steps: [], threadId: 't1',
      scope: 'tenant-1', status: 'succeeded', createdAt: '2026-01-01T00:00:01.000Z', updatedAt: '2026-01-01T00:00:01.000Z',
    });
    await rTraceA.save({
      runId: 'r2', agent: 'admin', input: 'q', output: 'a', steps: [], threadId: 't1',
      scope: 'tenant-1', status: 'succeeded', createdAt: '2026-01-01T00:00:02.000Z', updatedAt: '2026-01-01T00:00:02.000Z',
    });
    assert.equal(await rTraceB.load('r1'), null);
    assert.deepEqual(
      (await rTraceA.list({ scope: 'tenant-1', agents: ['support'], offset: 0, limit: 10 })).map(r => r.runId),
      ['r1'],
    );

    const rMem = new RedisMemoryStore(redis, { namespace: 'ns-a' });
    const order = [];
    await Promise.all([
      rMem.runTurn('shared-thread', async () => {
        order.push('start-1');
        await delay(25);
        order.push('end-1');
      }),
      rMem.runTurn('shared-thread', async () => {
        order.push('start-2');
        order.push('end-2');
      }),
    ]);
    assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);

    // 长轮次超租期自动续租：lockTtlMs = 80ms，任务持续 220ms，同线程并发不重叠
    const rMemShortLease = new RedisMemoryStore(redis, {
      namespace: 'ns-renew',
      lockTtlMs: 80,
      lockRenewIntervalMs: 25,
      lockTimeoutMs: 2000,
    });
    const longOrder = [];
    await Promise.all([
      rMemShortLease.runTurn('long-thread', async () => {
        longOrder.push('long-start-1');
        await delay(220);
        longOrder.push('long-end-1');
      }),
      (async () => {
        await delay(100); // 超过初始 80ms TTL，若无续租此处会提前抢锁导致重叠
        await rMemShortLease.runTurn('long-thread', async () => {
          longOrder.push('long-start-2');
          longOrder.push('long-end-2');
        });
      })(),
    ]);
    assert.deepEqual(longOrder, ['long-start-1', 'long-end-1', 'long-start-2', 'long-end-2']);

    const rNonce = new RedisNonceStore(redis, { namespace: 'ns-a' });
    assert.equal(await rNonce.consume('n1', 5000), true);
    assert.equal(await rNonce.consume('n1', 5000), false);

    // 3. MysqlTraceStore / MysqlMemoryStore / MysqlNonceStore
    const fakeMysql = createFakeMysqlKnex();
    const mTrace = new MysqlTraceStore(fakeMysql, 'prod');
    await mTrace.save({
      runId: 'm1', agent: 'support', input: 'q', output: 'a', steps: [], threadId: 't1',
      scope: 'tenant-1', status: 'succeeded', createdAt: '2026-01-01T00:00:01.000Z', updatedAt: '2026-01-01T00:00:01.000Z',
    });
    assert.equal((await mTrace.load('m1')).output, 'a');
    assert.equal((await mTrace.list({ scope: 'tenant-1', agents: ['support'], offset: 0, limit: 5 })).length, 1);

    const mMem = new MysqlMemoryStore(fakeMysql, 'prod');
    const mysqlOrder = [];
    await Promise.all([
      mMem.runTurn('thread-x', async () => {
        mysqlOrder.push('a1');
        await delay(20);
        mysqlOrder.push('a2');
      }),
      mMem.runTurn('thread-x', async () => {
        mysqlOrder.push('b1');
        mysqlOrder.push('b2');
      }),
    ]);
    assert.deepEqual(mysqlOrder, ['a1', 'a2', 'b1', 'b2']);
    await mMem.save({ threadId: 'thread-x', messages: [{ role: 'user', content: 'hi' }], updatedAt: 1 });
    assert.equal((await mMem.load('thread-x')).messages[0].content, 'hi');
    await mMem.delete('thread-x');
    assert.equal(await mMem.load('thread-x'), null);

    const mNonce = new MysqlNonceStore(fakeMysql, 'prod');
    assert.equal(await mNonce.consume('mn-1', 5000), true);
    assert.equal(await mNonce.consume('mn-1', 5000), false);
  });

  it('E01+E03 真实多实例场景: Pod A/B 共享存储实现跨实例防重放、审批恢复与并发线程串行', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'p0-multi-pod-'));
    const sharedRedis = createFakeRedis();
    const seenHistories = [];
    const executed = [];

    const createPod = async (podName) => {
      const app = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: true },
        ai: {
          access: {
            nonceStore: { driver: 'redis', namespace: 'cluster-1', client: sharedRedis },
            keys: {
              ops: { secret: 'cluster-secret', scope: 'team-x', approve: true },
            },
          },
          store: {
            trace: { driver: 'redis', namespace: 'cluster-1', client: sharedRedis },
            memory: { driver: 'redis', namespace: 'cluster-1', client: sharedRedis },
            vector: { path: join(fixture, `${podName}-vector.json`) },
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat(messages) {
                    const last = messages.at(-1);
                    if (last.role === 'tool') {
                      return { output: `resumed-on-${podName}` };
                    }
                    if (last.content === 'need-approval') {
                      return {
                        output: '',
                        message: {
                          role: 'assistant',
                          content: null,
                          tool_calls: [{ id: 'tc-pod', type: 'function', function: { name: 'deploy', arguments: '{"env":"prod"}' } }],
                        },
                      };
                    }
                    if (last.content === 'turn-1') {
                      seenHistories.push({ pod: podName, contents: messages.map(m => m.content) });
                      await delay(30);
                      return { output: 'ack-1' };
                    }
                    seenHistories.push({ pod: podName, contents: messages.map(m => m.content) });
                    return { output: 'ack-2' };
                  },
                },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });
      await app.init();
      const deploySkill = {
        name: 'deploy',
        approval: 'required',
        description: 'deploy',
        inputSchema: { type: 'object', required: ['env'], properties: { env: { type: 'string' } } },
        execute: async input => { executed.push(`${podName}:${input.env}`); return { ok: true }; },
      };
      app.get(SkillScannerService).get = name => (name === 'deploy' ? deploySkill : undefined);
      app.get(AgentScannerService).get = name => (name === 'deployer' ? { name: 'deployer', skills: ['deploy'], tools: [] } : undefined);
      return app;
    };

    const makeSignedHeaders = (method, url, body, nonce = randomUUID()) => {
      const time = String(Date.now());
      const digest = createHash('sha256').update(body).digest('hex');
      const sig = createHmac('sha256', 'cluster-secret')
        .update(['ops', method.toUpperCase(), url, time, nonce, digest].join('\n'))
        .digest('hex');
      return {
        'x-agent-key-id': 'ops',
        'x-agent-nonce': nonce,
        s_t: time,
        s_sign: sig,
        ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
      };
    };

    const podA = await createPod('podA');
    const podB = await createPod('podB');
    try {
      // 1. 跨实例 Nonce 防重放：Pod A 消费后发往 Pod B 必须 401
      const sharedNonce = randomUUID();
      const listUrl = '/api/ai/agent/runs?limit=5&offset=0';
      const headers = makeSignedHeaders('GET', listUrl, '', sharedNonce);
      assert.equal((await dispatch(podA, 'GET', listUrl, headers, '')).status, 200);
      assert.equal((await dispatch(podB, 'GET', listUrl, headers, '')).status, 401);

      // 2. 跨实例审批恢复：Pod A 提交并挂起，Pod B 查询、批准并恢复完成
      const submitBody = JSON.stringify({ agent: 'deployer', input: 'need-approval' });
      const submitted = await dispatch(podA, 'POST', '/api/ai/agent/runs', makeSignedHeaders('POST', '/api/ai/agent/runs', submitBody), submitBody);
      assert.equal(submitted.status, 202);
      const { runId } = JSON.parse(submitted.body).data;

      let pausedOnB;
      for (let i = 0; i < 60; i++) {
        const url = `/api/ai/agent/runs/${runId}`;
        const res = await dispatch(podB, 'GET', url, makeSignedHeaders('GET', url, ''), '');
        pausedOnB = JSON.parse(res.body).data;
        if (pausedOnB.status === 'waiting_approval') break;
        await delay(10);
      }
      assert.equal(pausedOnB.status, 'waiting_approval');
      assert.equal(pausedOnB.approval.name, 'deploy');

      const approveUrl = `/api/ai/agent/runs/${runId}/approval`;
      const approveBody = JSON.stringify({ approvalId: pausedOnB.approval.id, approved: true });
      const approvedRes = await dispatch(podB, 'POST', approveUrl, makeSignedHeaders('POST', approveUrl, approveBody), approveBody);
      assert.equal(approvedRes.status, 202);

      let doneOnA;
      for (let i = 0; i < 60; i++) {
        const url = `/api/ai/agent/runs/${runId}`;
        const res = await dispatch(podA, 'GET', url, makeSignedHeaders('GET', url, ''), '');
        doneOnA = JSON.parse(res.body).data;
        if (doneOnA.status === 'succeeded') break;
        await delay(10);
      }
      assert.equal(doneOnA.status, 'succeeded');
      assert.equal(doneOnA.output, 'resumed-on-podB');
      assert.deepEqual(executed, ['podB:prod']);

      // 3. 跨实例同线程并发串行：Pod A 与 Pod B 同时请求同一 threadId，不丢失上下文
      const t1Body = JSON.stringify({ agent: 'deployer', input: 'turn-1', threadId: 'cluster-thread' });
      const t2Body = JSON.stringify({ agent: 'deployer', input: 'turn-2', threadId: 'cluster-thread' });
      const p1 = dispatch(podA, 'POST', '/api/ai/agent/run', makeSignedHeaders('POST', '/api/ai/agent/run', t1Body), t1Body);
      await delay(5);
      const p2 = dispatch(podB, 'POST', '/api/ai/agent/run', makeSignedHeaders('POST', '/api/ai/agent/run', t2Body), t2Body);
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 201);
      assert.equal(r2.status, 201);
      assert.deepEqual(seenHistories[0].contents, ['turn-1']);
      assert.deepEqual(seenHistories[1].contents, ['turn-1', 'ack-1', 'turn-2']);
    } finally {
      await podA.close();
      await podB.close();
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('E01+E03 跨副本活跃运行不误判孤儿、支持异机取消与异机 SSE 订阅，宕机租期过期才判 interrupted', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'p0-multi-pod-lease-'));
    const sharedRedis = createFakeRedis();
    const abortedOnPodA = [];

    const createPod = async (podName) => {
      const app = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: false },
        ai: {
          runtime: {
            runLeaseTtlMs: 300,
            remoteSubscribePollMs: 30,
          },
          access: {
            nonceStore: { driver: 'redis', namespace: 'cluster-lease', client: sharedRedis },
            keys: { ops: { secret: 'lease-secret', scope: 'team-y', approve: true } },
          },
          store: {
            trace: { driver: 'redis', namespace: 'cluster-lease', client: sharedRedis },
            memory: { driver: 'redis', namespace: 'cluster-lease', client: sharedRedis },
            vector: { path: join(fixture, `${podName}-vector.json`) },
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat(messages, options) {
                    const last = messages.at(-1);
                    if (last.content === 'slow-ok') {
                      await delay(260);
                      return { output: `slow-done-${podName}` };
                    }
                    if (last.content === 'slow-cancel') {
                      try {
                        await delay(2000, undefined, { signal: options?.signal });
                        return { output: 'should-not-finish' };
                      } catch (err) {
                        abortedOnPodA.push(podName);
                        throw err;
                      }
                    }
                    return { output: 'fast' };
                  },
                },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });
      await app.init();
      app.get(AgentScannerService).get = name => (name === 'worker' ? { name: 'worker', skills: [], tools: [] } : undefined);
      return app;
    };

    const podA = await createPod('podA');
    const podB = await createPod('podB');
    try {
      const orchA = podA.get(LangGraphOrchestratorService);
      const orchB = podB.get(LangGraphOrchestratorService);
      const access = { scope: 'team-y' };

      // 1. Pod A 执行耗时任务期间，Pod B 多次查询和 SSE 订阅都不会误杀为 interrupted，且能收到完成事件
      const submitted = await orchA.submit('worker', 'slow-ok', undefined, access);
      const remoteEvents = [];
      const donePromise = new Promise((resolve) => {
        void orchB.subscribe(submitted.runId, 0, access, (evt) => {
          remoteEvents.push(evt.event);
          if (evt.event === 'done') resolve(evt.data);
        });
      });

      await delay(60);
      const midViewOnB = await orchB.find(submitted.runId, access);
      assert.ok(midViewOnB.status === 'queued' || midViewOnB.status === 'running',
        `Expected active status on Pod B, got ${midViewOnB.status}`);
      assert.equal(midViewOnB.leaseExpiresAt !== undefined || midViewOnB.status === 'running', true);

      const donePayload = await donePromise;
      assert.equal(donePayload.data.status, 'succeeded');
      assert.equal(donePayload.data.output, 'slow-done-podA');
      assert.equal(donePayload.data.leaseExpiresAt, undefined);
      assert.ok(remoteEvents.includes('start') && remoteEvents.includes('done'));

      // 2. Pod B 取消 Pod A 正在执行的任务，Pod A 收到协作取消并中止，且状态稳定保持 cancelled
      const cancellable = await orchA.submit('worker', 'slow-cancel', undefined, access);
      await delay(50);
      const cancelledSummary = await orchB.cancel(cancellable.runId, access);
      assert.equal(cancelledSummary.status, 'cancelled');
      for (let i = 0; i < 40 && abortedOnPodA.length === 0; i++) {
        await delay(25);
      }
      assert.deepEqual(abortedOnPodA, ['podA']);
      const finalCancelled = await orchA.find(cancellable.runId, access);
      assert.equal(finalCancelled.status, 'cancelled');

      // 3. 模拟远端副本已宕机且租约过期 -> Pod B 正确判定为 interrupted
      const traceA = orchA.trace;
      const crashed = await traceA.createRun('worker', 'dead', 't-dead', { scope: 'team-y' }, {
        status: 'running',
        workerId: 'dead-worker',
        leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
      });
      const reconciled = await orchB.find(crashed.runId, access);
      assert.equal(reconciled.status, 'interrupted');
      assert.equal(reconciled.failure.code, 'RUN_INTERRUPTED');
    } finally {
      await podA.close();
      await podB.close();
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('E01 边界场景: 连续审批 SSE 推送、终态 409、队列 429、service-invoke 容器调用与 MCP approvalTools', async function () {
    this.timeout(10000);
    const fixture = await mkdtemp(join(tmpdir(), 'p0-edge-'));
    const app = await NestFactory.create(AppModule.register({
      ai: {
        store: {
          trace: join(fixture, 'trace'),
          memory: { path: join(fixture, 'memory') },
          vector: { path: join(fixture, 'vector.json') },
        },
        tools: {
          serviceInvoke: { ProjectService: ['getList'] },
        },
        llm: {
          default: 'mock',
          models: {
            mock: {
              use: {
                async chat(messages, options) {
                  const last = messages.at(-1);
                  if (last.role === 'tool') return { output: 'all-checked' };
                  if (last.content === 'two-approvals') {
                    return {
                      output: '',
                      message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [
                          { id: 'c1', type: 'function', function: { name: 'step-a', arguments: '{}' } },
                          { id: 'c2', type: 'function', function: { name: 'step-b', arguments: '{}' } },
                        ],
                      },
                    };
                  }
                  await delay(5_000, undefined, { signal: options?.signal });
                  return { output: 'slow' };
                },
              },
            },
          },
        },
      },
    }), { logger: false });

    try {
      await app.init();
      const mkApprovalSkill = name => ({
        name, approval: 'required', description: name, inputSchema: { type: 'object' },
        execute: async () => ({ ok: name }),
      });
      app.get(SkillScannerService).get = name => (name === 'step-a' || name === 'step-b' ? mkApprovalSkill(name) : undefined);
      app.get(AgentScannerService).get = name => (name === 'multi' ? { name: 'multi', skills: ['step-a', 'step-b'], tools: [] } : undefined);

      // 1. 连续两次审批时的实时 SSE 通知 + 终态取消 409
      const orchestrator = app.get(LangGraphOrchestratorService);
      const summary = await orchestrator.submit('multi', 'two-approvals', undefined, { scope: 's1' });
      const events = [];
      const unsubscribe = await orchestrator.subscribe(summary.runId, 0, { scope: 's1' }, evt => events.push(evt));

      const waitStatus = async (status, minApprovalCount = 0) => {
        for (let i = 0; i < 80; i++) {
          const run = await orchestrator.find(summary.runId, { scope: 's1' });
          const approvals = run.steps.filter(s => s.type === 'approval').length;
          if (run.status === status && approvals >= minApprovalCount) return run;
          await delay(10);
        }
        assert.fail(`Timeout waiting for ${status}`);
      };

      const firstWait = await waitStatus('waiting_approval', 0);
      await orchestrator.decide(summary.runId, firstWait.approval.id, true, { scope: 's1', approve: true });
      const secondWait = await waitStatus('waiting_approval', 1);
      assert.equal(secondWait.approval.name, 'step-b');
      await orchestrator.decide(summary.runId, secondWait.approval.id, false, { scope: 's1', approve: true });
      const finished = await waitStatus('succeeded', 2);
      unsubscribe();
      assert.equal(finished.output, 'all-checked');
      assert.ok(events.filter(e => e.event === 'status' && e.data.status === 'waiting_approval').length >= 2);
      assert.ok(events.some(e => e.event === 'done'));
      await assert.rejects(orchestrator.cancel(summary.runId, { scope: 's1' }), { status: 409 });

      // 2. service-invoke 真实按类名调用 Nest 容器中的 ProjectService.getList，并拦截未白名单方法
      const serviceInvoke = app.get(ToolRegistryService).get('service-invoke');
      const list = await serviceInvoke.execute({ service: 'ProjectService', method: 'getList', args: [{}] });
      assert.ok(Array.isArray(list));
      await assert.rejects(
        serviceInvoke.execute({ service: 'ProjectService', method: 'get', args: ['x'] }),
        /not allowed/,
      );

      // 3. MCP approvalTools 适配审批标记
      const origConnect = McpClient.prototype.connect;
      const origList = McpClient.prototype.listTools;
      const origClose = McpClient.prototype.close;
      McpClient.prototype.connect = async () => undefined;
      McpClient.prototype.listTools = async () => [
        { name: 'read_item', description: 'read', inputSchema: {} },
        { name: 'drop_table', description: 'drop', inputSchema: {} },
      ];
      McpClient.prototype.close = async () => undefined;
      try {
        const loader = new McpLoader({
          get: key => key === 'ai.mcp'
            ? { enabled: true, servers: [{ name: 'db', url: 'http://127.0.0.1:9999', approvalTools: ['drop_table'] }] }
            : undefined,
        });
        const tools = await loader.load();
        assert.equal(tools.find(t => t.name === 'read_item').approval, undefined);
        assert.equal(tools.find(t => t.name === 'drop_table').approval, 'required');
        await loader.closeAll();
      } finally {
        McpClient.prototype.connect = origConnect;
        McpClient.prototype.listTools = origList;
        McpClient.prototype.close = origClose;
      }

      // 4. 队列容量上限 100 校验（第 101 个提交返回 429）
      const submittedIds = [];
      for (let i = 0; i < 100; i++) {
        const s = await orchestrator.submit('multi', 'slow-' + i, undefined, { scope: 'q' });
        submittedIds.push(s.runId);
      }
      await assert.rejects(
        orchestrator.submit('multi', 'overflow', undefined, { scope: 'q' }),
        { status: 429 },
      );
      for (const id of submittedIds) {
        await orchestrator.cancel(id, { scope: 'q' }).catch(() => undefined);
      }
      await delay(30);
    } finally {
      await app.close();
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('E02 真实启动契约: bootstrap 支持自定义 port/host 与 enableShutdownHooks 优雅停机', async () => {
    const originalCreate = NestFactory.create;
    let shutdownEnabled = false;
    let listenedPort;
    let listenedHost;
    const mockApp = {
      getHttpAdapter: () => ({ getInstance: () => ({ use: () => undefined }) }),
      useGlobalPipes: () => undefined,
      useGlobalInterceptors: () => undefined,
      enableShutdownHooks: () => { shutdownEnabled = true; },
      get: () => ({ get: key => (key === 'port' ? 9091 : key === 'host' ? '127.0.0.1' : undefined) }),
      listen: async (port, host) => { listenedPort = port; listenedHost = host; },
    };
    NestFactory.create = async () => mockApp;
    try {
      await bootstrap({});
      assert.equal(shutdownEnabled, true);
      assert.equal(listenedPort, 9091);
      assert.equal(listenedHost, '127.0.0.1');

      shutdownEnabled = false;
      await bootstrap({ port: 9092, host: '0.0.0.0', shutdownHooks: false });
      assert.equal(shutdownEnabled, false);
      assert.equal(listenedPort, 9092);
      assert.equal(listenedHost, '0.0.0.0');
    } finally {
      NestFactory.create = originalCreate;
    }
  });

  it('回归(P1-1): 两个副本共享 TraceStore（含存储延迟）同时审批同一 approvalId，仅 1 次成功、另 1 次 409 且 Skill 仅执行 1 次', async () => {
    const { TraceService } = require('../../dist/ai/trace/trace.service');
    const { ThreadService } = require('../../dist/ai/memory/thread.service');
    const { CheckpointService } = require('../../dist/ai/memory/checkpoint.service');
    const { ExecutorService } = require('../../dist/ai/tool/executor.service');
    const { FileTraceStore } = require('../../dist/ai/store/reference/file-trace.store');

    const runConcurrentApprovalScenario = async (label, makeStores) => {
      const { storeA, storeB, cleanup } = await makeStores();
      const executed = [];
      try {
        const makeOrchestrator = (store) => {
          const skills = {
            get: name => (name === 'danger-op' ? {
              name: 'danger-op',
              approval: 'required',
              description: 'danger',
              inputSchema: { type: 'object' },
              execute: async () => {
                await delay(15);
                executed.push(Date.now());
                return { ok: true };
              },
            } : undefined),
          };
          const tools = { get: () => undefined };
          const agents = { get: name => (name === 'ops' ? { name: 'ops', skills: ['danger-op'], tools: [] } : undefined) };
          const planner = {
            async plan(messages) {
              if (messages.some(m => m.role === 'tool')) {
                return { planner: 'langchain', finalAnswer: 'approved-once' };
              }
              return {
                planner: 'langchain',
                toolCalls: [{ id: 'tc-race', name: 'danger-op', args: {} }],
              };
            },
          };
          const config = { get: key => (key === 'agentConfig.threadEnabled' ? false : undefined) };
          const trace = new TraceService(store);
          return new LangGraphOrchestratorService(
            agents,
            skills,
            tools,
            planner,
            new ExecutorService(skills, tools, config),
            trace,
            new ThreadService(config),
            new CheckpointService({ async load() { return null; }, async save() {} }),
            { check: () => ({ safe: true }) },
            config,
          );
        };

        const orchA = makeOrchestrator(storeA);
        const orchB = makeOrchestrator(storeB);
        try {
          const paused = await orchA.run('ops', 'go', undefined, undefined, { scope: 'race-scope' });
          assert.equal(paused.status, 'waiting_approval', `${label}: expected waiting_approval`);
          const approvalId = paused.approval.id;

          const [resA, resB] = await Promise.allSettled([
            orchA.decide(paused.runId, approvalId, true, { scope: 'race-scope', approve: true }),
            orchB.decide(paused.runId, approvalId, true, { scope: 'race-scope', approve: true }),
          ]);

          const fulfilled = [resA, resB].filter(r => r.status === 'fulfilled');
          const rejected = [resA, resB].filter(r => r.status === 'rejected');
          assert.equal(fulfilled.length, 1, `${label}: expected exactly 1 approval to succeed`);
          assert.equal(rejected.length, 1, `${label}: expected exactly 1 approval to be rejected`);
          assert.equal(rejected[0].reason.status, 409, `${label}: duplicate approval must return 409`);

          let finalRun;
          for (let i = 0; i < 80; i++) {
            finalRun = await orchA.find(paused.runId, { scope: 'race-scope' });
            if (finalRun?.status === 'succeeded') break;
            await delay(15);
          }
          assert.equal(finalRun.status, 'succeeded', `${label}: run should succeed`);
          assert.equal(finalRun.output, 'approved-once');
          assert.equal(executed.length, 1, `${label}: skill must execute exactly once, got ${executed.length}`);
          assert.equal(finalRun.steps.filter(s => s.type === 'approval').length, 1);
          assert.equal(finalRun.steps.filter(s => s.type === 'skill').length, 1);
        } finally {
          orchA.onModuleDestroy();
          orchB.onModuleDestroy();
        }
      } finally {
        await cleanup?.();
      }
    };

    await Promise.all([
      // 1) 共享自定义延迟 TraceStore（仅实现 load/save）
      runConcurrentApprovalScenario('shared-delayed-memory-store', async () => {
        const records = new Map();
        const sharedStore = {
          async load(id) {
            await delay(15);
            return records.has(id) ? structuredClone(records.get(id)) : null;
          },
          async save(run) {
            await delay(15);
            records.set(run.runId, structuredClone(run));
          },
        };
        return { storeA: sharedStore, storeB: sharedStore };
      }),

      // 2) 两个独立 RedisTraceStore 共享带延迟的 Redis 客户端
      runConcurrentApprovalScenario('redis-trace-store', async () => {
        const rawRedis = createFakeRedis();
        const delayedRedis = {
          ...rawRedis,
          async get(key) { await delay(15); return rawRedis.get(key); },
          async set(key, value, ...args) { await delay(15); return rawRedis.set(key, value, ...args); },
        };
        return {
          storeA: new RedisTraceStore(delayedRedis, { namespace: 'race-redis' }),
          storeB: new RedisTraceStore(delayedRedis, { namespace: 'race-redis' }),
        };
      }),

      // 3) 两个独立 MysqlTraceStore 共享带延迟的 MySQL 连接
      runConcurrentApprovalScenario('mysql-trace-store', async () => {
        const rawMysql = createFakeMysqlKnex();
        const delayedMysql = (table) => {
          const b = rawMysql(table);
          const origFirst = b.first.bind(b);
          b.first = async (...args) => { await delay(15); return origFirst(...args); };
          return b;
        };
        delayedMysql.client = rawMysql.client;
        delayedMysql.raw = async (sql, bindings) => {
          if (String(sql).includes('INSERT INTO')) await delay(15);
          return rawMysql.raw(sql, bindings);
        };
        delayedMysql.transaction = async fn => fn(delayedMysql);
        return {
          storeA: new MysqlTraceStore(delayedMysql, 'race-mysql'),
          storeB: new MysqlTraceStore(delayedMysql, 'race-mysql'),
        };
      }),

      // 4) 两个独立 FileTraceStore 指向同一磁盘目录并带读取/写入延迟
      runConcurrentApprovalScenario('file-trace-store', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'p1-file-race-'));
        class DelayedFileTraceStore extends FileTraceStore {
          async load(id) { await delay(15); return super.load(id); }
          async save(run) { await delay(15); return super.save(run); }
        }
        return {
          storeA: new DelayedFileTraceStore(dir),
          storeB: new DelayedFileTraceStore(dir),
          cleanup: () => rm(dir, { recursive: true, force: true }),
        };
      }),
    ]);
  });

  it('回归(P1-1 MySQL COMMIT 延迟): 真实 Knex mysql2 事务在 COMMIT 延迟 200ms 时必须在提交完成后才 RELEASE_LOCK 且使用 FOR UPDATE，绝不重复领取', async () => {
    const knex = require('knex');
    const committedRows = new Map();
    const advisoryLocks = new Map(); // lockName -> connId
    const sqlTimeline = [];
    let nextConnId = 1;

    const createRealKnexWithMvccMysql = (poolMax = 4) => {
      const db = knex({
        client: 'mysql2',
        connection: { host: '127.0.0.1', user: 'test', database: 'test' },
        pool: { min: 1, max: poolMax },
      });

      db.client.acquireRawConnection = async () => {
        const connId = nextConnId++;
        let inTx = false;
        let txBuffer = null;

        return {
          _connId: connId,
          _fatalError: null,
          removeAllListeners() {},
          end(cb) {
            for (const [name, owner] of [...advisoryLocks.entries()]) {
              if (owner === connId) advisoryLocks.delete(name);
            }
            cb?.(null);
          },
          query(queryOptions, bindings = [], cb) {
            const sql = String(queryOptions.sql || '').trim();
            void (async () => {
              try {
                if (/^BEGIN\b/i.test(sql)) {
                  inTx = true;
                  txBuffer = new Map();
                  sqlTimeline.push({ connId, op: 'BEGIN', sql });
                  cb(null, [], []);
                  return;
                }
                if (/^COMMIT\b/i.test(sql)) {
                  sqlTimeline.push({ connId, op: 'COMMIT_START', sql });
                  // 人为模拟真实 MySQL COMMIT 200ms 延迟：提交完成前其他连接绝对看不到未提交写入
                  await delay(200);
                  if (txBuffer) {
                    for (const [pk, row] of txBuffer.entries()) {
                      committedRows.set(pk, row);
                    }
                  }
                  inTx = false;
                  txBuffer = null;
                  sqlTimeline.push({ connId, op: 'COMMIT_END', sql });
                  cb(null, [], []);
                  return;
                }
                if (/^ROLLBACK\b/i.test(sql)) {
                  inTx = false;
                  txBuffer = null;
                  sqlTimeline.push({ connId, op: 'ROLLBACK', sql });
                  cb(null, [], []);
                  return;
                }
                if (/SELECT GET_LOCK/i.test(sql)) {
                  const lockName = bindings[0];
                  while (advisoryLocks.has(lockName) && advisoryLocks.get(lockName) !== connId) {
                    await delay(5);
                  }
                  advisoryLocks.set(lockName, connId);
                  sqlTimeline.push({ connId, op: 'GET_LOCK', lockName });
                  cb(null, [{ acquired: 1 }], []);
                  return;
                }
                if (/SELECT RELEASE_LOCK/i.test(sql)) {
                  const lockName = bindings[0];
                  const released = advisoryLocks.get(lockName) === connId ? 1 : 0;
                  if (released) advisoryLocks.delete(lockName);
                  sqlTimeline.push({ connId, op: 'RELEASE_LOCK', lockName, released });
                  cb(null, [{ released }], []);
                  return;
                }
                if (/^select\b/i.test(sql) && /flico_ai_traces/i.test(sql)) {
                  const [nsKey, runId] = bindings;
                  const pk = `${nsKey}:${runId}`;
                  const row = (inTx && txBuffer?.has(pk)) ? txBuffer.get(pk) : committedRows.get(pk);
                  sqlTimeline.push({ connId, op: 'SELECT', forUpdate: /\bfor update\b/i.test(sql) });
                  cb(null, row ? [{ payload: row.payload }] : [], []);
                  return;
                }
                if (/^INSERT INTO\b/i.test(sql) && /flico_ai_traces/i.test(sql)) {
                  const [namespace_key, run_id, scope_key, agent, status, created_at, updated_at, payload] = bindings;
                  const pk = `${namespace_key}:${run_id}`;
                  const row = { namespace_key, run_id, scope_key, agent, status, created_at, updated_at, payload };
                  if (inTx && txBuffer) {
                    txBuffer.set(pk, row);
                  } else {
                    committedRows.set(pk, row);
                  }
                  sqlTimeline.push({ connId, op: 'UPSERT', status });
                  cb(null, { affectedRows: 1 }, []);
                  return;
                }
                cb(null, [], []);
              } catch (err) {
                cb(err);
              }
            })();
          },
        };
      };

      return db;
    };

    const dbA = createRealKnexWithMvccMysql(2);
    const dbB = createRealKnexWithMvccMysql(2);
    const dbSinglePool = createRealKnexWithMvccMysql(1);
    try {
      const storeA = new MysqlTraceStore(dbA, 'commit-delay-ns');
      const storeB = new MysqlTraceStore(dbB, 'commit-delay-ns');
      const runId = 'run-commit-race';
      await storeA.save({
        runId,
        agent: 'ops',
        input: 'go',
        output: '',
        steps: [],
        threadId: 't-1',
        status: 'waiting_approval',
        approval: { id: 'appr-1', kind: 'skill', name: 'danger', input: {} },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      sqlTimeline.length = 0;

      const tryClaim = async (store, winnerTag) => {
        try {
          await store.update(runId, (record) => {
            if (record.status !== 'waiting_approval' || record.approval?.id !== 'appr-1') {
              const err = new Error('already claimed');
              err.status = 409;
              throw err;
            }
            record.status = 'queued';
            record.workerId = winnerTag;
            delete record.approval;
          });
          return 'claimed';
        } catch (err) {
          if (err.status === 409) return 'conflict';
          throw err;
        }
      };

      const outcomes = await Promise.all([
        tryClaim(storeA, 'worker-A'),
        tryClaim(storeB, 'worker-B'),
      ]);

      // 关键断言：即使 COMMIT 延迟 200ms，也绝对只能 1 个成功、1 个冲突（绝不出现 ['claimed', 'claimed']）
      assert.deepEqual([...outcomes].sort(), ['claimed', 'conflict']);

      // 校验第一条获胜连接的精确顺序：GET_LOCK -> BEGIN -> SELECT FOR UPDATE -> UPSERT -> COMMIT_START -> COMMIT_END -> RELEASE_LOCK
      const firstGetIdx = sqlTimeline.findIndex(e => e.op === 'GET_LOCK');
      const firstConn = sqlTimeline[firstGetIdx].connId;
      const firstConnEvents = sqlTimeline.filter(e => e.connId === firstConn);
      assert.deepEqual(
        firstConnEvents.map(e => e.op),
        ['GET_LOCK', 'BEGIN', 'SELECT', 'UPSERT', 'COMMIT_START', 'COMMIT_END', 'RELEASE_LOCK'],
      );
      assert.equal(firstConnEvents.find(e => e.op === 'SELECT').forUpdate, true);

      // 第二条连接只能在第一条连接 COMMIT_END 且 RELEASE_LOCK 之后才能获得 GET_LOCK，且报错后 ROLLBACK 先于 RELEASE_LOCK
      const firstCommitEndIdx = sqlTimeline.findIndex(e => e.connId === firstConn && e.op === 'COMMIT_END');
      const firstReleaseIdx = sqlTimeline.findIndex(e => e.connId === firstConn && e.op === 'RELEASE_LOCK');
      const secondGetIdx = sqlTimeline.findIndex(e => e.connId !== firstConn && e.op === 'GET_LOCK');
      assert.ok(firstCommitEndIdx < firstReleaseIdx, 'RELEASE_LOCK 必须在 COMMIT_END 之后');
      assert.ok(firstReleaseIdx < secondGetIdx, '另一副本只能在 RELEASE_LOCK 之后拿到 GET_LOCK');

      const secondConn = sqlTimeline[secondGetIdx].connId;
      const secondConnEvents = sqlTimeline.filter(e => e.connId === secondConn);
      assert.deepEqual(
        secondConnEvents.map(e => e.op),
        ['GET_LOCK', 'BEGIN', 'SELECT', 'ROLLBACK', 'RELEASE_LOCK'],
      );
      assert.equal(advisoryLocks.size, 0, '结束后不应残留任何会话锁');

      // 校验单连接池 (pool.max = 1) 下 update() 复用同一连接不死锁
      const singleStore = new MysqlTraceStore(dbSinglePool, 'commit-delay-ns');
      const updated = await singleStore.update(runId, (rec) => {
        rec.status = 'succeeded';
      });
      assert.equal(updated.status, 'succeeded');
      assert.equal(advisoryLocks.size, 0);
    } finally {
      await dbA.destroy();
      await dbB.destroy();
      await dbSinglePool.destroy();
    }
  });

  it('回归(P1-3): 任务在副本 A 运行时建立 SSE 订阅，暂停审批后由副本 B 恢复或取消，A 的原 SSE 连接均能收到完成事件', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'p1-sse-handoff-'));
    const sharedRedis = createFakeRedis();

    const createPod = async (podName) => {
      const app = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: false },
        ai: {
          runtime: {
            runLeaseTtlMs: 500,
            remoteSubscribePollMs: 25,
          },
          store: {
            trace: { driver: 'redis', namespace: 'sse-handoff', client: sharedRedis },
            memory: { driver: 'redis', namespace: 'sse-handoff', client: sharedRedis },
            vector: { path: join(fixture, `${podName}-vector.json`) },
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat(messages) {
                    const last = messages.at(-1);
                    if (last.role === 'tool') {
                      return { output: `completed-on-${podName}` };
                    }
                    // 留出时间窗口让客户端在运行态（本地活跃）期间完成订阅
                    await delay(60);
                    return {
                      output: '',
                      message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{ id: 'tc-sse', type: 'function', function: { name: 'gate-skill', arguments: '{}' } }],
                      },
                    };
                  },
                },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });
      await app.init();
      const gateSkill = {
        name: 'gate-skill',
        approval: 'required',
        description: 'gate',
        inputSchema: { type: 'object' },
        execute: async () => ({ executedOn: podName }),
      };
      app.get(SkillScannerService).get = name => (name === 'gate-skill' ? gateSkill : undefined);
      app.get(AgentScannerService).get = name => (name === 'gate-agent' ? { name: 'gate-agent', skills: ['gate-skill'], tools: [] } : undefined);
      return app;
    };

    const podA = await createPod('podA');
    const podB = await createPod('podB');
    try {
      const orchA = podA.get(LangGraphOrchestratorService);
      const orchB = podB.get(LangGraphOrchestratorService);
      const access = { scope: 'sse-team', approve: true };

      // 场景 1：A 提交并立即在 A 订阅（本地活跃）-> A 进入 waiting_approval -> B 批准完成 -> A 原连接收到 done
      const submitted = await orchA.submit('gate-agent', 'trigger-approve', undefined, access);
      const events = [];
      let resolveWaiting;
      let resolveDone;
      const waitingPromise = new Promise(resolve => { resolveWaiting = resolve; });
      const donePromise = new Promise(resolve => { resolveDone = resolve; });

      const unsub = await orchA.subscribe(submitted.runId, 0, access, (evt) => {
        events.push(evt);
        if (evt.event === 'status' && evt.data?.status === 'waiting_approval' && evt.data?.approval?.id) {
          resolveWaiting(evt.data.approval.id);
        }
        if (evt.event === 'done') {
          resolveDone(evt.data);
        }
      });

      const approvalId = await waitingPromise;
      await orchB.decide(submitted.runId, approvalId, true, access);

      const donePayload = await Promise.race([
        donePromise,
        delay(3000).then(() => { throw new Error(`SSE on Pod A timed out waiting for done; received: ${events.map(e => e.event).join(',')}`); }),
      ]);
      unsub();

      assert.equal(donePayload.data.status, 'succeeded');
      assert.equal(donePayload.data.output, 'completed-on-podB');
      assert.ok(events.some(e => e.event === 'start'));
      assert.ok(events.some(e => e.event === 'step' && e.data?.step?.type === 'approval'));
      assert.ok(events.some(e => e.event === 'step' && e.data?.step?.type === 'skill'));
      assert.ok(events.some(e => e.event === 'status' && e.data?.status === 'waiting_approval'));
      assert.ok(events.some(e => e.event === 'status' && e.data?.status === 'succeeded'));
      assert.ok(events.some(e => e.event === 'done'));

      // 场景 2：A 提交并在 A 订阅 -> A 暂停审批 -> B 取消 -> A 原连接同样收到 cancelled 和 done
      const sub2 = await orchA.submit('gate-agent', 'trigger-cancel', undefined, access);
      let resolveWait2;
      let resolveDone2;
      const wait2 = new Promise(resolve => { resolveWait2 = resolve; });
      const done2 = new Promise(resolve => { resolveDone2 = resolve; });
      const unsub2 = await orchA.subscribe(sub2.runId, 0, access, (evt) => {
        if (evt.event === 'status' && evt.data?.status === 'waiting_approval') resolveWait2();
        if (evt.event === 'done') resolveDone2(evt.data);
      });
      await wait2;
      await orchB.cancel(sub2.runId, access);
      const cancelledPayload = await Promise.race([
        done2,
        delay(3000).then(() => { throw new Error('SSE on Pod A timed out waiting for cross-replica cancel done'); }),
      ]);
      unsub2();
      assert.equal(cancelledPayload.data.status, 'cancelled');
    } finally {
      await podA.close();
      await podB.close();
      await rm(fixture, { recursive: true, force: true });
    }
  });
});

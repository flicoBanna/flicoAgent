const assert = require('node:assert/strict');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { IncomingMessage, ServerResponse } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Duplex } = require('node:stream');
const { pathToFileURL } = require('node:url');
const { NestFactory } = require('@nestjs/core');

const { AppModule } = require('../../dist/app.module');
const {
  FileAccessPolicyStore,
  InMemoryAccessPolicyStore,
  MysqlAccessPolicyStore,
  RedisAccessPolicyStore,
  decryptSecret,
  encryptSecret,
  generateApiKeySecret,
  maskApiKeySecret,
} = require('../../dist/nest-public');

const LEGACY_SIGN_KEY = 'klx05hb3n1c9ujp8uhxbs2ikkiowp212';

function signHmacHeaders(keyId, secret, method, path, body = '') {
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const digest = createHash('sha256').update(body).digest('hex');
  const signature = createHmac('sha256', secret)
    .update([keyId, method.toUpperCase(), path, timestamp, nonce, digest].join('\n'))
    .digest('hex');
  return {
    'x-agent-key-id': keyId,
    'x-agent-nonce': nonce,
    s_t: timestamp,
    s_sign: signature,
  };
}

function signLegacyHeaders() {
  const st = String(Date.now());
  const sign = createHash('md5').update(`${LEGACY_SIGN_KEY}_${st}`).digest('hex');
  return { s_t: st, s_sign: sign };
}

function invokeApp(app, { method = 'GET', path, headers = {}, body }) {
  return new Promise((resolvePromise, reject) => {
    const rawBody = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    let responseText = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        responseText += chunk.toString('utf8');
        cb();
      },
    });
    socket.remoteAddress = '127.0.0.1';
    const req = new IncomingMessage(socket);
    const reqHeaders = {
      ...(rawBody ? {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(rawBody)),
      } : {}),
      ...headers,
    };
    Object.assign(req, {
      method: method.toUpperCase(),
      url: path,
      httpVersion: '1.1',
      headers: Object.fromEntries(Object.entries(reqHeaders).map(([k, v]) => [k.toLowerCase(), v])),
    });
    req.complete = true;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    res.on('finish', () => {
      const splitIdx = responseText.indexOf('\r\n\r\n');
      const bodyStr = splitIdx >= 0 ? responseText.slice(splitIdx + 4) : responseText;
      let json = null;
      try {
        json = bodyStr ? JSON.parse(bodyStr) : null;
      } catch {
        json = null;
      }
      resolvePromise({ status: res.statusCode, text: bodyStr, body: json });
    });
    res.on('error', reject);
    app.getHttpAdapter().getInstance()(req, res);
    if (rawBody) {
      req.push(rawBody);
    }
    req.push(null);
  });
}

function createFakeRedis() { return require('../helpers/atomic-redis').createAtomicRedis(); }

function createFakeKnex() {
  const rows = new Map();
  const db = (table) => {
    assert.equal(table, 'flico_ai_access_policies');
    let whereNs = null;
    return {
      where(col, val) {
        if (col === 'namespace_key') whereNs = val;
        return this;
      },
      forUpdate() { return this; },
      async first() {
        return rows.get(whereNs) || undefined;
      },
      async insert(row) {
        rows.set(row.namespace_key, { ...row });
        return [1];
      },
      async update(patch) {
        const prev = rows.get(whereNs) || {};
        rows.set(whereNs, { ...prev, ...patch });
        return 1;
      },
    };
  };
  db.raw = async (sql, [ns, updated, payload]) => {
    if (!rows.has(ns) || sql.includes('payload = VALUES(payload)')) rows.set(ns, { namespace_key: ns, updated_at: updated, payload });
    return [];
  };
  db.transaction = async fn => fn(db);
  return db;
}

describe('E10 双模式多用户与多租户配置管理台（Mode A + Mode B）', () => {
  describe('1. 密钥加解密与四类 AccessPolicyStore 持久化驱动', () => {
    it('支持 AES-256-GCM 加密落盘、脱敏预览与 File/Memory/Redis/MySQL 存储', async () => {
      const secret = generateApiKeySecret();
      assert.match(secret, /^fk_live_[a-f0-9]{48}$/);
      assert.match(maskApiKeySecret(secret), /^fk_live_\*{4}[a-f0-9]{4}$/);

      const encKey = 'master-secret-key-for-e10-tests';
      const encrypted = encryptSecret(secret, encKey);
      assert.ok(encrypted.startsWith('enc:v1:'));
      assert.notEqual(encrypted, secret);
      assert.equal(decryptSecret(encrypted, encKey), secret);

      const dir = await mkdtemp(join(tmpdir(), 'e10-access-store-'));
      try {
        const stores = [
          new InMemoryAccessPolicyStore(),
          new FileAccessPolicyStore(join(dir, 'policies.json')),
          new RedisAccessPolicyStore(createFakeRedis(), { namespace: 'ns1', prefix: 'test' }),
          new MysqlAccessPolicyStore(createFakeKnex(), 'ns1'),
        ];

        for (const store of stores) {
          const initial = await store.load();
          assert.deepEqual(initial.keys, {});
          await store.update((snap) => {
            snap.scopes.acme = {
              scope: 'acme',
              enabled: true,
              quota: { qps: 5, dailyTokens: 1000 },
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            };
          });
          const loaded = await store.load();
          assert.equal(loaded.scopes.acme.quota.dailyTokens, 1000);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it('在线评测和反馈按身份隔离、校验权限并保留并发写入，模型统计仅限管理员', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'run-review-'));
    const app = await NestFactory.create(AppModule.register({ ai: {
      reviewPath: join(dir, 'reviews'), store: { trace: join(dir, 'trace'), memory: join(dir, 'memory') },
      access: { store: { driver: 'file', path: join(dir, 'policies.json') }, keys: {
        alice: { scope: 'team', secret: 'test-alice', admin: true },
        bob: { scope: 'team', secret: 'test-bob' },
        other: { scope: 'other', secret: 'test-other' },
      } },
    } }), { logger: false, rawBody: true });
    const send = (key, path, payload) => {
      const body = payload ? JSON.stringify(payload) : '';
      const method = payload ? 'POST' : 'GET';
      return invokeApp(app, { method, path, body, headers: signHmacHeaders(key, 'test-' + key, method, path, body) });
    };
    try {
      await app.init();
      const trace = app.get(require('../../dist/ai/trace/trace.service').TraceService);
      const run = await trace.createRun('test', 'question', 'thread', 'team', {
        output: 'hello', status: 'succeeded', modelDurationMs: 90,
        steps: [{ type: 'tool', name: 'calculator', iteration: 1, timestamp: new Date().toISOString() }],
      });
      const root = '/api/ai/agent/runs/' + run.runId;
      const feedback = root + '/feedback';
      assert.equal((await send('other', feedback)).status, 404);
      assert.equal((await send('bob', '/api/ai/agent/model-stats')).status, 403);
      assert.equal((await send('alice', '/api/ai/agent/model-stats')).status, 200);
      assert.equal((await send('alice', feedback, { rating: 9 })).status, 400);
      assert.equal((await send('alice', root + '/evaluate', { custom: 'ignored' })).status, 400);
      const writes = await Promise.all([
        send('alice', feedback, { rating: 4, comment: ' useful ' }),
        send('alice', root + '/evaluate', { contains: 'hello', capability: 'calculator', maxModelMs: 100, maxTokens: 500 }),
      ]);
      for (const res of writes) assert.equal(res.status, 201, res.text);
      const saved = (await send('alice', feedback)).body.data;
      assert.equal(saved.feedback.comment, 'useful');
      assert.equal(saved.evaluation.score, 83);
      assert.equal(saved.evaluation.passed, false);
      assert.deepEqual((await send('bob', feedback)).body.data, {});
      assert.equal((await send('alice', root + '/evaluate', { contains: 'hello' })).body.data.evaluation.score, 100);
      assert.equal((await send('alice', feedback, { rating: 5 })).body.data.evaluation.score, 100);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('工作流 HTTP 接口校验身份、隔离发布快照，并在回滚后按旧版运行', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'workflow-access-'));
    const app = await NestFactory.create(AppModule.register({
      ai: {
        store: { trace: join(fixture, 'trace'), memory: join(fixture, 'memory') },
        workflows: { path: join(fixture, 'workflows'), tools: ['calculator'] },
        access: {
          store: { driver: 'file', path: join(fixture, 'policies.json') },
          keys: {
            editor: { secret: 'test-editor', scope: 'team', admin: true },
            viewer: { secret: 'test-viewer', scope: 'team' },
          },
        },
      },
    }), { logger: false, rawBody: true });
    const root = '/api/ai/workflows';
    const post = async (route, payload) => {
      const path = root + route;
      const body = JSON.stringify(payload);
      const res = await invokeApp(app, {
        method: 'POST', path, body, headers: signHmacHeaders('editor', 'test-editor', 'POST', path, body),
      });
      assert.equal(res.status, 201, res.text);
      return res.body.data;
    };
    try {
      await app.init();
      const unsigned = await invokeApp(app, { path: root, headers: signLegacyHeaders() });
      assert.equal(unsigned.status, 401);
      const denied = await invokeApp(app, {
        path: root, headers: signHmacHeaders('viewer', 'test-viewer', 'GET', root),
      });
      assert.equal(denied.status, 403);
      const { example } = await import('../../app/pages/ai-studio/utils/workflow.js');
      const definition = example();
      const amount = definition.nodes.find(n => n.id === 'amount');
      amount.breakpoint = true;
      await post('/import', { definition });
      await post('/demo/validate', { definition });
      const input = { price: 50, qty: 2 };
      const debug = await post('/demo/debug', { definition, input });
      assert.equal(debug.pause.kind, 'breakpoint');
      const resumed = await post('/runs/' + debug.id + '/resume', { pauseId: debug.pause.id });
      assert.equal(resumed.output.amount, 100);
      await post('/demo/draft', { revision: 0, definition });
      await post('/demo/publish', { revision: 1 });
      amount.input.expression = 'price * qty + 10';
      await post('/demo/draft', { revision: 2, definition });
      await post('/demo/publish', { revision: 3 });
      const v2 = await post('/demo/run', { input });
      assert.equal(v2.version, 2);
      assert.equal(v2.output.amount, 110);
      const rolled = await post('/demo/rollback', { revision: 4, version: 1 });
      assert.deepEqual(rolled.draft, definition);
      const listed = await invokeApp(app, {
        path: root, headers: signHmacHeaders('editor', 'test-editor', 'GET', root),
      });
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body.data, [{
        id: 'demo', name: definition.name, nodeCount: definition.nodes.length, revision: 5,
        published: 1, hasChanges: true, updatedAt: rolled.updatedAt,
      }]);
      const v1 = await post('/demo/run', { input, definition });
      assert.equal(v1.version, 1);
      assert.equal(v1.output.amount, 100);
    } finally {
      await app.close();
      await rm(fixture, { recursive: true, force: true });
    }
  });

  describe('2. 模式 A（API Key / 租户级）全生命周期、加密落盘、双层配额与门禁', () => {
    it('验证 Admin 门禁、创建/脱敏/验签/轮换/禁用及租户+Key 双层 429 配额', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'e10-mode-a-'));
      const policyPath = join(fixture, 'access-policies.json');
      const adminSecret = 'static-admin-secret-001';
      const viewerSecret = 'static-viewer-secret-002';

      const app = await NestFactory.create(AppModule.register({
        ai: {
          store: {
            trace: join(fixture, 'trace'),
            memory: join(fixture, 'memory'),
            vector: { path: join(fixture, 'vector.json') },
          },
          llm: {
            default: 'mock',
            pricing: {
              mock: { inputPerMillion: 10, outputPerMillion: 20, currency: 'USD' },
            },
            models: {
              mock: {
                use: {
                  async chat() {
                    return {
                      output: 'ok-reply',
                      usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
                    };
                  },
                },
              },
            },
          },
          access: {
            encryptionKey: 'test-aes-master-key',
            store: { driver: 'file', path: policyPath },
            keys: {
              rootAdmin: { secret: adminSecret, scope: 'platform', admin: true },
              normalViewer: { secret: viewerSecret, scope: 'tenant-x' },
            },
          },
        },
      }), { logger: false, rawBody: true });
      await app.init();

      try {
        // 1. 非 admin 调用管理接口返回 403
        const deniedOverview = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/access/overview',
          headers: signHmacHeaders('normalViewer', viewerSecret, 'GET', '/api/ai/access/overview'),
        });
        assert.equal(deniedOverview.status, 403);

        // 2. /me 准确区分 admin 与非 admin
        const meAdmin = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/access/me',
          headers: signHmacHeaders('rootAdmin', adminSecret, 'GET', '/api/ai/access/me'),
        });
        assert.equal(meAdmin.status, 200);
        assert.equal(meAdmin.body.data.admin, true);
        assert.equal(meAdmin.body.data.canManage, true);

        // 3. 配置租户（Scope）总预算策略：dailyTokens=100
        const scopeBody = JSON.stringify({
          scope: 'acme',
          displayName: 'ACME 租户',
          enabled: true,
          quota: { dailyTokens: 100, qps: 10 },
          ragFilter: { scope: 'acme' },
        });
        const saveScope = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/scopes',
          headers: signHmacHeaders('rootAdmin', adminSecret, 'POST', '/api/ai/access/scopes', scopeBody),
          body: scopeBody,
        });
        assert.equal(saveScope.status, 201);

        // 4. 动态创建两个属于 acme 的 API Key（每个 Key 允许 200 tokens，但租户总预算只有 100）
        const createKey1Body = JSON.stringify({
          keyId: 'acme-k1',
          name: 'ACME 生产密钥 1',
          scope: 'acme',
          quota: { dailyTokens: 200, qps: 10 },
          ragRead: true,
        });
        const created1 = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/keys',
          headers: signHmacHeaders('rootAdmin', adminSecret, 'POST', '/api/ai/access/keys', createKey1Body),
          body: createKey1Body,
        });
        assert.equal(created1.status, 201);
        const key1Secret = created1.body.data.secret;
        assert.match(key1Secret, /^fk_live_/);
        assert.equal(created1.body.data.key.encrypted, true);

        // 验证磁盘文件里存储的是 AES-256-GCM 密文而非明文
        const rawPolicyDisk = await readFile(policyPath, 'utf8');
        assert.equal(rawPolicyDisk.includes(key1Secret), false);
        assert.equal(rawPolicyDisk.includes('enc:v1:'), true);

        // 列表接口绝不返回明文 secret，且静态 Key 标注 source: 'static'
        const listKeys = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/access/keys',
          headers: signHmacHeaders('rootAdmin', adminSecret, 'GET', '/api/ai/access/keys'),
        });
        assert.equal(listKeys.status, 200);
        const listedK1 = listKeys.body.data.find(k => k.keyId === 'acme-k1');
        assert.equal(listedK1.secret, undefined);
        assert.equal(listedK1.source, 'dynamic');
        assert.equal(listKeys.body.data.find(k => k.keyId === 'rootAdmin').source, 'static');

        // 5. 直接用新建的动态 Key 调用 /api/ai/chat（无需重启！）消耗 60 tokens
        const chatBody = JSON.stringify({ message: 'hello' });
        const chat1 = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/chat',
          headers: signHmacHeaders('acme-k1', key1Secret, 'POST', '/api/ai/chat', chatBody),
          body: chatBody,
        });
        assert.equal(chat1.status, 201);
        assert.equal(chat1.body.output, 'ok-reply');

        // 再建同租户第二个 Key acme-k2，调用 1 次（总计 120 >= 租户总配额 100），再调一次应被租户总桶 429 拦截
        const createKey2Body = JSON.stringify({
          keyId: 'acme-k2',
          scope: 'acme',
          quota: { dailyTokens: 200, qps: 10 },
        });
        const created2 = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/keys',
          headers: signHmacHeaders('rootAdmin', adminSecret, 'POST', '/api/ai/access/keys', createKey2Body),
          body: createKey2Body,
        });
        const key2Secret = created2.body.data.secret;

        const chat2 = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/chat',
          headers: signHmacHeaders('acme-k2', key2Secret, 'POST', '/api/ai/chat', chatBody),
          body: chatBody,
        });
        assert.equal(chat2.status, 201);

        // 第 3 次：acme-k2 自身才用 60/200，但租户 scope:acme 已达 120/100 -> 429 QUOTA_EXCEEDED
        const chat3Blocked = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/chat',
          headers: signHmacHeaders('acme-k2', key2Secret, 'POST', '/api/ai/chat', chatBody),
          body: chatBody,
        });
        assert.equal(chat3Blocked.status, 429);
        assert.equal(chat3Blocked.body.code, 'QUOTA_EXCEEDED');

        // 6. 轮换密钥：旧密钥立刻 401，新密钥可查 /api/ai/quota
        const rotated = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/keys/acme-k1/rotate',
          headers: signHmacHeaders('rootAdmin', adminSecret, 'POST', '/api/ai/access/keys/acme-k1/rotate', '{}'),
          body: '{}',
        });
        assert.equal(rotated.status, 200);
        const newKey1Secret = rotated.body.data.secret;
        assert.notEqual(newKey1Secret, key1Secret);

        const oldRejected = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/quota',
          headers: signHmacHeaders('acme-k1', key1Secret, 'GET', '/api/ai/quota'),
        });
        assert.equal(oldRejected.status, 401);

        const newAccepted = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/quota',
          headers: signHmacHeaders('acme-k1', newKey1Secret, 'GET', '/api/ai/quota'),
        });
        assert.equal(newAccepted.status, 200);
        assert.equal(newAccepted.body.data.subject, 'key:acme-k1');
        assert.equal(newAccepted.body.data.used.tokens, 60);

        // 7. 禁用 Key 立即返回 403
        const disableBody = JSON.stringify({ enabled: false });
        const disabled = await invokeApp(app, {
          method: 'PATCH',
          path: '/api/ai/access/keys/acme-k1',
          headers: signHmacHeaders('rootAdmin', adminSecret, 'PATCH', '/api/ai/access/keys/acme-k1', disableBody),
          body: disableBody,
        });
        assert.equal(disabled.status, 200);

        const disabledCall = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/quota',
          headers: signHmacHeaders('acme-k1', newKey1Secret, 'GET', '/api/ai/quota'),
        });
        assert.equal(disabledCall.status, 403);
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });
  });

  describe('3. 模式 B（业务账号 / 角色 / 部门绑定）多级合并、模拟器与实时配额', () => {
    it('支持 resolveIdentity 按 department -> role -> user 合并、/preview 模拟与禁用拦截', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'e10-mode-b-'));
      const app = await NestFactory.create(AppModule.register({
        ai: {
          store: {
            trace: join(fixture, 'trace'),
            memory: join(fixture, 'memory'),
            vector: { path: join(fixture, 'vector.json') },
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat() {
                    return {
                      output: 'biz-reply',
                      usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 },
                    };
                  },
                },
              },
            },
          },
          access: {
            store: { driver: 'memory' },
            // 模拟业务登录态解析（读取测试头）
            resolveIdentity(req) {
              const userId = req.headers['x-biz-user'];
              if (!userId) return null;
              const roles = req.headers['x-biz-roles']
                ? String(req.headers['x-biz-roles']).split(',').map(s => s.trim()).filter(Boolean)
                : [];
              const department = req.headers['x-biz-dept'] ? String(req.headers['x-biz-dept']) : undefined;
              const admin = req.headers['x-biz-admin'] === 'true';
              return { userId: String(userId), roles, department, scope: admin ? 'admin-org' : undefined, admin };
            },
          },
        },
      }), { logger: false, rawBody: true });
      await app.init();

      const adminHeaders = () => ({
        ...signLegacyHeaders(),
        'x-biz-user': 'sys-admin',
        'x-biz-admin': 'true',
      });

      try {
        // 1. 创建租户策略 fin-corp（强制 ragFilter）
        const sRes = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/scopes',
          headers: adminHeaders(),
          body: {
            scope: 'fin-corp',
            enabled: true,
            ragFilter: { scope: 'fin-corp' },
            quota: { dailyTokens: 500 },
          },
        });
        assert.equal(sRes.status, 201);

        // 2. 创建部门绑定（department:finance -> scope: fin-corp, ragFilter.department=finance）
        const dRes = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/bindings',
          headers: adminHeaders(),
          body: {
            subjectType: 'department',
            subjectId: 'finance',
            scope: 'fin-corp',
            agents: ['finance-qa'],
            ragFilter: { department: 'finance' },
            quota: { qps: 5, dailyTokens: 200 },
          },
        });
        assert.equal(dRes.status, 201);

        // 3. 创建角色绑定（role:approver -> approve: true, ragRead: true, agents: ['finance-qa', 'audit-bot']）
        const rRes = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/bindings',
          headers: adminHeaders(),
          body: {
            subjectType: 'role',
            subjectId: 'approver',
            agents: ['finance-qa', 'audit-bot'],
            approve: true,
            ragRead: true,
            quota: { dailyTokens: 300 },
          },
        });
        assert.equal(rRes.status, 201);

        // 4. 创建用户专属绑定（user:alice -> 覆盖 dailyTokens=50）
        const uRes = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/bindings',
          headers: adminHeaders(),
          body: {
            subjectType: 'user',
            subjectId: 'alice',
            displayName: 'Alice Wang',
            quota: { dailyTokens: 50 },
          },
        });
        assert.equal(uRes.status, 201);

        // 5. 使用 /api/ai/access/preview 模拟 alice（dept=finance, roles=[approver]）
        const preview = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/preview',
          headers: adminHeaders(),
          body: {
            mode: 'user',
            identity: { userId: 'alice', department: 'finance', roles: ['approver'] },
          },
        });
        assert.equal(preview.status, 200);
        assert.equal(preview.body.data.allowed, true);
        assert.equal(preview.body.data.access.scope, 'fin-corp');
        assert.equal(preview.body.data.access.approve, true);
        assert.equal(preview.body.data.access.ragRead, true);
        assert.deepEqual(preview.body.data.access.agents, ['finance-qa', 'audit-bot']);
        assert.deepEqual(preview.body.data.access.ragFilter, { scope: 'fin-corp', department: 'finance' });
        assert.equal(preview.body.data.effectiveQuota.dailyTokens, 50);
        assert.equal(preview.body.data.quotaSubject, 'user:["fin-corp","alice"]');

        // 6. 以 alice 真实调用 /api/ai/chat（消耗 50 tokens），第 2 次触发用户专属配额 429
        const aliceHeaders = () => ({
          ...signLegacyHeaders(),
          'x-biz-user': 'alice',
          'x-biz-dept': 'finance',
          'x-biz-roles': 'approver',
        });
        const chat1 = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/chat',
          headers: aliceHeaders(),
          body: { message: 'hello alice' },
        });
        assert.equal(chat1.status, 201);
        assert.equal(chat1.body.output, 'biz-reply');

        const quotaAlice = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/quota',
          headers: aliceHeaders(),
        });
        assert.equal(quotaAlice.status, 200);
        assert.equal(quotaAlice.body.data.subject, 'user:["fin-corp","alice"]');
        assert.equal(quotaAlice.body.data.used.tokens, 50);
        assert.equal(quotaAlice.body.data.remaining.tokens, 0);

        const chat2Blocked = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/chat',
          headers: aliceHeaders(),
          body: { message: 'second turn' },
        });
        assert.equal(chat2Blocked.status, 429);
        assert.equal(chat2Blocked.body.code, 'QUOTA_EXCEEDED');

        // 7. 禁用 user:alice 后，alice 访问 /api/ai/quota 立即被 403 阻断
        const disableAlice = await invokeApp(app, {
          method: 'PATCH',
          path: '/api/ai/access/bindings/user%3Aalice',
          headers: adminHeaders(),
          body: { enabled: false },
        });
        assert.equal(disableAlice.status, 200);

        const blockedAlice = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/quota',
          headers: aliceHeaders(),
        });
        assert.equal(blockedAlice.status, 403);
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });
  });

  describe('4. 本地引导模式自动收紧与 E10 前端客户端集成检查', () => {
    it('无静态鉴权时允许引导创建首个管理员 Key，创建后自动收紧为强制鉴权', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'e10-bootstrap-'));
      const app = await NestFactory.create(AppModule.register({
        ai: {
          store: {
            trace: join(fixture, 'trace'),
            memory: join(fixture, 'memory'),
            vector: { path: join(fixture, 'vector.json') },
          },
          access: {
            store: { driver: 'memory' },
          },
        },
      }), { logger: false, rawBody: true });
      await app.init();

      try {
        const meBefore = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/access/me',
          headers: signLegacyHeaders(),
        });
        assert.equal(meBefore.status, 200);
        assert.equal(meBefore.body.data.localAdminBypass, true);
        assert.equal(meBefore.body.data.canManage, true);

        // 引导创建首个 admin Key
        const createAdmin = await invokeApp(app, {
          method: 'POST',
          path: '/api/ai/access/keys',
          headers: signLegacyHeaders(),
          body: { keyId: 'bootstrap-admin', scope: 'root', admin: true },
        });
        assert.equal(createAdmin.status, 201);
        const adminSecret = createAdmin.body.data.secret;

        // 创建后，再用无 HMAC 凭据的 Legacy Session 访问管理接口立即被 401 拒绝
        const tightened = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/access/overview',
          headers: signLegacyHeaders(),
        });
        assert.equal(tightened.status, 401);

        // 使用刚创建的管理员 Key 访问立即通过
        const okOverview = await invokeApp(app, {
          method: 'GET',
          path: '/api/ai/access/overview',
          headers: signHmacHeaders('bootstrap-admin', adminSecret, 'GET', '/api/ai/access/overview'),
        });
        assert.equal(okOverview.status, 200);
        assert.equal(okOverview.body.data.keys.length, 1);
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });

    it('E10 前端客户端与路由完整暴露双模式用户与租户配置接口', async () => {
      const root = resolve(__dirname, '../..');
      const { aiApi } = await import(pathToFileURL(join(root, 'app/pages/ai-studio/api/ai-client.js')).href);
      for (const methodName of [
        'getAccessMe',
        'getAccessOverview',
        'saveAccessScope',
        'deleteAccessScope',
        'createAccessKey',
        'updateAccessKey',
        'rotateAccessKey',
        'deleteAccessKey',
        'createAccessBinding',
        'updateAccessBinding',
        'deleteAccessBinding',
        'previewAccess',
      ]) {
        assert.equal(typeof aiApi[methodName], 'function', `aiApi.${methodName} should be a function`);
      }

      const entryContent = await readFile(join(root, 'app/pages/ai-studio/entry.ai-studio.js'), 'utf8');
      assert.ok(entryContent.includes('/view/ai-studio/access'));
      const viewContent = await readFile(join(root, 'app/pages/ai-studio/views/access-view.vue'), 'utf8');
      assert.ok(viewContent.includes('模式 A · API Key 管理'));
      assert.ok(viewContent.includes('模式 B · 业务账号 / 角色绑定'));
      assert.ok(viewContent.includes('权限与配额模拟器'));
    });
  });
});

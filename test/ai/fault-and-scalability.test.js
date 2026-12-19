const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const {
  defineTool,
  defineSkill,
  defineAgent,
  defineWorkflowExtension,
  CapabilityOutputInvalid,
  ExecutorService,
  SkillScannerService,
  ToolRegistryService,
  AgentScannerService,
  LangGraphOrchestratorService,
  LangChainPlannerService,
  TraceService,
  ThreadService,
  CheckpointService,
  FileTraceStore,
  FileJobStore,
  RedisJobStore,
  MysqlJobStore,
  MysqlMemoryStore,
  PostgresMemoryStore,
  OptimisticLockError,
  FileToolLedgerStore,
  FileMemoryStore,
  GuardrailService,
  ConfigService,
  RunLeaseService,
  RunSchedulerService,
  createAgentGraph,
} = require('../../dist/core-public');
const { FileVectorStore } = require('../../dist/ai/store/reference/file-vector.store');
const { QdrantVectorStore } = require('../../dist/ai/store/reference/qdrant-vector.store');
const { RetrieverService } = require('../../dist/ai/rag/retriever.service');
const { McpLoader } = require('../../dist/ai/mcp/mcp.loader');
const { McpRegistryService } = require('../../dist/ai/mcp/mcp-registry.service');
const { McpClient } = require('../../dist/ai/mcp/mcp.client');
const { DatabaseProvider } = require('../../dist/extend/database.provider');

function createZsetRedisMock() {
  const kv = new Map();
  const zsets = new Map();
  const opsLog = [];

  const getKv = (key) => {
    const entry = kv.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== undefined && Date.now() > entry.expiresAt) {
      kv.delete(key);
      return null;
    }
    return entry.value;
  };
  const getZset = (key) => {
    let map = zsets.get(key);
    if (!map) {
      map = new Map();
      zsets.set(key, map);
    }
    return map;
  };

  return {
    kv,
    zsets,
    opsLog,
    async get(key) {
      opsLog.push({ op: 'get', key });
      return getKv(key);
    },
    async mget(...keys) {
      opsLog.push({ op: 'mget', keys });
      return keys.map(k => getKv(k));
    },
    async set(key, value, ...args) {
      opsLog.push({ op: 'set', key });
      let ttlMs;
      let nx = false;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === 'PX') ttlMs = Number(args[++i]);
        if (args[i] === 'NX') nx = true;
      }
      if (nx && getKv(key) !== null) return null;
      kv.set(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : undefined });
      return 'OK';
    },
    async del(...keys) {
      opsLog.push({ op: 'del', keys });
      let removed = 0;
      for (const key of keys) {
        if (kv.delete(key)) removed++;
        if (zsets.delete(key)) removed++;
      }
      return removed;
    },
    async eval(_script, _numKeys, key, token) {
      if (getKv(key) === token) {
        kv.delete(key);
        return 1;
      }
      return 0;
    },
    async zadd(key, score, member) {
      getZset(key).set(member, Number(score));
      return 1;
    },
    async zrem(key, ...members) {
      const map = getZset(key);
      let removed = 0;
      for (const m of members) {
        if (map.delete(m)) removed++;
      }
      return removed;
    },
    async zrange(key, start, stop) {
      const entries = [...getZset(key).entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
      const end = stop < 0 ? entries.length + stop : stop;
      return entries.slice(Math.max(0, start), end + 1).map(e => e[0]);
    },
    async zrevrange(key, start, stop) {
      const entries = [...getZset(key).entries()].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]));
      const end = stop < 0 ? entries.length + stop : stop;
      return entries.slice(Math.max(0, start), end + 1).map(e => e[0]);
    },
    async zrangebyscore(key, min, max, ...args) {
      const minNum = min === '-inf' ? -Infinity : Number(min);
      const maxNum = max === '+inf' ? Infinity : Number(max);
      let offset = 0;
      let count = Infinity;
      if (args[0] === 'LIMIT') {
        offset = Number(args[1] || 0);
        count = Number(args[2] || Infinity);
      }
      const matched = [...getZset(key).entries()]
        .filter(([, score]) => score >= minNum && score <= maxNum)
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
        .slice(offset, offset + count)
        .map(e => e[0]);
      return matched;
    },
    async zcard(key) {
      return getZset(key).size;
    },
    async pexpire(key, ms) {
      const entry = kv.get(key);
      if (entry) entry.expiresAt = Date.now() + ms;
      return 1;
    },
  };
}

/**
 * 模拟具备表行锁、FOR UPDATE / SKIP LOCKED、事务 COMMIT/ROLLBACK 与 SQL 记录的 Knex 实例。
 */
function createRowLockingMysqlJobsMock() {
  const jobsTable = new Map();
  const archiveTable = new Map();
  const rowLocks = new Set();
  const sqlLog = [];
  const rowKey = (ns, jobId) => `${ns}::${jobId}`;

  const waitRowLock = async (rk, heldByTx, skipLocked) => {
    if (heldByTx.has(rk)) return true;
    while (rowLocks.has(rk)) {
      if (skipLocked) return false;
      await delay(5);
    }
    rowLocks.add(rk);
    heldByTx.add(rk);
    return true;
  };

  const makeQuery = (tableName, heldByTx) => {
    const state = {
      whereObj: {},
      wheres: [],
      whereInList: null,
      orderBys: [],
      limitVal: Infinity,
      useForUpdate: false,
      useSkipLocked: false,
      selectedCols: null,
      isCount: false,
      isDel: false,
    };

    const matchesRow = (row) => {
      for (const [k, v] of Object.entries(state.whereObj)) {
        if (row[k] !== v) return false;
      }
      for (const w of state.wheres) {
        if (w.op === '=' && row[w.col] !== w.val) return false;
        if (w.op === '<=' && (row[w.col] === null || row[w.col] === undefined || Number(row[w.col]) > Number(w.val))) {
          return false;
        }
        if (w.op === 'orNullLte') {
          const val = row[w.col];
          if (val !== null && val !== undefined && Number(val) > Number(w.val)) return false;
        }
      }
      if (state.whereInList) {
        if (!state.whereInList.values.includes(row[state.whereInList.col])) return false;
      }
      return true;
    };

    const executeSelect = async () => {
      const store = tableName === 'flico_ai_jobs_archive' ? archiveTable : jobsTable;
      let rows = [...store.entries()]
        .filter(([, row]) => matchesRow(row))
        .map(([rk, row]) => ({ rk, row: { ...row } }));

      for (let i = state.orderBys.length - 1; i >= 0; i--) {
        const { col, dir } = state.orderBys[i];
        rows.sort((a, b) => {
          const av = a.row[col];
          const bv = b.row[col];
          const cmp = typeof av === 'number' && typeof bv === 'number'
            ? av - bv
            : String(av ?? '').localeCompare(String(bv ?? ''));
          return dir === 'desc' ? -cmp : cmp;
        });
      }

      if (state.isCount) {
        return [{ cnt: rows.length }];
      }

      const result = [];
      for (const item of rows) {
        if (result.length >= state.limitVal) break;
        if (state.useForUpdate && heldByTx) {
          const locked = await waitRowLock(item.rk, heldByTx, state.useSkipLocked);
          if (!locked) continue;
        }
        result.push(item.row);
      }
      sqlLog.push({
        op: 'SELECT',
        forUpdate: state.useForUpdate,
        skipLocked: state.useSkipLocked,
        wheres: state.wheres.map(w => `${w.col}:${w.op}`),
        limit: state.limitVal,
        matched: result.length,
      });
      return result;
    };

    const builder = {
      where(colOrObj, valOrOp, maybeVal) {
        if (typeof colOrObj === 'function') {
          const sub = {
            whereNull(col) {
              sub._col = col;
              return sub;
            },
            orWhere(col, op, val) {
              state.wheres.push({ col, op: 'orNullLte', val: op === '<=' ? val : op });
              return sub;
            },
          };
          colOrObj.call(sub);
        } else if (typeof colOrObj === 'object') {
          Object.assign(state.whereObj, colOrObj);
        } else if (maybeVal !== undefined) {
          state.wheres.push({ col: colOrObj, op: valOrOp, val: maybeVal });
        } else {
          state.wheres.push({ col: colOrObj, op: '=', val: valOrOp });
        }
        return builder;
      },
      whereIn(col, values) {
        state.whereInList = { col, values };
        return builder;
      },
      orderBy(col, dir = 'asc') {
        state.orderBys.push({ col, dir });
        return builder;
      },
      limit(n) {
        state.limitVal = n;
        return builder;
      },
      forUpdate() {
        state.useForUpdate = true;
        return builder;
      },
      skipLocked() {
        state.useSkipLocked = true;
        return builder;
      },
      async count() {
        state.isCount = true;
        return executeSelect();
      },
      async select(...cols) {
        state.selectedCols = cols;
        return executeSelect();
      },
      async first(...cols) {
        state.selectedCols = cols;
        state.limitVal = 1;
        const rows = await executeSelect();
        return rows[0];
      },
      async del() {
        const store = tableName === 'flico_ai_jobs_archive' ? archiveTable : jobsTable;
        let removed = 0;
        for (const [rk, row] of store.entries()) {
          if (matchesRow(row)) {
            store.delete(rk);
            removed++;
          }
        }
        return removed;
      },
    };
    return builder;
  };

  const makeDb = (heldByTx) => {
    const db = tableName => makeQuery(tableName, heldByTx);
    db.raw = async (sql, bindings = []) => {
      if (sql.includes('CREATE TABLE')) return [[]];
      if (sql.includes('INSERT INTO flico_ai_jobs_archive')) {
        const [ns, jobId, runId, status, createdAt, completedAt, archivedAt, payload] = bindings;
        archiveTable.set(rowKey(ns, jobId), {
          namespace_key: ns,
          job_id: jobId,
          run_id: runId,
          status,
          created_at: createdAt,
          completed_at: completedAt,
          archived_at: archivedAt,
          payload,
        });
        return [[]];
      }
      if (sql.includes('INSERT INTO flico_ai_jobs')) {
        const [ns, jobId, runId, status, workerId, availMs, leaseMs, compMs, version, createdAt, updatedAt, payload] = bindings;
        jobsTable.set(rowKey(ns, jobId), {
          namespace_key: ns,
          job_id: jobId,
          run_id: runId,
          status,
          worker_id: workerId,
          available_at_ms: availMs,
          lease_expires_at_ms: leaseMs,
          completed_at_ms: compMs,
          version,
          created_at: createdAt,
          updated_at: updatedAt,
          payload,
        });
        return [[]];
      }
      return [[]];
    };
    db.transaction = async (cb) => {
      const txLocks = new Set();
      try {
        return await cb(makeDb(txLocks));
      } finally {
        for (const rk of txLocks) {
          rowLocks.delete(rk);
        }
      }
    };
    return db;
  };

  return { db: makeDb(null), jobsTable, archiveTable, sqlLog };
}

/**
 * 模拟具备有限连接池容量（max=1 可测池耗尽）的 MySQL/PG Knex 实例。
 */
function createBoundedPoolKnex(dialect, poolMax) {
  let checkedOut = 0;
  let activeTx = 0;
  let peakCheckedOut = 0;
  const waiters = [];
  const advisoryLocks = new Map();
  const rows = new Map();
  const locksTable = new Map();

  const acquireConn = async () => {
    if (checkedOut >= poolMax) {
      await new Promise(resolvePromise => waiters.push(resolvePromise));
    }
    checkedOut++;
    if (checkedOut > peakCheckedOut) peakCheckedOut = checkedOut;
    return { id: Math.random().toString(36).slice(2) };
  };

  const releaseConn = () => {
    checkedOut = Math.max(0, checkedOut - 1);
    const next = waiters.shift();
    if (next) next();
  };

  const runRaw = async (sql, bindings = [], conn = null) => {
    if (sql.includes('CREATE TABLE')) return dialect === 'postgres' ? { rows: [] } : [[]];
    if (sql.includes('SELECT GET_LOCK')) {
      const [lockName] = bindings;
      if (!advisoryLocks.has(lockName)) {
        advisoryLocks.set(lockName, conn || 'default');
        return [[{ acquired: 1 }]];
      }
      return [[{ acquired: 0 }]];
    }
    if (sql.includes('SELECT RELEASE_LOCK')) {
      const [lockName] = bindings;
      advisoryLocks.delete(lockName);
      return [[{ released: 1 }]];
    }
    if (sql.includes('pg_try_advisory_lock') || sql.includes('pg_try_advisory_xact_lock')) {
      const key = `${bindings[0]}:${bindings[1]}`;
      if (!advisoryLocks.has(key)) {
        advisoryLocks.set(key, conn || 'tx');
        return { rows: [{ acquired: true }] };
      }
      return { rows: [{ acquired: false }] };
    }
    if (sql.includes('pg_advisory_unlock')) {
      const key = `${bindings[0]}:${bindings[1]}`;
      advisoryLocks.delete(key);
      return { rows: [{ pg_advisory_unlock: true }] };
    }
    if (sql.includes('INSERT INTO ??')) {
      const [, ns, threadKey, threadId, updatedAt, payload] = bindings;
      if (rows.has(`${ns}:${threadKey}`) && (sql.includes('DO NOTHING') || sql.includes('UPDATE thread_key ='))) {
        return dialect === 'postgres' ? { rows: [] } : [[]];
      }
      rows.set(`${ns}:${threadKey}`, { namespace_key: ns, thread_key: threadKey, thread_id: threadId, updated_at: updatedAt, payload });
      return dialect === 'postgres' ? { rows: [] } : [[]];
    }
    return dialect === 'postgres' ? { rows: [] } : [[]];
  };

  const makeBuilder = (tableName) => {
    const cond = {};
    const b = {
      where(colOrObj, val) {
        if (typeof colOrObj === 'object') Object.assign(cond, colOrObj);
        else cond[colOrObj] = val;
        return b;
      },
      forUpdate() {
        return b;
      },
      orderBy() {
        return b;
      },
      async first() {
        const conn = await acquireConn();
        try {
          if (tableName === 'flico_ai_locks') {
            return locksTable.get(cond.lock_key);
          }
          return rows.get(`${cond.namespace_key}:${cond.thread_key}`);
        } finally {
          releaseConn();
        }
      },
      async insert(obj) {
        const conn = await acquireConn();
        try {
          if (tableName === 'flico_ai_locks') {
            if (locksTable.has(obj.lock_key)) {
              const err = new Error('dup lock');
              err.code = dialect === 'postgres' ? '23505' : 'ER_DUP_ENTRY';
              throw err;
            }
            locksTable.set(obj.lock_key, { ...obj });
          }
          return [1];
        } finally {
          releaseConn();
        }
      },
      async update(patch) {
        const conn = await acquireConn();
        try {
          if (tableName === 'flico_ai_locks') {
            const cur = locksTable.get(cond.lock_key);
            if (!cur) return 0;
            if (cond.owner_token !== undefined && cur.owner_token !== cond.owner_token) return 0;
            Object.assign(cur, patch);
            return 1;
          }
          return 0;
        } finally {
          releaseConn();
        }
      },
      async del() {
        const conn = await acquireConn();
        try {
          if (tableName === 'flico_ai_locks') {
            const cur = locksTable.get(cond.lock_key);
            if (cur && (cond.owner_token === undefined || cur.owner_token === cond.owner_token)) {
              locksTable.delete(cond.lock_key);
              return 1;
            }
            return 0;
          }
          return rows.delete(`${cond.namespace_key}:${cond.thread_key}`) ? 1 : 0;
        } finally {
          releaseConn();
        }
      },
    };
    return b;
  };

  const makeTxApi = (txConn) => {
    const api = tableName => {
      const cond = {};
      const tb = {
        where(c, v) {
          if (typeof c === 'object') Object.assign(cond, c);
          else cond[c] = v;
          return tb;
        },
        forUpdate() {
          return tb;
        },
        async first() {
          if (tableName === 'flico_ai_locks') return locksTable.get(cond.lock_key);
          return rows.get(`${cond.namespace_key}:${cond.thread_key}`);
        },
        async insert(obj) {
          if (tableName === 'flico_ai_locks') {
            if (locksTable.has(obj.lock_key)) {
              const err = new Error('dup lock');
              err.code = dialect === 'postgres' ? '23505' : 'ER_DUP_ENTRY';
              throw err;
            }
            locksTable.set(obj.lock_key, { ...obj });
          }
          return [1];
        },
        async update(patch) {
          if (tableName === 'flico_ai_locks') {
            const cur = locksTable.get(cond.lock_key);
            if (!cur) return 0;
            if (cond.owner_token !== undefined && cur.owner_token !== cond.owner_token) return 0;
            Object.assign(cur, patch);
            return 1;
          }
          return 0;
        },
      };
      return tb;
    };
    api.raw = (sql, bindings) => runRaw(sql, bindings, txConn);
    return api;
  };

  const db = tableName => makeBuilder(tableName);
  db.client = {
    dialect: dialect === 'postgres' ? 'pg' : 'mysql2',
    acquireConnection: acquireConn,
    releaseConnection: releaseConn,
  };
  db.raw = (sql, bindings) => ({
    async connection(conn) {
      return runRaw(sql, bindings, conn);
    },
    then(resolvePromise, rejectPromise) {
      return acquireConn().then(async conn => {
        try {
          return await runRaw(sql, bindings, conn);
        } finally {
          releaseConn();
        }
      }).then(resolvePromise, rejectPromise);
    },
  });
  db.transaction = async (cb) => {
    const conn = await acquireConn();
    activeTx++;
    const heldPgTxKeys = [];
    const txApi = makeTxApi(conn);
    if (dialect === 'postgres') {
      const origRaw = txApi.raw;
      txApi.raw = async (sql, bindings) => {
        const out = await origRaw(sql, bindings);
        if (sql.includes('pg_try_advisory_xact_lock') && out.rows?.[0]?.acquired) {
          heldPgTxKeys.push(`${bindings[0]}:${bindings[1]}`);
        }
        return out;
      };
    }
    try {
      return await cb(txApi);
    } finally {
      for (const k of heldPgTxKeys) advisoryLocks.delete(k);
      activeTx--;
      releaseConn();
    }
  };
  db.stats = () => ({ checkedOut, activeTx, peakCheckedOut });
  return db;
}

describe('故障注入、队列扩展性、连接隔离、MCP 刷新、RAG 隔离与 SDK/CI 门禁', () => {
  let tmpRoot;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'flico-scale-'));
  });

  afterEach(async () => {
    await delay(60);
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }).catch(() => undefined);
  });

  describe('1. 队列扩展性（Redis 按任务分键+ZSET索引 / MySQL SKIP LOCKED 短事务 / 终态归档与保留期）', () => {
    it('Redis pages filter summaries before reading records and check activity by run', async () => {
      const redis = createZsetRedisMock();
      const store = new RedisJobStore(redis, { namespace: 'pages' });
      for (let i = 0; i < 40; i++) {
        const time = new Date(i + 1).toISOString();
        await store.enqueue({ jobId: 'j' + i, runId: 'r' + i, status: 'queued', createdAt: time,
          updatedAt: time, access: { scope: i % 2 ? 'a' : 'b' } });
      }
      redis.opsLog.length = 0;
      const page = await store.list({ status: 'queued', scope: 'a', offset: 1, limit: 2 });
      assert.deepEqual(page.map(job => job.jobId), ['j37', 'j35']);
      const reads = () => redis.opsLog.flatMap(op => op.keys || []).filter(key => key.includes(':job:'));
      assert.ok(reads().length < 16);
      redis.opsLog.length = 0;
      assert.ok(await store.hasActiveJob('r37'));
      assert.equal(reads().length, 1);
      await store.cancel('j37');
      assert.equal(await store.hasActiveJob('r37'), false);
    });

    it('RedisJobStore 按任务分键存储且不写入整体 state，renewLease 仅读写单任务，支持 ZSET 索引领取与归档清理', async () => {
      const redis = createZsetRedisMock();
      const store = new RedisJobStore(redis, { namespace: 'scale-redis', terminalRetentionMs: 5000 });
      const t0 = Date.now() - 10000;
      const mkJob = (id, extra = {}) => ({
        jobId: id,
        runId: `run-${id}`,
        kind: 'run',
        agent: 'worker',
        input: { payload: id },
        threadId: `th-${id}`,
        status: 'queued',
        attempts: 0,
        maxAttempts: 2,
        retryDelayMs: 50,
        createdAt: new Date(t0).toISOString(),
        updatedAt: new Date(t0).toISOString(),
        ...extra,
      });

      await store.enqueue(mkJob('j-delayed', { availableAt: new Date(Date.now() + 60000).toISOString() }));
      await store.enqueue(mkJob('j-ready-1'));
      await store.enqueue(mkJob('j-ready-2', { createdAt: new Date(t0 + 10).toISOString() }));

      // 严禁整体 JSON state 键
      assert.equal(redis.kv.has('flico:jobs:scale-redis:state'), false);
      assert.ok(redis.kv.has('flico:jobs:scale-redis:job:j-ready-1'));
      assert.equal(await store.countActive(), 3);

      // 按 ZSET 索引跳过未到时的 j-delayed，只领取 j-ready-1
      const c1 = await store.claimNext('worker-a', 5000, Date.now());
      assert.equal(c1.claimed.jobId, 'j-ready-1');

      // renewLease 只读取和写入 j-ready-1，绝不碰 j-ready-2 或 j-delayed
      redis.opsLog.length = 0;
      const renewed = await store.renewLease('j-ready-1', 'worker-a', 8000);
      assert.equal(renewed, true);
      const touchedJobKeys = redis.opsLog
        .flatMap(entry => entry.keys || [entry.key])
        .filter(k => k && k.includes(':job:'));
      assert.ok(touchedJobKeys.every(k => k.endsWith(':job:j-ready-1')));

      // 完成 j-ready-1 并验证按保留期限归档清理
      await store.complete('j-ready-1', 'worker-a');
      const archivedBatches = [];
      const res = await store.archiveTerminalJobs({
        retentionMs: 100,
        nowMs: Date.now() + 60000,
        onArchive: (jobs) => archivedBatches.push(...jobs),
      });
      assert.equal(res.archived, 1);
      assert.deepEqual(res.archivedJobIds, ['j-ready-1']);
      assert.equal(archivedBatches[0].status, 'succeeded');
      assert.equal(await store.get('j-ready-1'), null);
      assert.equal(await store.countActive(), 2);
    });

    it('MysqlJobStore 使用索引+SKIP LOCKED 短事务领取，双 worker 并发竞争无重复领取，且支持终态归档移库', async () => {
      const mock = createRowLockingMysqlJobsMock();
      const storeA = new MysqlJobStore(mock.db, 'mysql-scale');
      const storeB = new MysqlJobStore(mock.db, 'mysql-scale');
      const now = Date.now();
      const oldIso = new Date(now - 2000).toISOString();

      // 插入一条租约尚在有效期内的 running 任务、和两条 queued 任务
      await storeA.enqueue({
        jobId: 'healthy-running',
        runId: 'run-healthy',
        kind: 'run',
        agent: 'w',
        input: 'h',
        threadId: 'th-h',
        status: 'running',
        workerId: 'w-other',
        leaseExpiresAt: new Date(now + 60000).toISOString(),
        attempts: 1,
        maxAttempts: 2,
        retryDelayMs: 50,
        createdAt: oldIso,
        updatedAt: oldIso,
      });
      await storeA.enqueue({
        jobId: 'q1',
        runId: 'run-q1',
        kind: 'run',
        agent: 'w',
        input: '1',
        threadId: 'th-1',
        status: 'queued',
        attempts: 0,
        maxAttempts: 2,
        retryDelayMs: 50,
        createdAt: new Date(now - 500).toISOString(),
        updatedAt: oldIso,
      });
      await storeA.enqueue({
        jobId: 'q2',
        runId: 'run-q2',
        kind: 'run',
        agent: 'w',
        input: '2',
        threadId: 'th-2',
        status: 'queued',
        attempts: 0,
        maxAttempts: 2,
        retryDelayMs: 50,
        createdAt: new Date(now - 400).toISOString(),
        updatedAt: oldIso,
      });

      mock.sqlLog.length = 0;
      const [claimA, claimB] = await Promise.all([
        storeA.claimNext('worker-A', 5000, now),
        storeB.claimNext('worker-B', 5000, now),
      ]);

      const claimedIds = [claimA.claimed?.jobId, claimB.claimed?.jobId].sort();
      assert.deepEqual(claimedIds, ['q1', 'q2']);
      assert.ok(mock.sqlLog.every(s => s.forUpdate && s.skipLocked), 'claimNext 应启用 FOR UPDATE SKIP LOCKED');
      assert.ok(mock.sqlLog.some(s => s.wheres.includes('lease_expires_at_ms:<=') && s.matched === 0), '健康租约 running 行不会被锁定');

      // 完成并归档至 flico_ai_jobs_archive
      await storeA.complete('q1', claimA.claimed.jobId === 'q1' ? 'worker-A' : 'worker-B');
      const arch = await storeA.archiveTerminalJobs({ retentionMs: 0, nowMs: Date.now() + 100 });
      assert.equal(arch.archived, 1);
      assert.equal(await storeA.get('q1'), null);
      assert.equal(mock.archiveTable.size, 1);
    });
  });

  describe('2. 数据库连接隔离、短事务租约锁与乐观并发版本校验', () => {
    it('独立锁连接池将会话锁与 max=1 业务池隔离；DatabaseProvider 支持 lockPool 配置并干净关闭', async () => {
      const bizDb = createBoundedPoolKnex('mysql', 1);
      const lockDb = createBoundedPoolKnex('mysql', 2);
      const mem = new MysqlMemoryStore(bizDb, 'iso-ns', {
        lockConnection: lockDb,
        lockStrategy: 'advisory',
      });

      await mem.runTurn('th-iso', async () => {
        await mem.save({
          threadId: 'th-iso',
          messages: [{ role: 'user', content: 'hi' }],
          updatedAt: Date.now(),
        });
        const loaded = await mem.load('th-iso');
        assert.equal(loaded.messages.length, 1);
      });
      assert.equal(bizDb.stats().activeTx, 0);
      assert.equal(bizDb.stats().checkedOut, 0);
      assert.equal(lockDb.stats().checkedOut, 0);

      // DatabaseProvider 配置 db.lockPool
      const cfg = new ConfigService({
        db: {
          client: 'mysql2',
          connection: { host: '127.0.0.1', user: 'u', database: 'd' },
          pool: { min: 1, max: 5 },
          lockPool: { min: 0, max: 3 },
        },
      });
      const provider = new DatabaseProvider(cfg);
      try {
        const info = provider.getPoolInfo();
        assert.equal(info.hasBusinessPool, true);
        assert.equal(info.hasSeparateLockPool, true);
        assert.equal(info.businessPoolMax, 5);
        assert.equal(info.lockPoolMax, 3);
      } finally {
        await provider.onModuleDestroy();
      }
    });

    it('MySQL / PostgreSQL lease 短事务锁在业务回调期间不占连接，并支持乐观锁 version CAS', async () => {
      const pgDb = createBoundedPoolKnex('postgres', 1);
      const pgStore = new PostgresMemoryStore(pgDb, 'lease-ns', {
        lockStrategy: 'lease',
        lockTtlMs: 250,
        pollIntervalMs: 10,
      });

      let insideStats;
      await pgStore.runTurn('th-lease', async () => {
        insideStats = pgDb.stats();
        await pgStore.save({
          threadId: 'th-lease',
          messages: [{ role: 'user', content: 'first' }],
          updatedAt: Date.now(),
        }, { expectedVersion: 0 });
      });

      // 核心断言：业务执行期间连接与事务均为 0（无连接池耗尽风险）
      assert.equal(insideStats.checkedOut, 0);
      assert.equal(insideStats.activeTx, 0);

      const loaded = await pgStore.load('th-lease');
      assert.equal(loaded.version, 1);

      // 并发旧版本号保存抛出 OptimisticLockError (409)
      await assert.rejects(
        pgStore.save({
          threadId: 'th-lease',
          messages: [{ role: 'user', content: 'stale' }],
          updatedAt: Date.now(),
        }, { expectedVersion: 0 }),
        (err) => err instanceof OptimisticLockError && err.status === 409 && err.actualVersion === 1,
      );

      // 同样验证 MysqlMemoryStore lease 策略与乐观锁
      const myDb = createBoundedPoolKnex('mysql', 1);
      const myStore = new MysqlMemoryStore(myDb, 'lease-my', { lockStrategy: 'lease', lockTtlMs: 250, pollIntervalMs: 10 });
      let myInside;
      await myStore.runTurn('th-my', async () => {
        myInside = myDb.stats();
        await myStore.save({ threadId: 'th-my', messages: [], updatedAt: Date.now() }, { expectedVersion: 0 });
      });
      assert.equal(myInside.checkedOut, 0);
      assert.equal(myInside.activeTx, 0);
      await assert.rejects(
        myStore.save({ threadId: 'th-my', messages: [], updatedAt: Date.now() }, { expectedVersion: 0 }),
        err => err instanceof OptimisticLockError && err.actualVersion === 1,
      );
    });
  });

  describe('3. MCP 动态发现、命名空间/别名冲突解决、重连刷新与超时恢复边界', () => {
    it('支持 namespace/toolAliases/conflictPolicy 消除跨服重名，并在 reconnectServer 与 list_changed 时动态增删改工具', async () => {
      const serverTools = {
        alpha: [
          { name: 'search', description: 'alpha search v1', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
          { name: 'ping_remote', description: 'alpha ping', inputSchema: { type: 'object' } },
        ],
        beta: [
          { name: 'search', description: 'beta search v1', inputSchema: { type: 'object', properties: { term: { type: 'string' } } } },
          { name: 'ping_remote', description: 'beta ping', inputSchema: { type: 'object' } },
          { name: 'obsolete_tool', description: 'to remove', inputSchema: { type: 'object' } },
        ],
      };

      const origConnect = McpClient.prototype.connect;
      const origReconnect = McpClient.prototype.reconnect;
      const origListTools = McpClient.prototype.listTools;
      const origCallTool = McpClient.prototype.callTool;
      const origOnNotification = McpClient.prototype.onNotification;
      const origClose = McpClient.prototype.close;
      const notifListeners = new Map();

      McpClient.prototype.connect = async function () {
        this.status = 'connected';
      };
      McpClient.prototype.reconnect = async function () {
        this.status = 'connected';
        for (const fn of this.reconnectListeners) fn();
      };
      McpClient.prototype.listTools = async function () {
        return [...serverTools[this.getServerName()]];
      };
      McpClient.prototype.callTool = async function (name, input) {
        if (name === 'slow_timeout') {
          await delay(120);
          return { late: true };
        }
        return { server: this.getServerName(), remoteTool: name, input };
      };
      McpClient.prototype.onNotification = function (fn) {
        const name = this.getServerName();
        if (!notifListeners.has(name)) notifListeners.set(name, []);
        notifListeners.get(name).push(fn);
        return () => undefined;
      };
      McpClient.prototype.close = async function () {
        this.status = 'closed';
      };

      try {
        const cfg = new ConfigService({
          ai: {
            mcp: {
              enabled: true,
              servers: [
                { name: 'alpha', url: 'http://127.0.0.1:9101', namespace: true },
                {
                  name: 'beta',
                  url: 'http://127.0.0.1:9102',
                  toolAliases: { search: 'kb_search' },
                  conflictPolicy: 'namespace',
                  approvalTools: ['delete_item'],
                },
              ],
            },
          },
        });
        const registry = new ToolRegistryService({ get: () => undefined });
        const loader = new McpLoader(cfg);
        const mcpReg = new McpRegistryService(loader);
        const loaded = await loader.load();
        mcpReg.registerAll(registry, loaded);

        // 校验命名空间、别名和冲突策略
        assert.ok(registry.get('alpha__search'));
        assert.ok(registry.get('alpha__ping_remote'));
        assert.ok(registry.get('kb_search'));
        assert.equal(registry.get('kb_search').mcpRemoteName, 'search');

        const callA = await registry.get('alpha__search').execute({ q: 'hello' });
        const callB = await registry.get('kb_search').execute({ term: 'world' });
        assert.deepEqual(callA, { server: 'alpha', remoteTool: 'search', input: { q: 'hello' } });
        assert.deepEqual(callB, { server: 'beta', remoteTool: 'search', input: { term: 'world' } });

        // 模拟 beta 新增工具 delete_item、更新 search Schema、下线 obsolete_tool，然后重连刷新
        serverTools.beta = [
          { name: 'search', description: 'beta search v2', inputSchema: { type: 'object', properties: { term: { type: 'string' }, topK: { type: 'number' } } } },
          { name: 'ping_remote', description: 'beta ping', inputSchema: { type: 'object' } },
          { name: 'delete_item', description: 'beta delete', inputSchema: { type: 'object' } },
        ];
        const statusAfterReconnect = await loader.reconnectServer('beta');
        assert.deepEqual(statusAfterReconnect.refreshed.added, ['delete_item']);
        assert.deepEqual(statusAfterReconnect.refreshed.removed, ['obsolete_tool']);
        assert.deepEqual(statusAfterReconnect.refreshed.updated, ['kb_search']);
        assert.equal(registry.get('obsolete_tool'), undefined);
        assert.equal(registry.get('delete_item').approval, 'required');
        assert.equal(registry.get('kb_search').description, 'beta search v2');

        // 模拟 notifications/tools/list_changed 自动触发 alpha 工具更新
        serverTools.alpha.push({ name: 'slow_timeout', description: 'slow', inputSchema: { type: 'object' } });
        for (const fn of notifListeners.get('alpha') || []) {
          fn('notifications/tools/list_changed', {});
        }
        await delay(20);
        assert.ok(registry.get('alpha__slow_timeout'));

        // 工具超时不污染后续正常调用
        const executor = new ExecutorService(
          { get: () => undefined },
          registry,
          new ConfigService({ ai: { tools: { timeoutMs: 40 } } }),
        );
        const timeoutRes = await executor.execute('alpha__slow_timeout', {});
        assert.equal(timeoutRes.error.code, 'TOOL_TIMEOUT');
        const okAfterTimeout = await executor.execute('alpha__ping_remote', {});
        assert.equal(okAfterTimeout.output.server, 'alpha');

        await loader.closeAll();
      } finally {
        McpClient.prototype.connect = origConnect;
        McpClient.prototype.reconnect = origReconnect;
        McpClient.prototype.listTools = origListTools;
        McpClient.prototype.callTool = origCallTool;
        McpClient.prototype.onNotification = origOnNotification;
        McpClient.prototype.close = origClose;
      }
    });
  });

  describe('4. RAG 租户/文档级写入隔离与版本化原子切换', () => {
    it('大规模 rebuild 嵌入期间不阻塞其他文档/租户写入，且自定义驱动优先两阶段先写后删并支持 requireAtomicReplace', async () => {
      const docsDir = join(tmpRoot, 'docs');
      const traceDir = join(tmpRoot, 'trace');
      const { mkdir } = require('node:fs/promises');
      await mkdir(docsDir, { recursive: true });
      await writeFile(join(docsDir, 'seed.md'), 'seed content for rebuild concurrency test', 'utf8');

      let resolveRebuildStarted;
      let unblockRebuildEmbed;
      const rebuildStarted = new Promise(r => { resolveRebuildStarted = r; });

      const cfg = new ConfigService({
        ai: {
          store: { trace: traceDir, vector: join(tmpRoot, 'vec.json') },
          embedding: {
            use: {
              async embed(texts) {
                if (texts.some(t => t.includes('seed content'))) {
                  resolveRebuildStarted();
                  await new Promise(r => { unblockRebuildEmbed = r; });
                }
                return texts.map(() => [1, 0]);
              },
            },
          },
          rag: { mode: 'rag', fixtures: { path: docsDir } },
        },
      });
      const store = new FileVectorStore(join(tmpRoot, 'vec.json'));
      const retriever = new RetrieverService(store, cfg);
      const rebuildPromise = retriever.rebuild();

      // 在 rebuild 阻塞于 embedding 期间，另一租户的文档写入与索引查询应立即完成而不被全库串行阻塞
      await rebuildStarted;
      const upserted = await retriever.upsertDocument(
        { docId: 'tenant-b-live.md', content: 'fast concurrent doc write', persistSource: true },
        { scope: 'tenant-b' },
      );
      assert.equal(upserted.docId, 'tenant-b-live.md');
      const docsDuringRebuild = await retriever.listDocuments();
      assert.ok(docsDuringRebuild.some(d => d.docId === 'tenant-b-live.md'));
      assert.equal(docsDuringRebuild.some(d => d.docId === 'seed.md'), false, 'rebuild 尚未切换时不应露出半成品索引');

      unblockRebuildEmbed();
      const rebuildRes = await rebuildPromise;
      assert.deepEqual(rebuildRes.succeeded, ['seed.md']);
      const docsAfterRebuild = await retriever.listDocuments();
      assert.ok(docsAfterRebuild.some(d => d.docId === 'seed.md'));

      // 校验：自定义不支持原子替换的驱动在 requireAtomicReplace=true 时报错拒绝；
      // 在两阶段 write-before-delete (upsert + deleteChunks) 下写入失败不丢失旧分片
      const customChunks = new Map([
        ['c-old', { id: 'c-old', docId: 'doc-a.md', root: docsDir, text: 'old-version', embedding: [1, 0], meta: {} }],
      ]);
      const customStoreWithDeleteChunks = {
        async upsert() {
          throw new Error('upsert downstream failure');
        },
        async query() { return []; },
        async listChunks(_root, opts = {}) {
          return [...customChunks.values()].filter(c => !opts.docId || c.docId === opts.docId);
        },
        async deleteChunks(_root, ids) {
          for (const id of ids) customChunks.delete(id);
          return ids.length;
        },
      };

      const cfgStrict = new ConfigService({
        ai: {
          embedding: { use: { async embed(t) { return t.map(() => [1, 0]); } } },
          rag: { mode: 'rag', fixtures: { path: docsDir }, requireAtomicReplace: true },
        },
      });
      const strictRetriever = new RetrieverService(customStoreWithDeleteChunks, cfgStrict);
      await assert.rejects(
        strictRetriever.upsertDocument({ docId: 'doc-a.md', content: 'new-version' }),
        /requireAtomicReplace/,
      );

      const cfgSafeStage = new ConfigService({
        ai: {
          embedding: { use: { async embed(t) { return t.map(() => [1, 0]); } } },
          rag: { mode: 'rag', fixtures: { path: docsDir } },
        },
      });
      const stageRetriever = new RetrieverService(customStoreWithDeleteChunks, cfgSafeStage);
      await assert.rejects(
        stageRetriever.upsertDocument({ docId: 'doc-a.md', content: 'new-version' }),
        /upsert downstream failure/,
      );
      assert.equal(customChunks.has('c-old'), true, '写入新版本失败时旧索引片段必须完整保留');
    });

    it('QdrantVectorStore.replaceDocument 先写入新分片再删除旧 point ID，putPoints 失败时不破坏旧索引', async () => {
      const store = new QdrantVectorStore('http://127.0.0.1:6333', 'atomic-q', 2);
      const calls = [];
      let shouldFailPut = false;
      const oldPoint = store.point({ id: 'old-chunk', docId: 'd1', text: 'old', embedding: [1, 0], meta: {} });
      const points = new Map([[oldPoint.id, oldPoint]]);

      store.activeCollection = async () => 'col_v1';
      store.listChunks = async (_root, opts = {}) => {
        if (opts.kind === 'wiki') return [];
        return [{ id: 'old-chunk', docId: 'd1', text: 'old', meta: {} }];
      };
      store.putPoints = async (_alias, pts) => {
        calls.push('putPoints');
        if (shouldFailPut) throw new Error('qdrant put failed');
        for (const p of pts) points.set(p.id, p);
      };
      store.request = async (_method, path, body) => {
        calls.push(`delete:${path}:${(body?.points || []).length}`);
        for (const id of body?.points || []) points.delete(id);
        return { status: 'completed' };
      };

      shouldFailPut = true;
      await assert.rejects(
        store.replaceDocument('root', 'd1', [{ id: 'new-chunk', docId: 'd1', text: 'new', embedding: [1, 0] }]),
        /qdrant put failed/,
      );
      assert.equal(points.has(oldPoint.id), true);
      assert.deepEqual(calls, ['putPoints']);

      calls.length = 0;
      shouldFailPut = false;
      await store.replaceDocument('root', 'd1', [{ id: 'new-chunk', docId: 'd1', text: 'new', embedding: [1, 0] }]);
      assert.equal(calls[0], 'putPoints');
      assert.ok(calls[1].startsWith('delete:'));
      assert.equal(points.has(oldPoint.id), false);
    });
  });

  describe('5. SDK 泛型契约、标准 ExecutionContext、outputSchema 校验与可插拔编排扩展', () => {
    it('defineTool/defineSkill/defineAgent 校验工具出参 Schema 并透传 ExecutionContext，支持可插拔节点与路由扩展', async () => {
      let capturedCtx;
      const typedTool = defineTool({
        name: 'math-double',
        description: 'double input n',
        inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
        outputSchema: { type: 'object', properties: { result: { type: 'number' } }, required: ['result'] },
        async execute(input, ctx) {
          capturedCtx = ctx;
          if (input.n < 0) return { badField: 'oops' };
          return { result: input.n * 2 };
        },
      });
      const typedSkill = defineSkill({
        name: 'greet-skill',
        description: 'greet',
        inputSchema: { type: 'object', properties: { user: { type: 'string' } }, required: ['user'] },
        outputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
        async execute(input) {
          if (input.user === 'bad') return { wrong: 123 };
          return { message: `hi ${input.user}` };
        },
      });

      const tools = new ToolRegistryService({ get: () => undefined });
      tools.register(typedTool);
      const skills = new SkillScannerService({ get: () => undefined });
      const executor = new ExecutorService(skills, tools);

      const perms = { skills: [], tools: ['math-double'] };
      const ok = await executor.execute('math-double', { n: 21 }, {
        runId: 'run-ctx-1',
        agent: 'ext-bot',
        scope: 'tenant-1',
        idempotencyKey: 'idem-ctx-1',
        toolCallId: 'tc-ctx-1',
      }, perms);
      assert.deepEqual(ok.output, { result: 42 });
      assert.equal(capturedCtx.runId, 'run-ctx-1');
      assert.equal(capturedCtx.scope, 'tenant-1');
      assert.equal(capturedCtx.idempotencyKey, 'idem-ctx-1');

      const invalidToolOut = await executor.execute('math-double', { n: -1 }, {}, perms);
      assert.equal(invalidToolOut.error.code, 'INVALID_CAPABILITY_OUTPUT');

      await assert.rejects(
        executor.invokeSkill(typedSkill, { user: 'bad' }),
        err => err instanceof CapabilityOutputInvalid && err.code === 'INVALID_CAPABILITY_OUTPUT',
      );

      // 可插拔编排扩展：入口前置节点 -> 条件短路由跳过模型调用 -> 后置收尾节点
      const customExtension = defineWorkflowExtension({
        name: 'fast-gate',
        entryNode: 'precheck',
        nodes: {
          precheck: async (state) => {
            const lastMsg = state.messages[state.messages.length - 1];
            const text = typeof lastMsg?.content === 'string' ? lastMsg.content : '';
            if (text.includes('CACHE_HIT')) {
              return { custom: { cached: 'hit-from-precheck' }, steps: [{ type: 'plan', node: 'precheck', iteration: 0, output: 'cached', timestamp: new Date().toISOString() }] };
            }
            return { custom: { cached: null } };
          },
          postprocess: async (state) => ({
            finalAnswer: `FAST:${state.custom.cached}`,
            steps: [{ type: 'final', node: 'postprocess', iteration: 1, output: `FAST:${state.custom.cached}`, timestamp: new Date().toISOString() }],
          }),
        },
        routers: {
          precheck: {
            targets: ['postprocess', 'plan'],
            route: state => (state.custom.cached ? 'postprocess' : 'plan'),
          },
        },
        edges: [{ from: 'postprocess', to: '__end__' }],
      });

      const compiled = createAgentGraph({ graphExtension: customExtension });
      const fastOut = await compiled.invoke({ messages: [{ role: 'user', content: 'CACHE_HIT: q1' }] });
      assert.equal(fastOut.finalAnswer, 'FAST:hit-from-precheck');

      // 在真实 LangGraphOrchestratorService 中通过 AgentDefinition.workflow 挂载扩展并运行
      const cfg = new ConfigService({
        ai: {
          runtime: { graphExtensions: { 'fast-gate': customExtension } },
          llm: { default: 'mock', models: { mock: { use: { async chat() { return { output: 'from-llm' }; } } } } },
        },
      });
      const agents = new AgentScannerService(cfg);
      agents.agents.set('ext-agent', defineAgent({
        name: 'ext-agent',
        workflow: 'fast-gate',
        skills: [],
        tools: [],
      }));
      const trace = new TraceService(new FileTraceStore(join(tmpRoot, 'trace-ext')));
      const planner = new LangChainPlannerService(cfg);
      const mem = new FileMemoryStore(join(tmpRoot, 'mem-ext'));
      const orch = new LangGraphOrchestratorService(
        agents,
        skills,
        tools,
        planner,
        executor,
        trace,
        new ThreadService(cfg),
        new CheckpointService(mem),
        new GuardrailService(cfg),
        cfg,
      );
      try {
        const runFast = await orch.run('ext-agent', 'CACHE_HIT: hello');
        assert.equal(runFast.output, 'FAST:hit-from-precheck');
        const runMiss = await orch.run('ext-agent', 'normal query');
        assert.equal(runMiss.output, 'from-llm');
      } finally {
        orch.onModuleDestroy();
      }
    });
  });

  describe('6. 故障注入（子进程 SIGKILL 接管 & 双 Worker 丢租约竞争防重入）', () => {
    it('子进程执行中被 SIGKILL 强杀后，租约过期由 Worker B 自动接管并一次完成', async function () {
      this.timeout(10000);
      const jobFile = join(tmpRoot, 'crash-jobs.json');
      const childScript = join(tmpRoot, 'crash-worker.js');
      const distJobStore = resolve(__dirname, '../../dist/ai/runtime/jobs/job-store.js');

      await writeFile(childScript, [
        `const { FileJobStore } = require(${JSON.stringify(distJobStore)});`,
        'async function main() {',
        `  const store = new FileJobStore(${JSON.stringify(jobFile)});`,
        "  const { claimed } = await store.claimNext('child-worker', 220);",
        '  if (!claimed) process.exit(2);',
        "  process.stdout.write('CLAIMED:' + claimed.jobId + '\\n');",
        '  await new Promise(r => setTimeout(r, 5000));',
        '}',
        'main();',
      ].join('\n'), 'utf8');

      const storeB = new FileJobStore(jobFile);
      await storeB.enqueue({
        jobId: 'kill-me-job',
        runId: 'run-kill-me',
        kind: 'run',
        agent: 'w',
        input: 'payload',
        threadId: 'th-k',
        status: 'queued',
        attempts: 0,
        maxAttempts: 2,
        retryDelayMs: 50,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const child = spawn(process.execPath, [childScript], { stdio: ['ignore', 'pipe', 'pipe'] });
      await new Promise((resolvePromise, rejectPromise) => {
        let buf = '';
        child.stdout.on('data', (d) => {
          buf += d.toString();
          if (buf.includes('CLAIMED:kill-me-job')) resolvePromise();
        });
        child.on('error', rejectPromise);
        child.on('exit', code => {
          if (!buf.includes('CLAIMED:kill-me-job')) rejectPromise(new Error(`child exited early: ${code}`));
        });
      });

      // 真实 SIGKILL 杀掉持有锁和租约的子进程
      child.kill('SIGKILL');
      await new Promise(resolvePromise => child.once('exit', resolvePromise));

      // 等待短租约 (220ms) 过期后由 Worker B 接管并完成
      await delay(260);
      const takeover = await storeB.claimNext('worker-B', 1000);
      assert.ok(takeover.claimed);
      assert.equal(takeover.claimed.jobId, 'kill-me-job');
      assert.equal(takeover.claimed.workerId, 'worker-B');
      assert.equal(takeover.claimed.attempts, 2);
      await storeB.complete('kill-me-job', 'worker-B');
      const finalJob = await storeB.get('kill-me-job');
      assert.equal(finalJob.status, 'succeeded');
    });

    it('Worker A 丢失租约后被 Worker B 接管：A 过期 renewLease 返回 false、过期 complete 不覆盖，且工具账本阻止重复写入', async () => {
      const store = new FileJobStore(join(tmpRoot, 'race-jobs.json'));
      const ledger = new FileToolLedgerStore(join(tmpRoot, 'race-ledger.json'));
      const tools = new ToolRegistryService({ get: () => undefined });
      let externalWrites = 0;
      tools.register(defineTool({
        name: 'charge-once',
        description: 'non-retryable side effect write',
        sideEffect: true,
        retryable: false,
        inputSchema: { type: 'object' },
        async execute() {
          externalWrites++;
          return { charged: true, count: externalWrites };
        },
      }));
      const exec = new ExecutorService({ get: () => undefined }, tools, undefined, undefined, ledger);

      const now = Date.now();
      await store.enqueue({
        jobId: 'lease-race',
        runId: 'run-race',
        kind: 'run',
        agent: 'w',
        input: 'x',
        threadId: 'th-r',
        status: 'queued',
        attempts: 0,
        maxAttempts: 3,
        retryDelayMs: 50,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      });

      // Worker A 领取任务执行第一次写入，然后 GC/卡顿超过租期
      const claimA = await store.claimNext('worker-A', 80, now);
      assert.equal(claimA.claimed.workerId, 'worker-A');
      const perms = { skills: [], tools: ['charge-once'] };
      const resA = await exec.execute('charge-once', {}, { idempotencyKey: 'run-race:charge:1', runId: 'run-race' }, perms);
      assert.equal(resA.output.charged, true);
      assert.equal(externalWrites, 1);

      // 租约过期，Worker B 接管
      const claimB = await store.claimNext('worker-B', 1000, now + 150);
      assert.equal(claimB.claimed.workerId, 'worker-B');
      assert.equal(claimB.claimed.attempts, 2);

      // Worker B 尝试按相同幂等键重放/执行：直接从账本复用 A 的结果，外部写入仍为 1
      const resB = await exec.execute('charge-once', {}, { idempotencyKey: 'run-race:charge:1', runId: 'run-race' }, perms);
      assert.equal(resB.replayed, true);
      assert.equal(externalWrites, 1);

      // A 醒来尝试续租 -> false；A 错误尝试 fail 也被 workerId 校验忽略
      assert.equal(await store.renewLease('lease-race', 'worker-A', 1000), false);
      const staleFail = await store.fail('lease-race', 'worker-A', { code: 'LATE', message: 'late err', retryable: false });
      assert.equal(staleFail.status, 'running');
      assert.equal(staleFail.workerId, 'worker-B');

      // B 正常完成
      await store.complete('lease-race', 'worker-B');
      assert.equal((await store.get('lease-race')).status, 'succeeded');
    });
  });
});

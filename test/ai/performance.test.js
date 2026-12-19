const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { FileJobStore, MysqlJobStore } = require('../../dist/ai/runtime/jobs/job-store');
const { FileTraceStore } = require('../../dist/ai/store/reference/file-trace.store');

describe('1.1.0 storage performance', () => {
  let root;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'agent-perf-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('reads only page bodies after warmup and refreshes changed summaries across instances', async () => {
    const a = new FileTraceStore(root);
    const b = new FileTraceStore(root);
    const run = i => ({ runId: 'r' + i, createdAt: new Date(i).toISOString(), agent: 'a', scope: 'one' });
    for (let i = 0; i < 10; i++) await a.save(run(i));
    const query = { scope: 'one', agents: ['a'], limit: 2, offset: 1 };
    await a.list(query);
    const read = a.readTraceFile.bind(a);
    const files = [];
    a.readTraceFile = file => { files.push(file); return read(file); };
    assert.deepEqual(await a.list(query), [run(8), run(7)]);
    assert.equal(files.length, 2);
    await b.save({ ...run(8), scope: 'two' });
    await b.save({ ...run(7), agent: 'b' });
    assert.deepEqual(await a.list(query), [run(6), run(5)]);
    assert.ok(!files.includes('r1.json'));
  });

  it('migrates v1 during partial archive, keeps dead letters and leaves history untouched on lease renewal', async () => {
    const file = join(root, 'jobs.json');
    const time = new Date(100).toISOString();
    const job = (jobId, status) => ({ jobId, runId: jobId, status, createdAt: time, updatedAt: time,
      attempts: 0, maxAttempts: 2, input: 'large historical body' });
    const jobs = { old: job('old', 'succeeded'), retry: job('retry', 'dead_letter'), keep: job('keep', 'dead_letter') };
    await writeFile(file, JSON.stringify({ version: 1, jobs }));
    const a = new FileJobStore(file);
    const b = new FileJobStore(file);
    const options = { nowMs: 200, retentionMs: 0, deadLetterRetentionMs: 500 };
    await assert.rejects(a.archiveTerminalJobs({ ...options, onArchive() { throw new Error('offline'); } }));
    assert.deepEqual(await b.get('old'), jobs.old);
    assert.deepEqual((await a.archiveTerminalJobs(options)).archivedJobIds, ['old']);
    assert.equal(await b.get('old'), null);
    assert.deepEqual(await b.get('keep'), jobs.keep);
    assert.equal((await readFile(file, 'utf8')).includes('large historical body'), false);
    await b.requeueDeadLetter('retry');
    assert.equal(await a.hasActiveJob('retry'), true);
    const { claimed } = await a.claimNext('worker', 5000);
    const snapshot = async () => JSON.parse(await readFile(file, 'utf8'));
    const before = await snapshot();
    assert.ok(await b.renewLease('retry', 'worker', 5000, claimed.version));
    assert.deepEqual((await snapshot()).history, before.history);
    await a.complete('retry', 'worker', claimed.version);
    assert.equal(await b.hasActiveJob('retry'), false);
    assert.equal((await b.list()).length, 2);
    assert.deepEqual(await b.list({ status: 'dead_letter' }), [jobs.keep]);
  });

  it('pushes scope, ordering, pagination and active lookup into MySQL', async () => {
    const calls = [];
    const db = () => {
      const builder = {};
      for (const key of ['where', 'whereIn', 'whereRaw', 'orderBy', 'limit', 'offset', 'select', 'first']) {
        builder[key] = (...args) => {
          calls.push([key, ...args]);
          if (key === 'select') return [];
          if (key === 'first') return { job_id: 'job' };
          return builder;
        };
      }
      return builder;
    };
    db.raw = async () => {};
    const store = new MysqlJobStore(db);
    await store.list({ status: 'failed', scope: 'Tenant', offset: 5, limit: 2 });
    assert.deepEqual(calls.find(([op]) => op === 'whereRaw')[2], ['Tenant']);
    assert.deepEqual(calls.slice(-5), [['orderBy', 'created_at', 'desc'], ['orderBy', 'job_id', 'desc'],
      ['limit', 2], ['offset', 5], ['select', 'payload']]);
    assert.ok(await store.hasActiveJob('run'));
    assert.equal(calls.at(-3)[1].run_id, 'run');
    assert.deepEqual(calls.at(-1), ['first', 'job_id']);
  });
});

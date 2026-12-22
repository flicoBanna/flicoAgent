const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { LangChainPlannerService } = require('../../dist/ai/runtime/langchain/langchain-planner.service');

const messages = [{ role: 'user', content: 'hello' }];
const model = (output, price) => ({
  use: { chat: async () => ({ output }) },
  pricing: { inputPerMillion: price, outputPerMillion: price },
});
function planner(primary, backup, options = {}) {
  const llm = { default: 'main', models: { main: primary, backup }, fallbacks: backup ? ['backup'] : [], ...options };
  return new LangChainPlannerService({ get: key => key === 'ai' ? { llm } : key === 'ai.llm' ? llm : undefined });
}

describe('Model capacity and routing', () => {
  it('cancels promptly but holds the slot for non-cooperative providers, without opening the circuit', async () => {
    const gate = Promise.withResolvers();
    const p = planner({ maxConcurrent: 1, use: { chat: () => gate.promise } }, model('ok'));
    const controller = new AbortController();
    const first = p.chat(messages, { signal: controller.signal });
    controller.abort();
    await assert.rejects(first, { name: 'AbortError' });
    const events = [];
    assert.equal((await p.chat(messages, { onFallback: e => events.push(e) })).output, 'ok');
    assert.equal(events[0].reason, 'overloaded');
    assert.equal(p.getModelStats()[0].active, 1);
    gate.resolve({ output: 'late' });
    await delay(0);
    assert.equal(p.getModelStats()[0].active, 0);
    assert.equal(p.getModelStats()[0].cancelled, 1);
    assert.equal((await p.chat(messages)).output, 'late');
  });

  it('returns 503 on saturation without fallback and drops stale stream output after timeout', async () => {
    const slow = { maxConcurrent: 1, timeoutMs: 10, use: { async chat() { await delay(60); return { output: 'late' }; } } };
    const p = planner(slow);
    const first = p.chat(messages);
    await assert.rejects(p.chat(messages), e => e.getStatus() === 503);
    await assert.rejects(first);
    const chunks = [];
    const fallback = planner(slow, model('ok'));
    await fallback.chatStream(messages, { onDelta: text => chunks.push(text) });
    await delay(70);
    assert.deepEqual(chunks, ['ok']);
    assert.equal(fallback.getModelStats()[0].failed, 1);
  });
});

describe('Adaptive routing', () => {
  it('selects a cheaper compatible candidate and charges actual usage, respecting explicit models and purpose overrides', async () => {
    const cheap = model('cheap', 1);
    cheap.use.chat = async () => ({ output: 'cheap', usage: { inputTokens: 900, outputTokens: 100, totalTokens: 1000 } });
    const p = planner(model('main', 10), cheap, { routing: { strategy: 'cost', byPurpose: { review: 'ordered' } } });
    const usage = [];
    assert.equal((await p.chat(messages, { onUsage: r => usage.push(r) })).output, 'cheap');
    assert.equal(usage[0].model, 'backup');
    assert.equal(usage[0].cost.totalCost, 0.001);
    assert.equal(p.getModelStats()[0].routed, 1);
    assert.equal((await p.chat(messages, { model: 'main' })).output, 'main');
    assert.equal((await p.chat(messages, { purpose: 'review' })).output, 'main');
    assert.equal((await p.chatStream(messages)).output, 'cheap');
    cheap.capabilities = { toolCalling: false };
    assert.equal((await p.chat(messages, { tools: [{ name: 'calculator' }] })).output, 'main');
  });
  it('does not treat unknown pricing, mixed currencies or an undersized context as a discount', async () => {
    for (const backup of [model('unknown'), { ...model('small', 1), contextWindow: 128 },
      { ...model('foreign'), pricing: { inputPerMillion: 1, outputPerMillion: 1, currency: 'CNY' } }]) {
      const p = planner(model('main', 10), backup, { routing: { strategy: 'cost' } });
      assert.equal((await p.chat(messages)).output, 'main');
    }
  });
  it('uses observed latency from explicit calls for future automatic calls', async () => {
    const slow = model('slow', 2);
    slow.use.chat = async () => { await delay(30); return { output: 'slow' }; };
    const p = planner(slow, model('fast', 1), { routing: { strategy: 'latency' } });
    await p.chat(messages, { model: 'main' });
    await p.chat(messages, { model: 'backup' });
    assert.equal((await p.chat(messages)).output, 'fast');
  });
});

describe('Trace replay', () => {
  it('halts on breakpoints, errors and unknown outcomes, and stops when disposed', async () => {
    const { effectScope } = require('vue');
    const { useRunReplay } = await import('../../app/pages/ai-studio/utils/run-replay.js');
    const steps = [{}, {}, { error: { code: 'ERROR' } }, { outcomeUnknown: true }, {}];
    const scope = effectScope();
    const r = scope.run(() => useRunReplay(steps));
    r.toggleStop(1);
    for (const index of [1, 2, 3, 4]) {
      r.play();
      r.tick();
      assert.equal(r.index.value, index);
      assert.equal(r.playing.value, false);
    }
    r.nextError();
    assert.equal(r.index.value, 2);
    r.seek(-10);
    assert.equal(r.index.value, 0);
    r.play();
    scope.stop();
    assert.equal(r.playing.value, false);
  });
});

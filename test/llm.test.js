import test from 'node:test';
import assert from 'node:assert/strict';
import { createLLMClient } from '../lib/llm.js';
import { loadProviders } from '../lib/llm-providers.js';
import { retryAfterMs } from '../lib/llm-guard.js';

const good = (answer = 'Example AQI, not a live reading.', headers = {}, usage = 100) => Response.json({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answer, followUps: [] }) } }],
  usage: { total_tokens: usage },
}, { headers });
const failure = (status, headers = {}, message = '') => Response.json({ error: { message } }, { status, headers });
const input = { question: 'What is the current AQI?', context: { sourceKind: 'example', aqi: 162 }, summary: 'Earlier constraint', history: [{ role: 'user', content: 'I walk.' }] };
const env = { GROQ_API_KEY: 'synthetic-groq', GEMINI_API_KEY: 'synthetic-gemini', OPENROUTER_API_KEY: 'synthetic-router', OPENROUTER_MODEL: 'example/model:free' };
const providerId = url => url.includes('api.groq.com') ? 'groq' : url.includes('googleapis.com') ? 'gemini' : 'openrouter';

function fixture(overrides = {}) {
  let time = 1000000;
  const client = createLLMClient({ env: { ...env, ...overrides }, clock: () => time, report: () => {} });
  return { ...client, advance: ms => { time += ms; }, now: () => time };
}

test('automatic configuration uses only free-chain providers, exact model IDs, separate keys and configured order', () => {
  const providers = loadProviders(env);
  assert.deepEqual(providers.map(p => [p.id, p.model]), [['groq','openai/gpt-oss-120b'], ['gemini','gemini-flash-lite-latest'], ['openrouter','example/model:free']]);
  assert.deepEqual(providers.map(p => p.key), ['synthetic-groq','synthetic-gemini','synthetic-router']);
  assert.deepEqual(loadProviders({ ...env, LLM_PROVIDER_ORDER: 'gemini,groq,gemini,openai', OPENAI_API_KEY: 'explicit-key', OPENAI_MODEL: 'paid' }).map(p => p.id), ['gemini','groq']);
  assert.deepEqual(loadProviders({ ...env, LLM_PROVIDER: 'gemini' }).map(p => p.id), ['gemini','groq','openrouter']);
  assert.equal(loadProviders({ OPENAI_API_KEY: 'key' }).length, 0);
  assert.equal(loadProviders({ LLM_PROVIDER: 'openai', LLM_API_KEY: 'key', LLM_MODEL: 'explicit-model' })[0].id, 'openai');
  assert.equal(loadProviders({ ...env, LLM_PROVIDER: 'none' }).length, 0);
});

test('Groq primary sends adaptive JSON requests; secondary overrides do not leak across providers', async () => {
  const c = fixture({ LLM_MODEL: 'openai/gpt-oss-120b', GEMINI_MODEL: 'gemini-explicit' });
  const requests = [];
  const fetcher = async (url, options) => {
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-groq');
    requests.push(JSON.parse(options.body));
    return good();
  };
  for (const question of [input.question, 'Explain the plan in detail']) {
    const result = await c.askAssistant({ ...input, question, fetcher });
    assert.equal(result.providerId, 'groq');
    assert.equal(result.model, 'openai/gpt-oss-120b');
  }
  assert.equal(requests.length, 2);
  assert.equal(requests[0].response_format.type, 'json_object');
  assert.ok(requests[1].max_completion_tokens > requests[0].max_completion_tokens);
  assert.equal(requests[0].messages[0].role, 'system');
  assert.equal(requests[0].messages.at(-1).content, input.question);
  assert.match(requests[0].messages[1].content, /Earlier constraint/);
  assert.equal(c.llmInfo.activeProvider, 'Groq');
  assert.doesNotMatch(JSON.stringify(c.llmInfo), /synthetic-/);
});

test('503 triggers failover, opens circuit, preserves messages and primary recovers', async () => {
  const c = fixture();
  let unavailable = true;
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ id: providerId(url), body: JSON.parse(options.body), key: options.headers.Authorization });
    return providerId(url) === 'groq' && unavailable ? failure(503, { 'Retry-After': '90' }) : good();
  };
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'gemini');
  assert.deepEqual(calls.map(x => x.id), ['groq','gemini']);
  assert.deepEqual(calls[0].body.messages, calls[1].body.messages);
  assert.equal(calls[1].key, 'Bearer synthetic-gemini');
  assert.equal(c.llmInfo.activeProvider, 'Gemini (Google AI Studio)');
  c.advance(89999);
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'gemini');
  unavailable = false;
  c.advance(1);
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'groq');
  assert.deepEqual(calls.map(x => x.id), ['groq','gemini','gemini','groq']);
});

test('quota exhaustion honors Retry-After seconds and HTTP dates and falls back to free OpenRouter', async () => {
  const c = fixture();
  const requests = [];
  const fetcher = async (url, options) => {
    const id = providerId(url);
    requests.push(id);
    if (id === 'groq') return failure(429, { 'Retry-After': '120' });
    if (id === 'gemini') return failure(429, { 'Retry-After': new Date(c.now() + 180000).toUTCString() });
    const b = JSON.parse(options.body);
    assert.equal(b.model, 'example/model:free');
    assert.deepEqual(b.provider.max_price, { prompt: 0, completion: 0, request: 0 });
    assert.equal(b.provider.allow_fallbacks, false);
    assert.equal(b.models, undefined);
    return good();
  };
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'openrouter');
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'openrouter');
  assert.deepEqual(requests, ['groq','gemini','openrouter','openrouter']);
  c.advance(120000);
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'openrouter');
  assert.deepEqual(requests.slice(-2), ['groq','openrouter']);
  assert.equal(retryAfterMs('15', c.now()), 15000);
  assert.equal(retryAfterMs(new Date(c.now() + 30000).toUTCString(), c.now()), 30000);
});

test('rejects missing or paid OpenRouter model; no automatic model discovery or paid fallback', async () => {
  for (const model of ['', 'example/model', 'openrouter/auto', 'openrouter/free']) {
    assert.ok(!loadProviders({ ...env, OPENROUTER_MODEL: model }).some(p => p.id === 'openrouter'));
  }
  const c = fixture({ OPENROUTER_MODEL: 'example/paid' });
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push([providerId(url), JSON.parse(options.body).model]);
    return failure(404);
  };
  assert.equal((await c.askAssistant({ ...input, fetcher })).ok, false);
  assert.deepEqual(calls, [['groq','openai/gpt-oss-120b'], ['gemini','gemini-flash-lite-latest']]);
  assert.equal(c.llmInfo.status, 'rules');
  assert.equal(c.llmInfo.activeProvider, null);
  assert.equal((await c.askAssistant({ ...input, fetcher })).ok, false);
  assert.equal(calls.length, 2);
});

test('only explicitly unsupported options retry once; option compatibility is remembered', async () => {
  const c = fixture({ LLM_PROVIDER_ORDER: 'gemini', GEMINI_RPM: '20', LLM_MODEL: 'models/gemini-pinned' });
  const calls = [];
  const fetcher = async (_, options) => {
    const b = JSON.parse(options.body);
    calls.push(b);
    assert.equal(b.model, 'gemini-pinned');
    return calls.length === 1 ? failure(400, {}, 'response_format not supported') : good();
  };
  assert.equal((await c.askAssistant({ ...input, fetcher })).ok, true);
  assert.equal((await c.askAssistant({ ...input, fetcher })).ok, true);
  assert.equal(calls[0].response_format.type, 'json_object');
  assert.equal(calls[1].response_format, undefined);
  assert.equal(calls[2].response_format, undefined);
  const other = fixture({ LLM_PROVIDER_ORDER: 'gemini' });
  let invalid = 0;
  assert.equal((await other.askAssistant({ ...input, fetcher: async () => { invalid++; return failure(400); } })).ok, false);
  assert.equal(invalid, 1);
});

test('per-provider rolling request quotas skip busy provider and resume after reset', async () => {
  const c = fixture({ GROQ_RPM: '1', GROQ_RPD: '2' });
  const calls = [];
  const fetcher = async url => { calls.push(providerId(url)); return good(); };
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'groq');
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'gemini');
  c.advance(60000);
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'groq');
  c.advance(60000);
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'gemini');
  c.advance(86400000);
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'groq');
  assert.deepEqual(calls, ['groq','gemini','groq','gemini','groq']);
});

test('token budgets and Groq quota headers prevent requests until reset', async () => {
  const c = fixture({ GROQ_TPM: '7500' });
  let attempts = 0;
  const fetcher = async url => {
    if (providerId(url) === 'groq') {
      attempts++;
      return good('Answer.', { 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '1m30s' });
    }
    return good();
  };
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'groq');
  c.advance(60000);
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'gemini');
  c.advance(30000);
  assert.equal((await c.askAssistant({ ...input, fetcher })).providerId, 'groq');
  assert.equal(attempts, 2);
  const tiny = fixture({ GROQ_TPM: '1', GEMINI_TPM: '1', OPENROUTER_TPM: '1' });
  assert.equal((await tiny.askAssistant({ ...input, fetcher: async () => assert.fail('Quota should skip network') })).ok, false);
});

test('half-open circuit allows a single recovery probe while other requests fall back', async () => {
  const c = fixture({ LLM_CIRCUIT_COOLDOWN_MS: '1000' });
  await c.askAssistant({ ...input, fetcher: async url => providerId(url) === 'groq' ? failure(503) : good() });
  c.advance(1000);
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const probe = c.askAssistant({ ...input, fetcher: async url => {
    assert.equal(providerId(url), 'groq');
    started();
    await new Promise(resolve => { release = resolve; });
    return good();
  } });
  await ready;
  const parallel = await c.askAssistant({ ...input, fetcher: async url => {
    assert.equal(providerId(url), 'gemini');
    return good();
  } });
  assert.equal(parallel.providerId, 'gemini');
  release();
  assert.equal((await probe).providerId, 'groq');
});

test('malformed and truncated success responses fail over without repeated calls to same provider', async () => {
  const c = fixture();
  const ids = [];
  const result = await c.askAssistant({ ...input, fetcher: async url => {
    const id = providerId(url);
    ids.push(id);
    if (id === 'groq') return Response.json({ choices: [{ message: { content: 'not JSON' } }] });
    if (id === 'gemini') return Response.json({ choices: [{ finish_reason: 'length', message: { content: '{"answer":"partial"}' } }] });
    return good();
  } });
  assert.equal(result.providerId, 'openrouter');
  assert.deepEqual(ids, ['groq','gemini','openrouter']);
});

test('timeout and network failure are bounded and both trigger sequential fallback', async () => {
  const c = fixture({ LLM_PROVIDER_TIMEOUT_MS: '1000' });
  const ids = [];
  const result = await c.askAssistant({ ...input, fetcher: async (url, options) => {
    const id = providerId(url);
    ids.push(id);
    if (id === 'groq') return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    if (id === 'gemini') throw new Error('network unavailable');
    return good();
  } });
  assert.equal(result.providerId, 'openrouter');
  assert.deepEqual(ids, ['groq', 'gemini', 'openrouter']);
});

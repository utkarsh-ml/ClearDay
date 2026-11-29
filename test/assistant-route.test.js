import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

test('in-process ask route preserves scoped summaries, serializes turns and validates requests', async t => {
  const env = { LLM_PROVIDER: '', LLM_PROVIDER_ORDER: 'groq,gemini', GROQ_API_KEY: 'synthetic-groq-key', GROQ_BASE_URL: 'https://groq.mock.example/v1', GEMINI_API_KEY: 'synthetic-test-key', GEMINI_BASE_URL: 'https://mock.example/v1', GEMINI_MODEL: '', GEMINI_RPM: '25', GEMINI_TPM: '100000', OPENROUTER_API_KEY: '', LLM_API_KEY: '', OPENAI_API_KEY: '', ARK_API_KEY: '', LLM_MODEL: '', LLM_BASE_URL: '' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const originalFetch = globalThis.fetch;
  const requests = [];
  let waitForReply;
  let signalStarted;
  let groqCalls = 0;
  let failGemini = false;
  globalThis.fetch = async (url, options) => {
    if (url === 'https://groq.mock.example/v1/chat/completions') {
      groqCalls++;
      return new Response(null, { status: 503, headers: { 'Retry-After': '120' } });
    }
    assert.equal(url, 'https://mock.example/v1/chat/completions');
    if (failGemini) return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    const request = JSON.parse(options.body);
    requests.push(request.messages);
    if (request.messages.at(-1).content === 'Hold this answer') {
      signalStarted();
      await new Promise(resolve => { waitForReply = resolve; });
    }
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"answer":"Grounded example reply.","followUps":["Which actions need no purchase?"]}' } }], usage: { total_tokens: 100 } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { handleRequest } = await import('../server.js');
  async function post(url, body, ip = 'mock-test-ip', method = 'POST') {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: { host: 'localhost' }, socket: { remoteAddress: ip } });
    let status, result;
    const res = { req, writeHead(code) { status = code; }, end(payload) { result = JSON.parse(payload.toString()); } };
    await handleRequest(req, res);
    return { status, body: result };
  }
  const first = await post('/api/plan', { example: true });
  const second = await post('/api/plan', { aqi: 45, city: 'Second plan' });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.notEqual(first.body.token, second.body.token);
  const token = first.body.token;
  for (const question of ['I only walk and have no purifier.', 'Question 2', 'Question 3', 'Question 4', 'Question 5', 'What about that?']) {
    const reply = await post('/api/ask', { token, question });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.source, 'genai');
    assert.equal(reply.body.providerId, 'gemini');
    assert.match(reply.body.label, /Gemini/);
    assert.equal(reply.body.model, 'gemini-flash-lite-latest');
  }
  assert.equal(groqCalls, 1);
  const activeHealth = await post('/api/health', {}, 'mock-test-ip', 'GET');
  assert.equal(activeHealth.body.llm.activeProvider, 'Gemini (Google AI Studio)');
  assert.equal(activeHealth.body.llm.status, 'active');
  assert.doesNotMatch(JSON.stringify(activeHealth.body), /synthetic-/);
  assert.match(requests.at(-1)[1].content, /I only walk and have no purifier/);
  assert.match(requests.at(-1)[1].content, /OLDER CONVERSATION/);
  const separate = await post('/api/ask', { token: second.body.token, question: 'What is the current AQI?' });
  assert.equal(separate.status, 200);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /I only walk/);
  assert.match(separate.body.label, /Manual reading/);

  assert.equal((await post('/api/ask', { token, question: { unexpected: true } })).status, 400);
  assert.equal((await post('/api/ask', { token: 'unknown-token', question: 'What is AQI?' })).status, 410);
  const started = new Promise(resolve => { signalStarted = resolve; });
  const pending = post('/api/ask', { token, question: 'Hold this answer' });
  await started;
  assert.equal((await post('/api/ask', { token, question: 'Overlapping turn' })).status, 409);
  waitForReply();
  assert.equal((await pending).status, 200);
  assert.equal((await post('/api/ask', { token, question: 'Next turn' })).status, 200);
  failGemini = true;
  const fallback = await post('/api/ask', { token, question: 'What is the current AQI?' });
  assert.equal(fallback.body.source, 'rules');
  assert.equal(fallback.body.provider, null);
  const rulesHealth = await post('/api/health', {}, 'mock-test-ip', 'GET');
  assert.equal(rulesHealth.body.llm.status, 'rules');
  assert.equal(rulesHealth.body.llm.activeProvider, null);

  // No provider traffic for invalid/over-limit requests.
  const before = requests.length;
  for (let i = 0; i < 20; i++) assert.equal((await post('/api/ask', { token, question: '' }, 'rate-test-ip')).status, 400);
  assert.equal((await post('/api/ask', { token, question: 'A valid question' }, 'rate-test-ip')).status, 429);
  assert.equal(requests.length, before);
});

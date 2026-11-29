/**
 * Server-only OpenAI-compatible AI client. Routes sequentially through configured
 * providers; the prompt, context and history are identical across attempts.
 */
import { buildAssistantMessages } from './assistant-prompt.js';
import { selectResponsePolicy } from './assistant-policy.js';
import { loadProviders, intSetting } from './llm-providers.js';
import { createProviderGuard, retryAfterMs } from './llm-guard.js';

export function cleanJSON(text) {
  if (typeof text !== 'string') throw new Error('Malformed JSON response from model');
  const s = text.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, '').replace(/\s*\x60\x60\x60$/, '');
  try {
    const value = JSON.parse(s);
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.answer !== 'string' || !value.answer.trim()) throw new Error();
    return { answer: value.answer, followUps: value.followUps };
  } catch {
    throw new Error('Malformed JSON response from model');
  }
}

function requestBody(provider, messages, maxTokens, optional) {
  const body = {
    model: provider.model, messages, temperature: 0.3,
    [provider.id === 'groq' ? 'max_completion_tokens' : 'max_tokens']: maxTokens,
  };
  if (optional) body.response_format = { type: 'json_object' };
  if (provider.id === 'doubao' && provider.thinking === 'disabled') body.thinking = { type: 'disabled' };
  if (optional && (provider.id === 'gemini' || (provider.id === 'groq' && /^openai\/gpt-oss-/.test(provider.model))) &&
      (!provider.thinking || provider.thinking === 'low')) body.reasoning_effort = 'low';
  if (provider.id === 'openrouter') {
    // Never submit a paid route or allow an automatic model fallback.
    // Keep these restrictions even on compatibility retries.
    body.provider = { allow_fallbacks: false, require_parameters: true, max_price: { prompt: 0, completion: 0, request: 0 } };
  }
  return body;
}

async function readErrorMessage(response) {
  try { return String((await response.json())?.error?.message || ''); } catch { return ''; }
}
const unsupportedOptions = message => /response[_ -]?format|reasoning[_ -]?effort|json[_ -]?object/i.test(message) &&
  /unsupported|not supported|does not support|unknown|unrecognized|invalid|not allowed|not available/i.test(message);

// Factory allows deterministic provider and quota tests without using real keys.
export function createLLMClient({ env = process.env, clock = Date.now, fetcher: defaultFetch, report = message => console.warn(message) } = {}) {
  const totalTimeout = intSetting(env.LLM_TIMEOUT_MS, 20000, 2000, 55000);
  const attemptTimeout = intSetting(env.LLM_PROVIDER_TIMEOUT_MS, 7000, 1000, 55000);
  const cooldown = intSetting(env.LLM_CIRCUIT_COOLDOWN_MS, 30000, 1000, 300000);
  const providers = loadProviders(env).map(provider => ({
    ...provider, guard: createProviderGuard(provider, clock, cooldown), optional: true,
  }));
  const primary = providers[0];
  const llmEnabled = providers.length > 0;
  const llmInfo = {
    enabled: llmEnabled,
    provider: primary?.label ?? null, model: primary?.model ?? null, baseUrl: primary?.baseUrl ?? null,
    providerId: primary?.id ?? null, activeProvider: null, status: llmEnabled ? 'configured' : 'rules',
    configuredProviders: providers.map(({ id, label, model }) => ({ id, label, model })),
  };

  function publish(provider) {
    Object.assign(llmInfo, {
      provider: (provider ?? primary)?.label ?? null,
      providerId: (provider ?? primary)?.id ?? null,
      model: (provider ?? primary)?.model ?? null,
      baseUrl: (provider ?? primary)?.baseUrl ?? null,
      activeProvider: provider?.label ?? null, status: provider ? 'active' : 'rules',
    });
  }

  async function complete(messages, { maxTokens, maxChars, fetcher }) {
    if (!llmEnabled) return { ok: false, error: null };
    const deadline = Date.now() + totalTimeout;
    // Approximate input + maximum output tokens, with per-message overhead.
    // Reservations are conservative; provider usage replaces estimates when available.
    const estimated = Math.ceil(Buffer.byteLength(JSON.stringify(messages), 'utf8') / 3) + messages.length * 8 + maxTokens;
    let lastError = 'No configured provider is currently available';
    for (const provider of providers) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const permit = provider.guard.acquire(estimated);
      if (!permit) continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(remaining, attemptTimeout));
      let reservation = permit.record;
      try {
        const send = () => fetcher(provider.baseUrl + '/chat/completions', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + provider.key },
          body: JSON.stringify(requestBody(provider, messages, maxTokens, provider.optional)), signal: controller.signal,
        });
        let response = await send();
        provider.guard.observe(response.headers);
        if (response.status === 400 && provider.optional) {
          const message = await readErrorMessage(response);
          // A plain 400 is not a reason to duplicate a request. Retry only unsupported options,
          // and remember the compatibility result for subsequent requests.
          if (unsupportedOptions(message) && !controller.signal.aborted && Date.now() < deadline) {
            provider.optional = false;
            const retry = provider.guard.retry(permit, estimated);
            if (retry) {
              reservation = retry;
              response = await send();
              provider.guard.observe(response.headers);
            }
          }
        }
        if (!response.ok) {
          lastError = 'HTTP ' + response.status;
          provider.guard.fail({ status: response.status, retryAfter: retryAfterMs(response.headers.get('retry-after'), clock()) });
          report('[llm] ' + provider.id + ': ' + lastError + '; trying next available provider');
          continue;
        }
        const data = await response.json();
        if (data?.error) {
          const status = Number(data.error.code);
          lastError = 'Provider returned an error';
          provider.guard.fail({ status, retryAfter: retryAfterMs(response.headers.get('retry-after'), clock()) });
          continue;
        }
        const choice = data?.choices?.[0];
        if (choice?.finish_reason && choice.finish_reason !== 'stop') throw new Error('Incomplete completion');
        const parsed = cleanJSON(choice?.message?.content);
        if (parsed.answer.length > maxChars) throw new Error('Oversized response');
        const usage = data?.usage?.total_tokens;
        provider.guard.success({ ...permit, record: reservation }, usage);
        publish(provider);
        return { ok: true, data: parsed, model: provider.model, provider: provider.label, providerId: provider.id };
      } catch {
        lastError = controller.signal.aborted ? 'Provider timed out' : 'Provider request or response failed';
        provider.guard.fail();
        report('[llm] ' + provider.id + ': ' + lastError + '; trying next available provider');
      } finally {
        clearTimeout(timer);
        provider.guard.release();
      }
    }
    publish(null);
    return { ok: false, error: lastError };
  }

  async function askAssistant({ question, context, history = [], summary = '', policy, fetcher = defaultFetch || fetch }) {
    const safeHistory = Array.isArray(history)
      ? history.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .slice(-8).map(m => ({ role: m.role, content: m.content.trim().slice(0, 1400) }))
      : [];
    const selected = policy || selectResponsePolicy(question, safeHistory);
    return complete(buildAssistantMessages({ question, context, history: safeHistory, summary, policy: selected }), {
      maxTokens: selected.maxTokens, maxChars: selected.maxChars, fetcher,
    });
  }

  return { llmEnabled, llmInfo, askAssistant };
}

const defaultClient = createLLMClient();
export const { llmEnabled, llmInfo, askAssistant } = defaultClient;

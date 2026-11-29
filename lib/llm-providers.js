// Server-only provider configuration. Automatic routing never includes legacy paid providers.
const FREE_ORDER = ['groq', 'gemini', 'openrouter'];
const SPECS = {
  groq: { label: 'Groq', url: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', limits: [25, 900, 7500, 180000, 2] },
  gemini: { label: 'Gemini (Google AI Studio)', url: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-flash-lite-latest', limits: [5, 50, 40000, 200000, 2] },
  openrouter: { label: 'OpenRouter', url: 'https://openrouter.ai/api/v1', model: '', limits: [15, 45, 40000, 200000, 1] },
  doubao: { label: 'Doubao (Volcengine Ark)', url: 'https://ark.cn-beijing.volces.com/api/v3', model: '', limits: [10, 100, 20000, 200000, 1] },
  openai: { label: 'OpenAI-compatible', url: 'https://api.openai.com/v1', model: '', limits: [10, 100, 20000, 200000, 1] },
};

const PREFIX = { groq: 'GROQ', gemini: 'GEMINI', openrouter: 'OPENROUTER', doubao: 'ARK', openai: 'OPENAI' };
const read = (env, name) => String(env[name] ?? '').trim();
export function intSetting(value, fallback, min, max) {
  const n = Number(value);
  return value !== '' && value != null && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

export function loadProviders(env = process.env) {
  const selection = read(env, 'LLM_PROVIDER').toLowerCase();
  const explicitOrder = read(env, 'LLM_PROVIDER_ORDER').toLowerCase();
  const order = explicitOrder ? explicitOrder.split(',').map(id => id.trim())
    : selection && selection !== 'auto' && selection !== 'none'
      ? [...(FREE_ORDER.includes(selection) ? [selection, ...FREE_ORDER] : [selection])]
      : selection === 'none' ? [] : FREE_ORDER;
  const ids = [...new Set(order)].filter(id => Object.hasOwn(SPECS, id) &&
    (FREE_ORDER.includes(id) || (id === selection && !explicitOrder)));
  // Generic overrides only target the explicitly selected/first configured provider,
  // never the secondary endpoints. Generic credentials require an explicit provider.
  const sharedKey = read(env, 'LLM_API_KEY');
  const keyFor = id => read(env, `${PREFIX[id]}_API_KEY`) || (id === selection ? sharedKey : '');
  const primary = ids.find(id => keyFor(id));
  return ids.flatMap(id => {
    const spec = SPECS[id], prefix = PREFIX[id], key = keyFor(id);
    if (!key) return [];
    const configuredModel = (id === primary ? read(env, 'LLM_MODEL') : '') || read(env, `${prefix}_MODEL`) || spec.model;
    const model = id === 'gemini' ? configuredModel.replace(/^models\//, '') : configuredModel;
    // OpenRouter's free model variants are explicit; reject paid slugs and auto routers.
    if (!model || (id === 'openrouter' && !/^[\w.-]+\/[\w.-]+:free$/i.test(model))) return [];
    const base = ((id === primary ? read(env, 'LLM_BASE_URL') : '') || read(env, `${prefix}_BASE_URL`) || spec.url).replace(/\/+$/, '');
    let parsed;
    try { parsed = new URL(base); } catch { return []; }
    // Allow localhost HTTP for local mock/custom endpoints; no credentials/query in URLs.
    if (parsed.username || parsed.password || parsed.search || parsed.hash ||
        (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)))) return [];
    const [rpm, rpd, tpm, tpd, concurrency] = spec.limits;
    return [{ id, label: spec.label, key, model, baseUrl: base, thinking: read(env, 'LLM_THINKING').toLowerCase(),
      limits: {
        rpm: intSetting(read(env, `${prefix}_RPM`), rpm, 1, 10000),
        rpd: intSetting(read(env, `${prefix}_RPD`), rpd, 1, 10000),
        tpm: intSetting(read(env, `${prefix}_TPM`), tpm, 1, 10000000),
        tpd: intSetting(read(env, `${prefix}_TPD`), tpd, 1, 100000000),
        concurrency: intSetting(read(env, `${prefix}_CONCURRENCY`), concurrency, 1, 10),
      },
    }];
  });
}

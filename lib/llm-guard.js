// Per-process, per-provider rolling quota budgets and a half-open circuit breaker.
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export function retryAfterMs(value, now = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const delay = Number(value) * 1000;
    return Number.isFinite(delay) ? delay : null;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function durationMs(value) {
  if (typeof value !== 'string' || !/^(?:\d+(?:\.\d+)?(?:ms|d|h|m|s))+$/.test(value)) return null;
  const units = { d: DAY, h: 3600000, m: MINUTE, s: 1000, ms: 1 };
  let total = 0;
  for (const match of value.matchAll(/(\d+(?:\.\d+)?)(ms|d|h|m|s)/g)) total += Number(match[1]) * units[match[2]];
  return Number.isFinite(total) ? total : null;
}

export function createProviderGuard(config, clock = Date.now, cooldownMs = 30_000) {
  let attempts = [], failures = 0, openUntil = 0, active = 0, epoch = 0, disabled = false;
  const upstream = { requests: null, tokens: null };
  const { limits } = config;
  function prune(now) { attempts = attempts.filter(record => now - record.at < DAY); }

  function reserve(tokens) {
    const now = clock();
    prune(now);
    const recent = attempts.filter(record => now - record.at < MINUTE);
    if (attempts.length >= limits.rpd || recent.length >= limits.rpm ||
        attempts.reduce((sum, r) => sum + r.tokens, 0) + tokens > limits.tpd ||
        recent.reduce((sum, r) => sum + r.tokens, 0) + tokens > limits.tpm) return null;
    for (const [type, cost] of [['requests', 1], ['tokens', tokens]]) {
      const quota = upstream[type];
      if (quota && quota.until > now && quota.remaining < cost) return null;
    }
    for (const [type, cost] of [['requests', 1], ['tokens', tokens]]) {
      if (upstream[type]?.until > now) upstream[type].remaining -= cost;
    }
    const record = { at: now, tokens };
    attempts.push(record);
    return record;
  }

  function acquire(tokens) {
    const now = clock();
    if (disabled || now < openUntil || active >= limits.concurrency || (openUntil && active > 0)) return null;
    const record = reserve(tokens);
    if (!record) return null;
    active++;
    return { epoch, record, probe: Boolean(openUntil) };
  }

  function observe(headers) {
    if (config.id !== 'groq') return;
    const now = clock();
    // Groq's requests header is RPD, tokens header is TPM.
    for (const type of ['requests', 'tokens']) {
      const raw = headers.get(`x-ratelimit-remaining-${type}`);
      if (raw === null || !/^\d+$/.test(raw.trim())) continue;
      const remaining = Number(raw);
      const delay = durationMs(headers.get(`x-ratelimit-reset-${type}`)) ?? (type === 'requests' ? DAY : MINUTE);
      // In-flight responses can arrive out of order. Be conservative until reset.
      const prior = upstream[type];
      upstream[type] = { remaining: prior && prior.until > now ? Math.min(prior.remaining, remaining) : remaining, until: Math.max(now + delay, prior?.until > now ? prior.until : 0) };
    }
  }

  function success(permit, usage) {
    if (Number.isFinite(usage) && usage >= 0) permit.record.tokens = Math.ceil(usage);
    if (permit.epoch === epoch) { failures = 0; openUntil = 0; }
  }

  function fail({ status, retryAfter = null } = {}) {
    epoch++;
    failures++;
    if ([401, 402, 403, 404].includes(status)) { disabled = true; return; }
    const delay = status === 429 ? (retryAfter ?? MINUTE)
      : Math.min(5 * MINUTE, cooldownMs * 2 ** Math.min(failures - 1, 4));
    openUntil = Math.max(openUntil, clock() + Math.max(1000, delay, retryAfter ?? 0));
  }

  return { acquire, retry(permit, tokens) { return permit.epoch === epoch && !disabled ? reserve(tokens) : null; }, observe, success, fail, release() { active--; } };
}

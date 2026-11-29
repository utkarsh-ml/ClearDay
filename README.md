# ClearDay

A light, sourced day-planning dashboard built around one winter-morning question: **“Given the air outside, what should we change about our day?”**

ClearDay combines a local air-quality reading, a small household profile and sourced guidance into morning, midday and evening actions. It also includes a **Questions & doubts** AI area, an interactive tailpipe-CO₂ calculator, a no-cost filter and a one-page printable community plan.

No build step or dependency install. Node.js 18+ only.

## Run

```bash
cd clearday
npm start        # http://127.0.0.1:4000 (unless PORT is set)
npm run dev      # restart on file changes
npm test         # automated checks, including local HTTP integration tests
```

## How it works

- **Reading:** search a city (Open-Meteo/CAMS modeled estimate), enter your own US AQI (labelled *manual reading*), or load the fixed AQI 162 *example scenario*. Each state is labelled in the air card with source and local time. Failed lookups offer Retry and manual entry.
- **Preferences:** planning as a household or community group, people at home and sensitivities, usual transport, and indoor filtration. Saved automatically in `localStorage`.
- **Plan:** morning / midday / evening cards. Each card states *what* to do, *why* it helps, whether it reduces personal exposure or emissions, whether it needs equipment, and its source.
- **Questions & doubts:** ask a question or share a doubt. Answers are grounded in the selected city, AQI, preferences and sourced guidance. With no working API key they are visibly labelled **Rules-based answer — AI model unavailable**.
- **Calculator:** round-trip km × trips replaced per week × 52 × 0.192 kg CO₂/km (DEFRA average petrol car). Zero trips gives zero avoided CO₂. No AQI or health outcome is predicted.
- **Print:** pick three actions and print a one-page sheet with city, AQI source/time and those actions only — no profile or chat data.

## Optional questions & doubts API

Copy the example settings into your existing .env file (do not overwrite existing keys). Never commit .env. On Render, set the same settings in the service's backend environment variables and redeploy. The frontend receives provider/model names only, never keys.

### Primary: Groq; secondary: Gemini; optional: OpenRouter

```env
LLM_PROVIDER_ORDER=groq,gemini,openrouter
GROQ_API_KEY=your_authorized_groq_key
GROQ_MODEL=openai/gpt-oss-120b
GEMINI_API_KEY=your_existing_gemini_key
GEMINI_MODEL=gemini-flash-lite-latest
# Optional: uncomment and set a specific currently available :free model ID
# OPENROUTER_API_KEY=
# OPENROUTER_MODEL=
```

The default order above applies even without LLM_PROVIDER_ORDER. Missing keys are skipped automatically. The Groq endpoint defaults to https://api.groq.com/openai/v1, Gemini to https://generativelanguage.googleapis.com/v1beta/openai, and OpenRouter to https://openrouter.ai/api/v1.

- LLM_PROVIDER_ORDER is an explicit comma-separated list of the three free-chain providers. It overrides LLM_PROVIDER. For a single-provider setup, list only that provider.
- Without LLM_PROVIDER_ORDER, LLM_PROVIDER can prioritize one of the three providers or be set to none to disable AI. Explicit legacy OpenAI-compatible and Doubao modes remain supported as single-provider opt-ins, with an explicit model.
- GROQ_MODEL, GEMINI_MODEL and OPENROUTER_MODEL select models individually. Legacy LLM_MODEL and LLM_BASE_URL override the first configured provider only; prefer provider-specific settings with failover. Provider-specific BASE_URL overrides are also supported.
- OpenRouter requires a configured model ID ending in :free, for example the exact ID shown in its free models catalog. Paid IDs and automatic model routers are excluded. Requests carry a zero-price cap and no model fallback list.
- ClearDay never discovers or switches to a different model automatically. Use authorized free-tier credentials; Groq and Gemini account billing and model availability are controlled by their services, not ClearDay. A billing-enabled account may incur charges. Keep account-level spending disabled or limited if you require free-only usage.

### Failover and quota protection

The request router tries each available provider sequentially, then returns the existing labeled rules-based answer if none succeeds. HTTP 429, service failures, network errors, timeouts and invalid completions trigger provider-specific cooldowns. Retry-After seconds and HTTP dates are honored. A half-open circuit permits only one recovery request after cooldown; successful recovery restores primary priority. Authentication, billing and model-not-found errors disable that provider until process restart/redeploy. A single compatibility retry is allowed only when a 400 error explicitly reports unsupported JSON/reasoning options, and the resulting compatibility setting is remembered.

Default local admission limits (not guarantees of provider account quotas):

| Provider | RPM | RPD | Estimated TPM | Estimated TPD | Concurrent requests |
|---|---:|---:|---:|---:|---:|
| Groq | 25 | 900 | 7500 | 180000 | 2 |
| Gemini | 5 | 50 | 40000 | 200000 | 2 |
| OpenRouter | 15 | 45 | 40000 | 200000 | 1 |

Set GROQ_, GEMINI_ or OPENROUTER_ followed by RPM, RPD, TPM, TPD or CONCURRENCY to tune these limits against your authorized account's limits. The token budget is an estimate before sending, reconciled with reported total usage where available; provider limits remain authoritative. Groq's remaining-request/token headers and reset durations further restrict admission. Quota windows and circuit state are in memory per server process; a restart resets local counts, and separate instances do not share a quota ledger.

LLM_TIMEOUT_MS=20000 controls the total request deadline; LLM_PROVIDER_TIMEOUT_MS=7000 caps each provider attempt (including any compatibility retry); LLM_CIRCUIT_COOLDOWN_MS=30000 sets the initial transient-failure cooldown. Rate-limit cooldowns are never shortened below a valid Retry-After. The router does not wait for quotas to reset or send parallel requests for one question.

Provider/model labels reflect the actual successful answer, or rules-based mode when none succeeds. The health endpoint distinguishes a configured provider from the last successful answering provider. Failover may send the same question, plan context and conversation history to each attempted service; only configure providers whose data handling terms are appropriate for your application. Do not include unnecessary private information in the chat.
### AI guide: Phase 1

- Intent-aware response modes set adaptive token budgets for direct answers, explanations, daily plans, forecasts, comparisons, calculations and detailed requests.
- The guide uses server-held plan data and distinguishes manual/example readings, modeled snapshots and future modeled forecasts. At answer time, expired or stale forecast values are excluded. The guide cannot independently look up other cities or refresh a reading yet.
- Prompts request English, Hindi or Roman-script Hinglish based on the question and conversational language. If the model is unavailable, localized fallback messages are used where available; existing sourced action details remain in English.
- Each plan token retains four recent question/answer pairs and a bounded extractive summary of up to eight older pairs. This is in-memory only and expires with the existing two-hour plan store; generating a new plan starts a new conversation. Older answers are marked unverified in summaries. There are no extra model calls for summarization.
- Responses must contain a valid JSON answer string; malformed, truncated or oversized answers fall back to the existing rules. Follow-up suggestions are deduplicated and filtered. The source label records the plan's data provenance and successful model ID is returned separately.
- Provider configuration alone does not guarantee the model is reachable. `/api/health` reports configured providers and the most recent answer mode; actual responses report the provider and model used.

Phase 1 does not add tool calling, web search, persistent memory, or a new knowledge base. Existing guidance is reused; prompt grounding reduces but cannot guarantee elimination of model hallucinations. Mocked tests do not verify a live provider account.

### Legacy explicit opt-in: Doubao (Volcengine Ark)

```env
LLM_PROVIDER=doubao
ARK_API_KEY=your_ark_key
ARK_MODEL=doubao-seed-2-1-pro-260915
ARK_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
LLM_THINKING=disabled
```

Use the exact model ID or `ep-…` endpoint ID enabled in your Ark account. The OpenAI-compatible route is `POST {ARK_BASE_URL}/chat/completions`. `LLM_THINKING=disabled` keeps short answers from being truncated by deep-thinking models.

### Legacy explicit opt-in: OpenAI or any compatible endpoint

```env
LLM_PROVIDER=openai
LLM_API_KEY=your_key
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=gpt-4o-mini
```

Legacy providers require an explicit LLM_PROVIDER and model and are not part of automatic free-chain routing. Omit LLM_PROVIDER_ORDER to use legacy mode. If the selected API fails, rules-based answers take over.

## Files

```
server.js              routes, manual/example input, shared calculator asset
lib/env.js             optional .env loader
lib/aqi.js             geocoding, modeled AQI, manual + example readings
lib/impact.js          exposure model, actions, overlap-safe simulation (reused)
lib/dayplan.js         time blocks, exposure/emission labels, no-cost metadata, personas
lib/llm.js             sequential provider router and JSON request handling
lib/llm-providers.js   provider configuration and free-mode safeguards
lib/llm-guard.js       provider quota budgets and circuit breakers
lib/assistant-policy.js intent, language, length budgets and follow-up suggestions
lib/assistant-prompt.js grounded guide prompt and message assembly
lib/conversation.js    bounded in-memory conversation summary
lib/plan.js            plan orchestration + grounded rules-based answers
lib/calc.js            shared tailpipe CO₂ calculator (server + browser)
lib/sources.js         sourced guidance references
public/                dashboard UI, local winter-city SVG backdrop
test/                  model, persona, API and asset checks
```

## Caveats

Modeled AQI is not a regulatory monitor; manual readings are user-supplied. Planning guidance only — not medical advice. Follow local health advisories during air-quality emergencies.

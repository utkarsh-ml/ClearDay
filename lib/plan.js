import { llmEnabled, llmInfo, askAssistant } from './llm.js';
import { buildDayPlan } from './dayplan.js';
import { selectResponsePolicy, followUpQuestions } from './assistant-policy.js';
import { findBestWindow } from './aqi.js';

/** Build the personalised day plan. All numbers come from the transparent model. */
export async function createPlan(rawProfile, air) {
  const plan = buildDayPlan(rawProfile, air);
  plan.meta.llmAvailable = llmEnabled;
  plan.meta.llmProvider = llmInfo.provider;
  plan.meta.llmModel = llmInfo.model;
  plan.meta.llmStatus = llmInfo.status;
  return plan;
}

// A plan is a snapshot, not a live lookup. Do not offer elapsed or stale forecasts.
export function currentGuideContext(planResult, now = Date.now()) {
  const context = planResult.guideContext;
  const modeled = context.sourceKind === 'modeled';
  const age = now - Date.parse(context.asOf);
  const stale = Boolean(context.stale || (modeled && (!Number.isFinite(age) || age >= 2 * 3600000)));
  const forecast = modeled && !stale ? context.forecast.filter(point => Date.parse(point.time) > now) : [];
  let bestWindow = null;
  if (forecast.length > 1 && context.timezone) {
    const formatter = new Intl.DateTimeFormat('en-GB', { timeZone: context.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const rows = forecast.map(point => ({ time: formatter.format(new Date(point.time)), pm25: point.pm25, aqi: point.usAqi, timestamp: point.time }));
    const window = findBestWindow(rows);
    if (window) {
      const start = rows.findIndex(row => row.time === window.start);
      if (start >= 0 && rows[start + 1]?.time === window.end && Date.parse(rows[start + 1].timestamp) - Date.parse(rows[start].timestamp) === 3600000) {
        bestWindow = { ...window, startAt: rows[start].timestamp, endAt: rows[start + 1].timestamp };
      }
    }
  }
  // A stored action can embed the original forecast window; use only the rechecked window above.
  const plan = context.plan.filter(action => action.id !== 'exercise-timing').map(action => action.id === 'vent-timing'
    ? { ...action, detail: 'Check the available forecast and local advisories before ventilating; do not assume an earlier suggested hour is still suitable.' }
    : action);
  return {
    ...context, stale, forecast, plan,
    forecastAvailable: forecast.length > 0,
    bestWindow,
    questionTime: new Date(now).toISOString(),
  };
}

function readingQualifier(context) {
  if (context.sourceKind === 'example') return 'Example scenario, not live data';
  if (context.sourceKind === 'manual') return 'Manual reading, not independently verified';
  if (context.stale) return 'Old/cached modeled snapshot; refresh for newer data';
  if (context.sourceKind === 'modeled') return 'Modeled snapshot, not a regulatory measurement';
  return 'Plan snapshot';
}

function rulesAnswer(question, planResult, policy, context) {
  const q = String(question || '').toLowerCase();
  const { air, profile, dayPlan, library } = planResult;
  const all = Object.values(dayPlan).flat();
  const find = ids => all.find(a => ids.includes(a.id)) || library.find(a => ids.includes(a.id));
  const sourceLine = a => a?.source ? ` Source: ${a.source}.` : '';
  const label = `Rules-based answer - AI model unavailable · ${readingQualifier(context)}`;
  const followUps = followUpQuestions({ question, policy, context });
  const header = `${air.city}: US AQI ${air.aqi} (${air.advisory?.label}) from ${air.sourceText}, ${context.asOf || `entry time ${air.localTime}`} (${readingQualifier(context)}).`;
  const localized = (en, hi, mix) => ({ English: en, Hindi: hi, Hinglish: mix }[policy.language] || en);
  const reply = answer => ({ answer, followUps, source: 'rules', label, provider: null, providerId: null, model: null });

  if (policy.mode === 'forecast' && /forecast|tomorrow|next|later|best time|\bkal\b|\bkab\b|कल|पूर्वानुमान/iu.test(question)) {
    const availability = context.forecastAvailable
      ? localized('The plan contains future modeled hourly values. Check the forecast panel for the requested local date and time. Predictions are not measurements.', 'योजना में भविष्य के अनुमानित घंटे हैं। मांगी गई तारीख और समय के लिए पूर्वानुमान पैनल देखें। ये माप नहीं हैं।', 'Plan mein future modeled hourly values hain. Requested date aur time ke liye forecast panel dekhein; yeh measurements nahi hain.')
      : localized('No reliable forecast is available for this reading. I cannot predict the AQI or the best hour. Refresh the city reading to check for a forecast.', 'इस रीडिंग के लिए विश्वसनीय पूर्वानुमान उपलब्ध नहीं है। AQI या सबसे अच्छा समय नहीं बता सकता। शहर की रीडिंग रीफ्रेश करें।', 'Is reading ke liye reliable forecast nahi hai. AQI ya best hour predict nahi kar sakta. City reading refresh karein.');
    return reply(`${header}\n${availability}`);
  }
  if (policy.mode === 'comparison') {
    const yesterday = /yesterday|previous day|pichle|बीते/iu.test(question) && !/\b(?:vs|versus)\b/iu.test(question);
    if (yesterday && Number.isFinite(context.previousDayUsAqi)) {
      return reply(`${header}\n${localized('Previous-day modeled US AQI', 'पिछले दिन का अनुमानित US AQI', 'Previous day ka modeled US AQI')}: ${context.previousDayUsAqi} (${context.previousDayAsOf}).`);
    }
    return reply(`${header}\n${localized('I need comparable readings on the same AQI scale for the requested city or date. The selected plan does not contain those data.', 'तुलना के लिए उसी AQI मानक पर मांगे गए शहर या तारीख की रीडिंग चाहिए। इस योजना में वे उपलब्ध नहीं हैं।', 'Comparison ke liye same AQI scale par requested city ya date ki readings chahiye. Is plan mein woh data nahi hai.')}`);
  }
  if (policy.mode === 'direct' && /dominant|pollutant contributes|मुख्य प्रदूषक|kaunsa pollutant|kaun sa pollutant/iu.test(question)) {
    return reply(`${header}\n${context.dominant ? `${localized('Dominant modeled US AQI pollutant', 'प्रमुख अनुमानित US AQI प्रदूषक', 'Dominant modeled US AQI pollutant')}: ${context.dominant}.` : localized('The dominant pollutant is not available for this reading.', 'इस रीडिंग के लिए प्रमुख प्रदूषक उपलब्ध नहीं है।', 'Is reading ka dominant pollutant available nahi hai.')}`);
  }
  if (policy.mode === 'direct' && /\baqi\b|वायु गुणवत्ता/iu.test(question)) return reply(header);
  if (policy.mode === 'calculation') {
    return reply(`${localized('Use the CO2 calculator with your actual round-trip distance in km and weekly car trips replaced.', 'CO2 कैलकुलेटर में आने-जाने की कुल दूरी (km) और प्रति सप्ताह बदली गई कार यात्राएं भरें।', 'CO2 calculator mein actual round-trip distance (km) aur weekly replaced car trips enter karein.')}\n${context.co2Calculator.assumptions.join('\n')}\nSource: UK DEFRA greenhouse gas conversion factors.`);
  }

  let action = null;
  if (/(free|no cost|cheap|afford|buy|money|bina|paise|बिना खर्च)/iu.test(q)) {
    action = all.find(a => a.cost === 'free') || library.find(a => a.cost === 'free');
  } else if (/(walk|school|purifier|no filter|no filtration|child|kid|स्कूल|पैदल)/iu.test(q)) {
    action = find(['school-route', 'clean-room', 'school-air-alert', 'mask']);
  } else if (/(drive|car|commut|traffic|bus|metro)/.test(q)) {
    action = find(['recirculate', 'one-trip-transit', 'transit-swap', 'no-idling']);
  } else if (/(community|school group|organis|neighbour|street|share)/.test(q)) {
    action = find(['community-alert', 'no-burn-pledge', 'carpool-rota', 'community-carpool']);
  } else if (/(window|vent|air out|fresh air|khidki|खिड़की)/iu.test(q)) {
    action = find(['vent-timing', 'clean-room']);
  } else if (/(cook|stove|kitchen|smoke)/.test(q)) {
    action = find(['range-hood', 'clean-cooking', 'no-indoor-burning']);
  }

  if (!action) {
    const first = all[0];
    return reply(`${header}\n${localized('The rules-based guide can explain these plan actions:', 'नियम-आधारित गाइड योजना के इन उपायों को समझा सकती है (मूल अंग्रेज़ी शीर्षक):', 'Rules-based guide in plan actions ko explain kar sakti hai (original English titles):')} ${all.slice(0, 3).map(a => a.what).join('; ')}. ${localized('Which action would you like to discuss?', 'किस उपाय पर बात करें?', 'Kis action ke baare mein baat karein?')}${sourceLine(first)}`);
  }

  const noPurchase = action.noCost ? ' This option needs no equipment purchase; some running costs may still apply.' : '';
  const profileNote = profile.transport === 'walk' && profile.filtration === 'none'
    ? ' That matches your walking routine and no filtration at home.'
    : profile.mode === 'community'
      ? ' That is framed for a school or residents group.'
      : profile.transport === 'car'
        ? ' That is framed for your driving routine.' : '';
  const detail = action.id === 'vent-timing'
    ? 'Check the available forecast and local advisories before ventilating; do not assume an earlier suggested hour is still suitable.'
    : action.detail;
  return reply(`${header}\n${localized('', 'योजना का मूल अंग्रेज़ी सुझाव: ', 'Plan ka original English suggestion: ')}${action.what}: ${detail}${profileNote}${noPurchase}${sourceLine(action)}`);
}

/** Grounded conversational answer, clearly labelled when the model is unavailable. */
export async function answerQuestion(question, planResult, history = [], summary = '', { assistant = askAssistant, enabled = llmEnabled, now = Date.now() } = {}) {
  const context = currentGuideContext(planResult, now);
  const policy = selectResponsePolicy(question, history);
  if (!enabled) return rulesAnswer(question, planResult, policy, context);

  const res = await assistant({ question, context, history, summary, policy });
  const generated = res?.ok ? res.data : null;
  if (!generated || typeof generated.answer !== 'string' || !generated.answer.trim() || generated.answer.length > policy.maxChars) {
    return rulesAnswer(question, planResult, policy, context);
  }
  const provider = res.provider || llmInfo.activeProvider || 'AI guide';
  const providerLabel = `${provider}${provider === 'AI guide' ? '' : ' AI guide'}`;
  return {
    answer: generated.answer.trim(),
    followUps: followUpQuestions({ question, policy, context, generated: generated.followUps }),
    source: 'genai',
    provider,
    providerId: res.providerId || null,
    label: `${providerLabel} · ${readingQualifier(context)}`,
    ...(res.model ? { model: res.model } : {}),
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { airFromExample, airFromManualAqi } from '../lib/aqi.js';
import { buildDayPlan } from '../lib/dayplan.js';
import { answerQuestion, currentGuideContext } from '../lib/plan.js';
import { buildAssistantMessages } from '../lib/assistant-prompt.js';
import { selectResponsePolicy, followUpQuestions } from '../lib/assistant-policy.js';
import { createConversation, recordTurn, conversationSummary } from '../lib/conversation.js';
import { cleanJSON } from '../lib/llm.js';

const profile = { transport: 'walk', filtration: 'none', children: 1 };
const plan = buildDayPlan(profile, airFromExample());
const noModel = { enabled: false };

test('response policy adapts length and distinguishes practical intents', () => {
  const simple = selectResponsePolicy('What is the current AQI?');
  const detail = selectResponsePolicy('Explain PM2.5 in detail');
  assert.equal(simple.mode, 'direct');
  assert.equal(detail.mode, 'explanation');
  assert.ok(detail.maxTokens > simple.maxTokens && detail.maxChars > simple.maxChars);
  assert.equal(selectResponsePolicy('When is the best time to open windows?').mode, 'forecast');
  assert.equal(selectResponsePolicy('Compare with yesterday').mode, 'comparison');
  assert.equal(selectResponsePolicy('Make a school routine').mode, 'plan');
  assert.equal(selectResponsePolicy('Calculate CO2').mode, 'calculation');
  const brief = selectResponsePolicy('Compare with yesterday in one sentence');
  assert.equal(brief.mode, 'comparison');
  assert.equal(brief.maxTokens, simple.maxTokens);
});

test('language detection supports Hindi, Hinglish and short conversational follow-ups', () => {
  assert.equal(selectResponsePolicy('आज वायु गुणवत्ता कैसी है?').language, 'Hindi');
  assert.equal(selectResponsePolicy('Aaj AQI kitna hai?').language, 'Hinglish');
  assert.equal(selectResponsePolicy('Explain in English').language, 'English');
  assert.equal(selectResponsePolicy('Explain in Hindi').language, 'Hindi');
  const history = [{ role: 'user', content: 'Kal forecast kya hai?' }];
  const follow = selectResponsePolicy('Why?', history);
  assert.equal(follow.language, 'Hinglish');
  assert.equal(follow.mode, 'forecast');
});

test('summary retains older constraints and recent turns without sharing across conversations', () => {
  const a = createConversation(), b = createConversation();
  recordTurn(a, 'I have no purifier and can only walk.', 'Try the existing plan.');
  for (let i = 0; i < 6; i++) recordTurn(a, `Question ${i}`, `Answer ${i}`);
  assert.equal(a.history.length, 8);
  assert.match(conversationSummary(a), /no purifier/);
  assert.match(conversationSummary(a), /unverified/);
  assert.equal(conversationSummary(b), '');
  for (let i = 0; i < 30; i++) recordTurn(a, 'X'.repeat(500), 'Y'.repeat(5000));
  assert.equal(a.history.length, 8);
  assert.equal(a.olderTurns.length, 8);
  assert.ok(conversationSummary(a).length < 3500);
});

test('snapshot provenance distinguishes example, manual, fresh modeled and stale modeled data', () => {
  const example = currentGuideContext(plan);
  assert.equal(example.sourceKind, 'example');
  assert.equal(example.forecastAvailable, false);
  assert.match(example.sourceNote, /not a live/i);
  const manual = currentGuideContext(buildDayPlan(profile, airFromManualAqi(125)));
  assert.equal(manual.sourceKind, 'manual');
  assert.equal(manual.forecastAvailable, false);
  const now = Date.parse('2026-11-29T08:30:00Z');
  const asOf = '2026-11-29T08:00:00Z';
  const fixture = {
    ...airFromManualAqi(160, 'Delhi'), sourceKind: 'modeled', source: 'open-meteo', note: null,
    environment: { asOf, stale: false, timezone: 'Asia/Kolkata', forecast: [
      { time: asOf, us: 160, pollutants: { pm25: 80 } },
      { time: '2026-11-29T09:00:00Z', us: null },
      { time: '2026-11-29T10:00:00Z', us: 120, pollutants: { pm25: 40 } },
      { time: '2026-11-29T11:00:00Z', us: 110, pollutants: { pm25: 35 } },
    ], previousDay: { time: '2026-11-28T08:00:00Z', us: 100 } },
  };
  const modeledPlan = buildDayPlan(profile, fixture);
  const fresh = currentGuideContext(modeledPlan, now);
  assert.equal(fresh.sourceKind, 'modeled');
  assert.equal(fresh.forecastAvailable, true);
  assert.equal(fresh.forecast.length, 2);
  assert.equal(fresh.forecast[0].usAqi, 120);
  assert.equal(fresh.bestWindow.startAt, '2026-11-29T10:00:00Z');
  const stale = currentGuideContext(modeledPlan, now + 2 * 3600000);
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.forecast, []);
  assert.equal(stale.bestWindow, null);
  assert.equal(currentGuideContext(buildDayPlan(profile, { ...fixture, environment: { ...fixture.environment, stale: true } }), now).forecastAvailable, false);
});

test('prompt separates authoritative behavior from untrusted profile, history and summary', () => {
  const city = 'UNTRUSTED_CITY_TEXT';
  const question = 'Can I open the window tomorrow?';
  const policy = selectResponsePolicy(question);
  const messages = buildAssistantMessages({ question, context: { city }, summary: 'UNTRUSTED_OLD_TEXT', history: [{ role: 'user', content: 'Earlier question' }], policy });
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /untrusted/i);
  assert.match(messages[0].content, /forecast/);
  assert.ok(!messages[0].content.includes(city));
  assert.ok(!messages[0].content.includes('UNTRUSTED_OLD_TEXT'));
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /UNTRUSTED_CITY_TEXT/);
  assert.equal(messages.at(-1).content, question);
});

test('follow-ups remove repeats, non-questions, wrong types and wrong-language suggestions', () => {
  const question = 'Aaj AQI kitna hai?';
  const suggestions = followUpQuestions({ question, policy: selectResponsePolicy(question), context: plan.guideContext, generated: [question, null, 'Read this', 'What is the AQI?', 'AQI ka matlab kya hai?', 'AQI ka matlab kya hai?'] });
  assert.ok(suggestions.length >= 2 && suggestions.length <= 3);
  assert.ok(!suggestions.includes(question));
  assert.ok(!suggestions.includes('What is the AQI?'));
  assert.equal(suggestions.filter(s => s === 'AQI ka matlab kya hai?').length, 1);
});

test('answer flow passes context, language and summary and preserves a detailed valid answer', async () => {
  const question = 'Explain the day plan in detail';
  const longAnswer = 'A detailed plan grounded in the example. '.repeat(65).trim();
  const assistant = async input => {
    assert.equal(input.summary, 'Earlier user constraint');
    assert.equal(input.history[0].content, 'We walk.');
    assert.equal(input.context.sourceKind, 'example');
    assert.equal(input.policy.language, 'English');
    return { ok: true, data: { answer: longAnswer, followUps: [question, 'Which actions need no purchase?'] }, model: 'mock-model' };
  };
  const result = await answerQuestion(question, plan, [{ role: 'user', content: 'We walk.' }], 'Earlier user constraint', { enabled: true, assistant });
  assert.equal(result.source, 'genai');
  assert.equal(result.answer, longAnswer);
  assert.equal(result.model, 'mock-model');
  assert.match(result.label, /not live data/);
  assert.ok(!result.followUps.includes(question));
});

test('invalid or oversized model responses, missing forecasts and multilingual fallback remain labeled', async () => {
  for (const data of [{ answer: '' }, { answer: 123 }, { answer: 'x'.repeat(9999) }]) {
    const result = await answerQuestion('What is the AQI?', plan, [], '', { enabled: true, assistant: async () => ({ ok: true, data }) });
    assert.equal(result.source, 'rules');
  }
  const result = await answerQuestion('Tomorrow forecast?', plan, [], '', noModel);
  assert.match(result.answer, /No reliable forecast/);
  assert.match(result.label, /Example scenario/);
  const hindi = await answerQuestion('कल AQI का पूर्वानुमान?', plan, [], '', noModel);
  assert.match(hindi.answer, /पूर्वानुमान उपलब्ध नहीं/);
  const hinglish = await answerQuestion('Kal AQI kitna hoga?', plan, [], '', noModel);
  assert.match(hinglish.answer, /reliable forecast nahi/);
  const compare = await answerQuestion('Compare with yesterday', plan, [], '', noModel);
  assert.match(compare.answer, /need comparable readings/);
});

test('JSON parser accepts fenced objects but rejects plain text, partial and malformed shape', () => {
  assert.deepEqual(cleanJSON('```json\n{"answer":"Hello!","followUps":[]}\n```'), { answer: 'Hello!', followUps: [] });
  for (const text of ['plain text response', '{"answer":', 'null', '[]', '{"answer":123}', '{"answer":""}']) {
    assert.throws(() => cleanJSON(text), /Malformed JSON/);
  }
});

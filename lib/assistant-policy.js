// Response policy for the existing guide. No tools or network calls in Phase 1.
const MODES = {
  direct: { words: '20–90', maxTokens: 1600, maxChars: 1000, task: 'Answer directly; do not pad a simple answer.' },
  explanation: { words: '70–220', maxTokens: 2300, maxChars: 2400, task: 'Explain what and why, defining unfamiliar terms.' },
  plan: { words: '90–300', maxTokens: 3000, maxChars: 3600, task: 'Prioritize actionable steps, timing, cost and their trade-offs. Use short numbered lines.' },
  forecast: { words: '40–180', maxTokens: 2200, maxChars: 2200, task: 'Check forecast availability, timestamps and uncertainty. Never extrapolate missing hours.' },
  comparison: { words: '50–220', maxTokens: 2400, maxChars: 2600, task: 'Explain conceptual differences when supported by guidance. For quantitative AQI comparisons, use only supplied values on the same scale and identify missing evidence.' },
  calculation: { words: '50–180', maxTokens: 2200, maxChars: 2200, task: 'Explain the supplied formula and assumptions; ask for missing inputs. Do not pretend a calculator was called.' },
  detailed: { words: '120–400', maxTokens: 3600, maxChars: 4800, task: 'Give a fuller structured explanation while preserving all evidence and safety constraints.' },
};

const HINGLISH = /\b(?:kya|kaise|kitna|kitni|kyu|kyun|kab|aaj|kal|hai|hain|nahi|nahin|karu|kare|karna|chahiye|batao|samjhao|mere|mera|mujhe|wala|hoga|aur|padhai|mein|liye)\b/i;
const CONTINUATION = /^(?:and\b|but\b|what about\b|why\b|how so\b|then\b|it\b|that\b|this\b|yes\b|no\b|aur\b|toh\b|phir\b|kyu\b|kyun\b|kaise\b|और|फिर|क्यों|कैसे)/iu;

export function detectLanguage(question, history = []) {
  const q = String(question).toLowerCase();
  if (/\b(?:in|reply in|answer in) english\b|english (?:please|mein|me)\b/i.test(q)) return 'English';
  if (/\bhinglish\b/i.test(q)) return 'Hinglish';
  if (/\b(?:in hindi|hindi (?:mein|me|please))\b|हिंदी में|हिन्दी में/u.test(q)) return 'Hindi';
  if (/[\u0900-\u097f]/u.test(q)) return 'Hindi';
  if (HINGLISH.test(q)) return 'Hinglish';
  // Very short continuations can inherit the earlier user's language.
  if (CONTINUATION.test(q) && q.split(/\s+/).length <= 4) {
    const last = history.filter(m => m.role === 'user').at(-1)?.content;
    if (last && last !== question) return detectLanguage(last);
  }
  return 'English';
}

export function selectResponsePolicy(question, history = []) {
  const q = String(question).toLowerCase();
  const recentUser = history.filter(m => m.role === 'user').at(-1)?.content || '';
  const topical = CONTINUATION.test(q) && q.split(/\s+/).length <= 7 ? `${recentUser} ${q}`.toLowerCase() : q;
  let mode = 'direct';
  if (/forecast|tomorrow|next (?:hour|day)|later today|best time|airing|ventilat|windows?|कल|पूर्वानुमान|खिड़की|kal|kab|khidki/iu.test(topical)) mode = 'forecast';
  if (/compar|yesterday|versus|\bvs\b|difference|तुलना|बीते|pichle|farak|difference/iu.test(topical)) mode = 'comparison';
  if (/\b(?:co2|carbon|emissions?|calculator|calculate|kg|kilometres?)\b|कार्बन|गणना|kitna co2/iu.test(topical)) mode = 'calculation';
  if (/\b(?:plan|schedule|steps|routine|school|commut\w*|workout|options|cost|budget|cheap)\b|योजना|स्कूल|बिना खर्च|school|paise|sasta|kya kar/iu.test(topical) && mode === 'direct') mode = 'plan';
  if (/\b(?:explain|why|meaning|what is|how does|reason|define)\b|क्यों|समझ|मतलब|kyu|kyun|samjhao|matlab/iu.test(q) && mode === 'direct'
      && !/\bwhat is (?:the )?(?:current|today's|my) (?:us )?aqi\b/i.test(q)) mode = 'explanation';
  const brief = /\b(?:brief|short|quick|one sentence|one line|concise)\b|संक्षेप|short mein/iu.test(q);
  const detailed = /\b(?:in detail|detailed|thorough|step.by.step|comprehensive)\b|विस्तार|detail mein/iu.test(q);
  // Keep the intent for grounding; change only the length budget on explicit request.
  const length = brief ? MODES.direct : detailed ? MODES.detailed : MODES[mode];
  return { ...MODES[mode], words: length.words, maxChars: length.maxChars, maxTokens: length.maxTokens, mode, language: detectLanguage(question, history) };
}

const SUGGESTIONS = {
  English: {
    direct: ['What does this AQI category mean?', 'Which actions need no equipment?'],
    explanation: ['How does this affect my daily plan?', 'What is the difference between exposure and emissions?'],
    plan: ['Which actions need no purchase?', 'How should I adapt my evening routine?'],
    forecast: ['What precautions can I take if there is no reliable forecast?', 'How can I use the current reading to plan?'],
    comparison: ['What AQI standard is this reading using?', 'How should I interpret the difference?'],
    calculation: ['What inputs does the CO2 calculator need?', 'Does avoiding a car trip change local AQI?'],
  },
  Hindi: {
    direct: ['इस AQI श्रेणी का क्या मतलब है?', 'बिना उपकरण के क्या कर सकते हैं?'],
    explanation: ['इसका मेरी दिनचर्या पर क्या असर है?', 'प्रदूषण के संपर्क और उत्सर्जन में क्या अंतर है?'],
    plan: ['बिना खरीदारी के कौन से उपाय हैं?', 'शाम की दिनचर्या कैसे बदलें?'],
    forecast: ['पूर्वानुमान न मिले तो क्या करें?', 'मौजूदा रीडिंग से योजना कैसे बनाएं?'],
    comparison: ['यह किस AQI मानक पर आधारित है?', 'इस अंतर का क्या मतलब है?'],
    calculation: ['CO2 कैलकुलेटर के लिए क्या जानकारी चाहिए?', 'क्या कार यात्रा कम करने से स्थानीय AQI बदलता है?'],
  },
  Hinglish: {
    direct: ['Is AQI category ka kya matlab hai?', 'Bina equipment ke kya kar sakte hain?'],
    explanation: ['Isse meri daily routine par kya farak padega?', 'Exposure aur emissions mein kya difference hai?'],
    plan: ['Bina purchase ke kaun se actions hain?', 'Evening routine kaise adjust karu?'],
    forecast: ['Reliable forecast nahi ho toh kya karein?', 'Current reading se plan kaise banayein?'],
    comparison: ['Yeh reading kis AQI standard ki hai?', 'Is difference ko kaise samjhein?'],
    calculation: ['CO2 calculator mein kya inputs chahiye?', 'Car trip kam karne se local AQI change hota hai kya?'],
  },
};

export function followUpQuestions({ question, policy, context, generated = [] }) {
  const language = policy.language;
  const templates = SUGGESTIONS[language] || SUGGESTIONS.English;
  const options = [...(templates[policy.mode] || templates.direct)];
  if (context.profile?.mode === 'community') options.push({ English: 'How can we share this with our school?', Hindi: 'स्कूल में यह जानकारी कैसे साझा करें?', Hinglish: 'School mein yeh information kaise share karein?' }[language]);
  else if (context.profile?.transport === 'walk') options.push({ English: 'How can I reduce exposure on my walking route?', Hindi: 'पैदल जाने के रास्ते में प्रदूषण का संपर्क कैसे कम करें?', Hinglish: 'Walking route par exposure kaise kam karein?' }[language]);
  const normalize = s => s.toLowerCase().replace(/[\s\p{P}]+/gu, '');
  const seen = new Set([normalize(question)]);
  const result = [];
  for (const item of [...(Array.isArray(generated) ? generated : []), ...options]) {
    if (typeof item !== 'string') continue;
    const value = item.trim();
    if (value.length < 8 || value.length > 150 || !/[?？]$/.test(value) || seen.has(normalize(value))) continue;
    if (language === 'Hindi' && !/[\u0900-\u097f]/u.test(value)) continue;
    if (language === 'Hinglish' && !HINGLISH.test(value)) continue;
    if (language === 'English' && (/[\u0900-\u097f]/u.test(value) || HINGLISH.test(value))) continue;
    seen.add(normalize(value));
    result.push(value);
    if (result.length === 3) break;
  }
  return result;
}

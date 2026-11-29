// Bounded, in-memory extractive summarization. No additional provider call.
// Retain recent turns verbatim and compact older ones into explicitly attributed excerpts.
export const RECENT_MESSAGES = 8;
const MAX_SUMMARY_TURNS = 8;
const excerpt = (value, limit) => {
  const text = String(value || '').replace(/\s+/gu, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

export function createConversation() {
  return { history: [], olderTurns: [] };
}

export function recordTurn(conversation, question, answer) {
  conversation.history.push({ role: 'user', content: question }, { role: 'assistant', content: answer });
  while (conversation.history.length > RECENT_MESSAGES) {
    const [user, assistant] = conversation.history.splice(0, 2);
    conversation.olderTurns.push({ user: excerpt(user.content, 220), assistant: excerpt(assistant.content, 130) });
  }
  conversation.olderTurns = conversation.olderTurns.slice(-MAX_SUMMARY_TURNS);
}

export function conversationSummary(conversation) {
  return conversation.olderTurns.map(turn => `User said: ${turn.user}\nGuide previously replied (unverified): ${turn.assistant}`).join('\n');
}

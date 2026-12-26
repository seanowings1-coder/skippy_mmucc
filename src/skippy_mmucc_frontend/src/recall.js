// Long-term recall: which old exchanges are worth indexing, and when to go looking for them.
// Rules and thresholds come from scoring the real 184-exchange archive on 2026-12-26: 113 were
// voice commands or mic checks, unrelated questions scored 0.46-0.57, real matches 0.62 and up,
// and small talk ("good morning", "tell me a joke") matched old chatter at 0.63-0.74.
export const RECALL_TOP_K = 3;

// Words that say nothing about the topic. Commands are made almost entirely of these.
const FILLER = new Set(
  (
    'skippy skip commander that this what with your have open comms coms stand down hear there here they them then than ' +
    'when where which would could should about just like know think want need going make made tell give okay yeah yes ' +
    'hello morning afternoon evening night good great thanks thank please well really thing things something anybody ' +
    'today tomorrow joke jokes steel rain focus mode still listening remember remind recall said talked told time last'
  ).split(' '),
);

function topicWords(text) {
  const words = String(text).toLowerCase().match(/[a-z0-9']+/g) || [];
  return new Set(words.filter((w) => w.length > 3 && !FILLER.has(w)));
}

export function isWorthRemembering(userText) {
  return topicWords(userText).size >= 2;
}

const RECALL_CUE =
  /\b(remember|remind me|recall|last (time|week|month|night)|the other day|a while (ago|back)|(did|have) (i|we|you) (ever )?(\w+ )?(say|said|tell|told|talk|talked|mention|mentioned|discuss|discussed|ask|asked|write|written|wrote|decide|decided)|(i|we|you) (told|talked|mentioned|discussed|decided)|what did (i|we|you))\b/i;

export function isRecallQuestion(text) {
  return RECALL_CUE.test(text);
}

// null = don't look. Otherwise the lowest match score to accept: looser when he is plainly being
// asked to remember, stricter when an old conversation would be volunteered.
export function recallThreshold(text) {
  const topics = topicWords(text).size;
  if (isRecallQuestion(text)) return topics >= 1 ? 0.61 : null;
  return topics >= 2 ? 0.66 : null;
}

// Janitor-compressed replies start with "[tone: x]"; that shorthand must never reach a prompt.
export function stripTone(text) {
  return String(text).replace(/\[tone:[^\]]*\]\s*/gi, '').trim();
}

export function indexText({ user_text, reply }) {
  return `${user_text}\n${stripTone(reply)}`.slice(0, 1500);
}

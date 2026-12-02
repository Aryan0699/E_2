// deploy-answer.ts
// The answer to "Do you want to deploy this contract now?" is classified here, deterministically, so every common way
// of saying yes ("ok", "correct", "fine", "go ahead", "sure bro", "👍"...) reliably means deploy, and every way of
// saying no means stop. Only an answer made ENTIRELY of yes-words counts as yes; anything else is left to the model.

const YES = [
  "yes", "y", "yeah", "yea", "yeh", "yep", "yup", "ya", "yah", "yas", "yass", "yes please", "yes sir", "aye",
  "ok", "okay", "okey", "okie", "oki", "k", "kk", "okk", "alright", "all right", "aight",
  "sure", "sure thing", "of course", "ofc", "absolutely", "definitely", "certainly", "indeed", "totally", "for sure",
  "fine", "fine by me", "thats fine", "that's fine", "its fine", "it's fine", "good", "sounds good", "looks good", "lgtm",
  "great", "perfect", "cool", "nice", "right", "correct", "thats right", "that's right", "exactly", "affirmative", "true",
  "go", "go ahead", "go on", "go for it", "proceed", "continue", "carry on", "do it", "just do it", "lets do it",
  "let's do it", "lets go", "let's go", "lesgo", "lessgo", "letsgo", "ship it", "send it", "why not", "please do",
  "please", "agreed", "agree", "approve", "approved", "confirm", "confirmed", "i confirm", "accept", "accepted",
  "deploy", "deploy it", "deploy this", "deploy that", "deploy the contract", "deploy this contract", "deploy now",
  "deploy it now", "yes deploy", "yes deploy it", "go ahead and deploy", "i want to deploy", "i want to deploy it",
  "i do", "i would", "i would like to", "i'd like to", "id like to", "i want to", "i want it", "that works", "works",
  "haan", "han", "ha", "haa", "haanji", "ji", "ji haan", "theek hai", "thik hai", "thik h", "theek h", "chalo", "kar do",
  "karo", "kardo", "bilkul", "sahi", "sahi hai", "👍", "✅", "👌", "🚀", "✔", "✔️",
];
const NO = [
  "no", "n", "nope", "nah", "naa", "na", "no thanks", "no thank you", "not now", "not yet", "later", "maybe later",
  "dont", "don't", "do not", "dont deploy", "don't deploy", "do not deploy", "stop", "cancel", "abort", "skip",
  "never", "negative", "nahi", "nahin", "mat", "mat karo", "rehne do", "👎", "❌",
];
/** Words that may pad an answer without changing it ("ok bro", "yes please bestie"). */
const FILLER = new Set(["bro", "bestie", "buddy", "man", "dude", "pls", "plz", "please", "now", "then", "sir", "ma'am",
  "maam", "thanks", "thank", "you", "ty", "go", "ahead", "and", "just", "really", "very", "much", "so", "too", "lol",
  "haha", "yaar", "na", "da", "re", "boss", "mate", "fam", "it", "this", "that", "the", "contract"]);

const norm = (s: string) => s.toLowerCase().normalize("NFKC").replace(/[.!?,;:"()\-_*~]+/g, " ").replace(/\s+/g, " ").trim();
const YES_SET = new Set(YES.map(norm));
const NO_SET = new Set(NO.map(norm));

/** Greedy cover of the answer by known phrases (longest first) plus filler words. */
function coveredBy(text: string, phrases: Set<string>): boolean {
  const words = text.split(" ").filter(Boolean);
  let i = 0, hit = false;
  while (i < words.length) {
    let matched = 0;
    for (let len = Math.min(6, words.length - i); len > 0; len--) {
      if (phrases.has(words.slice(i, i + len).join(" "))) { matched = len; break; }
    }
    if (matched) { hit = true; i += matched; continue; }
    if (FILLER.has(words[i]!)) { i += 1; continue; }
    return false;
  }
  return hit;
}

/** yes / no when the whole answer is a yes or a no; null when it says something else (the model decides then). */
export function classifyDeployAnswer(answer: string): "yes" | "no" | null {
  const t = norm(answer);
  if (!t) return null;
  // "no" checked first so "no, don't deploy" never counts as yes; an answer mixing both is left to the model.
  const no = coveredBy(t, NO_SET);
  const yes = coveredBy(t, YES_SET);
  if (no && !yes) return "no";
  if (yes && !no) return "yes";
  return null;
}

export const DEPLOY_YES = "yes, deploy the contract";
export const DEPLOY_NO = "no, do not deploy the contract";

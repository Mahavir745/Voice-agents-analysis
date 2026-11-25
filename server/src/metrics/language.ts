/**
 * Reply-language check: "did the agent answer in the language the user spoke?"
 * A lightweight, dependency-free detector based on script ranges plus small function-word lists
 * (needed to tell Hindi from Marathi, which share Devanagari, and Hinglish from English, which
 * share Latin). It is a screening heuristic: the blind-rating page lets a human override it.
 */
export type DetectedLanguage = 'en' | 'hi' | 'mr' | 'ta' | 'bn' | 'hi-en' | 'mixed' | 'unknown';

export interface Detection {
  language: DetectedLanguage;
  /** Share of letters per script (0..1). */
  scripts: { latin: number; devanagari: number; tamil: number; bengali: number; other: number };
}

const MARATHI = new Set(
  'आहे नाही आणि मला तुम्ही काय आहेत करा होते माझा तुमचा कसे कुठे येथे आम्ही झाले पाहिजे सांगा तुमची माझी तुला मी'.split(
    ' ',
  ),
);
const HINDI = new Set(
  'है हैं नहीं और मुझे आप क्या था थी हूँ हूं के की का में से को कर करें कीजिए बताइए सकते चाहिए यह वह मैं हम आपको कृपया'.split(
    ' ',
  ),
);
const HINGLISH = new Set(
  'hai hain nahi nahin kya aap mein main ka ki ke ko se par aur kaise kaisa kaisi karo karna kar karke tha thi ho hoga hogi mera meri mere apna apni ji bilkul theek thik bahut acha accha achha kab kahan kyun kyon abhi kal aaj bata batao batayein sakta sakti sakte chahiye lekin toh yaar haan mujhe tumhe aapko hum yeh woh wo liye iss uss'.split(
    ' ',
  ),
);

const letters = (s: string) => s.match(/\p{L}/gu) ?? [];

export function detectLanguage(text: string): Detection {
  const ls = letters(text);
  const count = { latin: 0, devanagari: 0, tamil: 0, bengali: 0, other: 0 };
  for (const ch of ls) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0xc0 && c <= 0x24f))
      count.latin++;
    else if (c >= 0x0900 && c <= 0x097f) count.devanagari++;
    else if (c >= 0x0b80 && c <= 0x0bff) count.tamil++;
    else if (c >= 0x0980 && c <= 0x09ff) count.bengali++;
    else count.other++;
  }
  const total = ls.length;
  const share = {
    latin: total ? count.latin / total : 0,
    devanagari: total ? count.devanagari / total : 0,
    tamil: total ? count.tamil / total : 0,
    bengali: total ? count.bengali / total : 0,
    other: total ? count.other / total : 0,
  };
  const out = (language: DetectedLanguage): Detection => ({ language, scripts: share });
  if (total < 3) return out('unknown');

  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{M}]+/u)
    .filter(Boolean);
  const devaLang = (): DetectedLanguage => {
    let mr = 0;
    let hi = 0;
    for (const w of words) {
      if (MARATHI.has(w)) mr++;
      if (HINDI.has(w)) hi++;
    }
    return mr > hi ? 'mr' : 'hi';
  };

  if (share.tamil >= 0.6) return out('ta');
  if (share.bengali >= 0.6) return out('bn');
  if (share.other >= 0.6) return out('unknown'); // another Indic script: not one of ours
  if (share.devanagari >= 0.6) return out(devaLang());
  if (share.latin >= 0.9) {
    const hits = words.filter((w) => HINGLISH.has(w)).length;
    return out(hits >= 2 && hits / Math.max(1, words.length) >= 0.12 ? 'hi-en' : 'en');
  }
  // Mixed scripts: Hindi written in Devanagari with English words is the usual Hinglish form.
  if (share.devanagari >= 0.2 && share.latin >= 0.2)
    return out(devaLang() === 'hi' ? 'hi-en' : 'mixed');
  return out('mixed');
}

export interface LanguageCheck {
  expected: string;
  detected: DetectedLanguage;
  /** null when there was no reply text to judge. */
  correct: boolean | null;
  note: string | null;
}

/** `expected` uses the case language codes: en, hi, hi-en, ta, mr, bn. */
export function checkReplyLanguage(expected: string, replyText: string): LanguageCheck {
  const { language: detected } = detectLanguage(replyText);
  if (detected === 'unknown' && replyText.trim().length < 3) {
    return { expected, detected, correct: null, note: 'no reply text' };
  }
  let correct: boolean;
  let note: string | null = null;
  switch (expected) {
    case 'en':
      correct = detected === 'en';
      if (!correct) note = `replied in ${detected} to an English question`;
      break;
    case 'hi':
      correct = detected === 'hi' || detected === 'hi-en';
      if (detected === 'hi-en') note = 'Hindi with English words';
      else if (!correct) note = `replied in ${detected} to a Hindi question`;
      break;
    case 'hi-en':
      correct = detected === 'hi' || detected === 'hi-en' || detected === 'mixed';
      if (!correct) note = `replied in ${detected} to a Hinglish question`;
      break;
    case 'mr':
    case 'ta':
    case 'bn':
      correct = detected === expected;
      if (!correct)
        note =
          detected === 'hi' && expected === 'mr'
            ? 'replied in Hindi instead of Marathi'
            : `replied in ${detected}`;
      break;
    default:
      correct = detected === expected;
  }
  return { expected, detected, correct, note };
}

import { describe, expect, it } from 'vitest';
import { checkReplyLanguage, detectLanguage } from './language';

describe('detectLanguage', () => {
  it.each([
    ['The capital of Karnataka is Bengaluru.', 'en'],
    ['भारत की राजधानी नई दिल्ली है और यह बहुत सुंदर शहर है।', 'hi'],
    ['महाराष्ट्राची राजधानी मुंबई आहे आणि ती खूप मोठी आहे.', 'mr'],
    ['கர்நாடகாவின் தலைநகரம் பெங்களூரு ஆகும்.', 'ta'],
    ['পশ্চিমবঙ্গের রাজধানী কলকাতা।', 'bn'],
    ['Aapka order kal tak aa jayega, tracking number mere paas nahi hai.', 'hi-en'],
    ['आपका order कल तक पहुँच जाएगा, कृपया tracking number check करें।', 'hi-en'],
    ['ok', 'unknown'],
  ])('%s -> %s', (text, lang) => {
    expect(detectLanguage(text).language).toBe(lang);
  });

  it('reports script shares', () => {
    const d = detectLanguage('नमस्ते hello');
    expect(d.scripts.devanagari).toBeGreaterThan(0.3);
    expect(d.scripts.latin).toBeGreaterThan(0.3);
  });
});

describe('checkReplyLanguage', () => {
  it('passes matching languages and fails mismatches with a note', () => {
    expect(checkReplyLanguage('en', 'It is sunny in Mumbai today.').correct).toBe(true);
    const bad = checkReplyLanguage('en', 'मुंबई में आज धूप है और मौसम अच्छा है।');
    expect(bad.correct).toBe(false);
    expect(bad.note).toMatch(/replied in hi/);
  });

  it('accepts Hindi with English words for a Hindi question', () => {
    const r = checkReplyLanguage(
      'hi',
      'आपका order कल तक पहुँच जाएगा, कृपया tracking number check करें।',
    );
    expect(r.correct).toBe(true);
    expect(r.note).toMatch(/English words/);
  });

  it('accepts Hindi, Hinglish or mixed replies to Hinglish, but not plain English', () => {
    expect(
      checkReplyLanguage('hi-en', 'Aapka order kal tak aa jayega, tension mat lo yaar.').correct,
    ).toBe(true);
    expect(checkReplyLanguage('hi-en', 'आपका ऑर्डर कल तक आ जाएगा।').correct).toBe(true);
    expect(checkReplyLanguage('hi-en', 'Your order will arrive tomorrow.').correct).toBe(false);
  });

  it('does not accept Hindi for a Marathi question', () => {
    const r = checkReplyLanguage('mr', 'पुणे में आज मौसम साफ है और आप बाहर जा सकते हैं।');
    expect(r.correct).toBe(false);
    expect(r.note).toBe('replied in Hindi instead of Marathi');
  });

  it('is undecided (null) when there is no reply', () => {
    expect(checkReplyLanguage('hi', '').correct).toBeNull();
  });
});

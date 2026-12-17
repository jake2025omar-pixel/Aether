export type VoiceRoute = 'arabic' | 'english' | 'unsupported';

const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g;
const LATIN_RE = /[A-Za-z]/g;

function count(text: string, pattern: RegExp): number {
  return (text.match(pattern) || []).length;
}

/** Classifies meaningful script content, ignoring punctuation, digits and whitespace. */
export function classifyVoiceRoute(value: unknown): VoiceRoute {
  if (typeof value !== 'string') return 'unsupported';
  const text = value.trim();
  if (!text) return 'unsupported';
  const arabic = count(text, ARABIC_RE);
  const latin = count(text, LATIN_RE);
  const meaningful = arabic + latin;
  if (!meaningful) return 'unsupported';
  const arabicRatio = arabic / meaningful;
  const latinRatio = latin / meaningful;
  if (arabicRatio >= 0.35) return 'arabic';
  if (latinRatio >= 0.75) return 'english';
  return 'unsupported';
}

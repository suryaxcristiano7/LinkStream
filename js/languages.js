// ISO 639 language code -> full display name (v1.0.5).
// Surya's R2 multi-audio MKV carries hi/en/ta/te; the UI showed raw codes
// buried behind an identical track title ("HDHub4u.Ag · hi · aac"), so
// there was no readable language switch. Every menu/chip/log now shows
// "Hindi", "English", "Tamil", "Telugu", …
//
// Covers ISO 639-1 (hi), 639-2/B+T (hin), region/script suffixes
// (hi-IN, zh-Hans), and Matroska's "und". Unknown codes fall back to
// Intl.DisplayNames when available, then to the track title, then to
// the raw code uppercased — never silently wrong.

const NAMES = {
  // Indian languages (his library first)
  hi: 'Hindi', hin: 'Hindi',
  en: 'English', eng: 'English',
  ta: 'Tamil', tam: 'Tamil',
  te: 'Telugu', tel: 'Telugu',
  ml: 'Malayalam', mal: 'Malayalam',
  kn: 'Kannada', kan: 'Kannada',
  bn: 'Bengali', ben: 'Bengali',
  mr: 'Marathi', mar: 'Marathi',
  gu: 'Gujarati', guj: 'Gujarati',
  pa: 'Punjabi', pan: 'Punjabi',
  or: 'Odia', ori: 'Odia', ory: 'Odia',
  as: 'Assamese', asm: 'Assamese',
  ur: 'Urdu', urd: 'Urdu',
  sa: 'Sanskrit', san: 'Sanskrit',
  ne: 'Nepali', nep: 'Nepali',
  si: 'Sinhala', sin: 'Sinhala',
  kok: 'Konkani', mai: 'Maithili', doi: 'Dogri', ks: 'Kashmiri', kas: 'Kashmiri',
  sd: 'Sindhi', snd: 'Sindhi', bo: 'Tibetan', bod: 'Tibetan', tib: 'Tibetan',
  // World languages common in movie releases
  ar: 'Arabic', ara: 'Arabic',
  es: 'Spanish', spa: 'Spanish',
  fr: 'French', fra: 'French', fre: 'French',
  de: 'German', deu: 'German', ger: 'German',
  it: 'Italian', ita: 'Italian',
  pt: 'Portuguese', por: 'Portuguese',
  ru: 'Russian', rus: 'Russian',
  ja: 'Japanese', jpn: 'Japanese',
  ko: 'Korean', kor: 'Korean',
  zh: 'Chinese', zho: 'Chinese', chi: 'Chinese',
  'zh-hans': 'Chinese (Simplified)', 'zh-hant': 'Chinese (Traditional)',
  'zh-cn': 'Chinese (Simplified)', 'zh-tw': 'Chinese (Traditional)', 'zh-hk': 'Chinese (Traditional)',
  'pt-br': 'Portuguese (Brazil)', 'es-419': 'Spanish (Latin America)',
  th: 'Thai', tha: 'Thai',
  id: 'Indonesian', ind: 'Indonesian',
  ms: 'Malay', msa: 'Malay', may: 'Malay',
  vi: 'Vietnamese', vie: 'Vietnamese',
  tr: 'Turkish', tur: 'Turkish',
  fa: 'Persian', fas: 'Persian', per: 'Persian',
  he: 'Hebrew', heb: 'Hebrew',
  nl: 'Dutch', nld: 'Dutch', dut: 'Dutch',
  pl: 'Polish', pol: 'Polish',
  sv: 'Swedish', swe: 'Swedish',
  da: 'Danish', dan: 'Danish',
  no: 'Norwegian', nor: 'Norwegian', nb: 'Norwegian', nn: 'Norwegian',
  fi: 'Finnish', fin: 'Finnish',
  cs: 'Czech', ces: 'Czech', cze: 'Czech',
  sk: 'Slovak', slk: 'Slovak', slo: 'Slovak',
  hu: 'Hungarian', hun: 'Hungarian',
  ro: 'Romanian', ron: 'Romanian', rum: 'Romanian',
  bg: 'Bulgarian', bul: 'Bulgarian',
  hr: 'Croatian', hrv: 'Croatian',
  sr: 'Serbian', srp: 'Serbian',
  uk: 'Ukrainian', ukr: 'Ukrainian',
  el: 'Greek', ell: 'Greek', gre: 'Greek',
  la: 'Latin', lat: 'Latin',
  my: 'Burmese', mya: 'Burmese', bur: 'Burmese',
  km: 'Khmer', khm: 'Khmer',
  lo: 'Lao', lao: 'Lao',
  fil: 'Filipino', tl: 'Tagalog', tgl: 'Tagalog',
  sw: 'Swahili', swa: 'Swahili',
  am: 'Amharic', amh: 'Amharic',
  ps: 'Pashto', pus: 'Pashto',
  ku: 'Kurdish', kur: 'Kurdish',
  az: 'Azerbaijani', aze: 'Azerbaijani',
  kk: 'Kazakh', kaz: 'Kazakh',
  uz: 'Uzbek', uzb: 'Uzbek',
  ka: 'Georgian', kat: 'Georgian', geo: 'Georgian',
  hy: 'Armenian', hye: 'Armenian', arm: 'Armenian',
  mn: 'Mongolian', mon: 'Mongolian',
  // Special Matroska / ISO values
  und: 'Unknown', zxx: 'No dialogue', mul: 'Multiple languages',
  mis: 'Unknown', '': 'Unknown',
};

let displayNames = null;
try {
  if (typeof Intl !== 'undefined' && Intl.DisplayNames) {
    displayNames = new Intl.DisplayNames(['en'], { type: 'language' });
  }
} catch { displayNames = null; }

/** Normalize a raw language tag: lowercase, underscores -> hyphens. */
export function normalizeLanguageCode(code) {
  return String(code ?? '').trim().toLowerCase().replace(/_/g, '-');
}

/**
 * Full display name for a language code.
 * `fallbackTitle` (track title) is used only when the code itself is
 * unknown/undetermined — a real code always wins over a site-tag title
 * like "HDHub4u.Ag" that is identical on every track.
 */
export function languageName(code, fallbackTitle = '') {
  const norm = normalizeLanguageCode(code);
  if (NAMES[norm]) {
    if ((norm === 'und' || norm === 'mis' || norm === '') && fallbackTitle) return fallbackTitle;
    return NAMES[norm];
  }
  const base = norm.split('-')[0];
  if (NAMES[base]) return NAMES[base];
  if (displayNames && norm) {
    try {
      const name = displayNames.of(norm);
      if (name && name.toLowerCase() !== norm) return name;
    } catch { /* fall through */ }
  }
  if (fallbackTitle) return fallbackTitle;
  return norm ? norm.toUpperCase() : 'Unknown';
}

/** True when the code maps to a real known language (not und/unknown). */
export function isKnownLanguage(code) {
  const norm = normalizeLanguageCode(code);
  return !!norm && norm !== 'und' && norm !== 'mis' && languageName(norm) !== norm.toUpperCase();
}

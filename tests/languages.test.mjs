import { test } from 'node:test';
import assert from 'node:assert/strict';
import { languageName, normalizeLanguageCode, isKnownLanguage } from '../js/languages.js';

test('languageName: Indian languages ISO 639-1 and 639-2 (v1.0.5)', () => {
  // Surya's R2 sample: hi/en/ta/te must read as full names.
  assert.equal(languageName('hi'), 'Hindi');
  assert.equal(languageName('hin'), 'Hindi');
  assert.equal(languageName('en'), 'English');
  assert.equal(languageName('eng'), 'English');
  assert.equal(languageName('ta'), 'Tamil');
  assert.equal(languageName('tam'), 'Tamil');
  assert.equal(languageName('te'), 'Telugu');
  assert.equal(languageName('tel'), 'Telugu');
  assert.equal(languageName('ml'), 'Malayalam');
  assert.equal(languageName('kn'), 'Kannada');
  assert.equal(languageName('bn'), 'Bengali');
  assert.equal(languageName('mr'), 'Marathi');
  assert.equal(languageName('gu'), 'Gujarati');
  assert.equal(languageName('pa'), 'Punjabi');
  assert.equal(languageName('ur'), 'Urdu');
});

test('languageName: region/script suffixes, case, world languages', () => {
  assert.equal(languageName('hi-IN'), 'Hindi');
  assert.equal(languageName('EN_us'), 'English');
  assert.equal(languageName('zh-Hans'), 'Chinese (Simplified)');
  assert.equal(languageName('pt-BR'), 'Portuguese (Brazil)');
  assert.equal(languageName('ja'), 'Japanese');
  assert.equal(languageName('jpn'), 'Japanese');
  assert.equal(languageName('ko'), 'Korean');
  assert.equal(languageName('ar'), 'Arabic');
  assert.equal(normalizeLanguageCode('EN_US'), 'en-us');
});

test('languageName: real code beats identical site-tag title; und falls back', () => {
  // Every R2 track title is "HDHub4u.Ag" — it must never mask the language.
  assert.equal(languageName('tam', 'HDHub4u.Ag'), 'Tamil');
  assert.equal(languageName('und', 'Director Commentary'), 'Director Commentary');
  assert.equal(languageName('und'), 'Unknown');
  assert.equal(languageName(''), 'Unknown');
  assert.equal(languageName(null), 'Unknown');
  assert.equal(isKnownLanguage('hin'), true);
  assert.equal(isKnownLanguage('und'), false);
});

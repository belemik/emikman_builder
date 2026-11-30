import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validateComponentPage, validateEditablePage, SECTION_LIMIT } from '../src/web-page/component-page';
import { validateWebPage } from '../src/web-page/validate';

const base = readFileSync(new URL('./fixtures/web-page/event.valid.json', import.meta.url), 'utf8');
const section = { id: 'text-' + 'a'.repeat(32), kind: 'text', heading: 'О событии', body: 'Текст' };
const page = { ...JSON.parse(base), version: '0.2', sections: [section] };

test('WebPage 0.2 validates closed text sections while the 0.1 validator and dispatch stay separate', () => {
  const input = JSON.stringify(page);
  assert.equal(validateWebPage(input).valid, false);
  assert.equal(validateComponentPage(base).valid, false);
  assert.deepEqual(validateEditablePage(base), validateWebPage(base));
  assert.deepEqual(validateEditablePage(base.replace('"split"', '"illegal"')), validateWebPage(base.replace('"split"', '"illegal"')));
  const accepted = validateComponentPage(input);
  assert.ok(accepted.valid);
  assert.deepEqual(accepted.value.sections, [section]);
  assert.ok(Object.isFrozen(accepted.value.sections[0]));
});

test('WebPage 0.2 rejects ambiguous JSON, oversized content and unsupported section properties', () => {
  const input = JSON.stringify(page);
  const variants = [
    input.replace('"body":"Текст"', '"body":"duplicate","body":"Текст"'),
    input.replace('"body":"Текст"', '"body":"\\ud800"'),
    JSON.stringify({ ...page, sections: Array.from({ length: SECTION_LIMIT + 1 }, () => section) }),
    JSON.stringify({ ...page, sections: [{ ...section, id: section.id + '\n' }] }),
    JSON.stringify({ ...page, sections: [{ ...section, body: 'a'.repeat(501) }] }),
    JSON.stringify({ ...page, sections: [{ ...section, body: ' ' }] }),
    JSON.stringify({ ...page, sections: [{ ...section, css: 'display:none' }] }),
    JSON.stringify({ ...page, sections: [{ ...section, kind: 'unsupported' }] }),
    input + ' '.repeat(16_384),
  ];
  for (const variant of variants) assert.equal(validateComponentPage(variant).valid, false);
});

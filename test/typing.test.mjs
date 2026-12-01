// When the page must not reload or redraw over the owner's typing (public/lib/typing.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { busyTyping, isTextField } from '../public/lib/typing.js';

const el = (tagName, extra = {}) => ({ tagName, type: '', value: '', id: '', ...extra });

test('a text field is a textarea, a text-like input or editable content', () => {
  for (const type of ['', 'text', 'search', 'datetime-local']) assert.equal(isTextField(el('INPUT', { type })), true, type);
  assert.equal(isTextField(el('TEXTAREA')), true);
  assert.equal(isTextField(el('DIV', { isContentEditable: true })), true);
  for (const type of ['checkbox', 'radio', 'button', 'submit']) assert.equal(isTextField(el('INPUT', { type })), false, type);
  for (const other of [el('BUTTON'), el('SELECT'), el('BODY'), null, undefined, {}]) assert.equal(isTextField(other), false);
});

test('busy typing: text in a field; an empty field is not (the cursor may rest there for hours)', () => {
  assert.equal(busyTyping(el('INPUT', { value: 'Gard' })), true);
  assert.equal(busyTyping(el('TEXTAREA', { value: 'a note' })), true);
  assert.equal(busyTyping(el('INPUT', { value: '' })), false);
  assert.equal(busyTyping(el('TEXTAREA', { value: '' })), false);
  assert.equal(busyTyping(el('INPUT', { type: 'search', id: 'search-input', value: '' })), false);
  assert.equal(busyTyping(el('INPUT', { type: 'search', id: 'search-input', value: 'billing' })), true);
  assert.equal(busyTyping(el('INPUT', { type: 'checkbox' })), false);
  assert.equal(busyTyping(el('BODY')), false);
  assert.equal(busyTyping(null), false);
});

test('the name field keeps its own text, so a redraw of the page cannot wipe what was typed', () => {
  const source = fs.readFileSync(new URL('../public/components/bits.js', import.meta.url), 'utf8');
  const field = source.slice(source.indexOf('export function NameInput'), source.indexOf('\n}\n', source.indexOf('export function NameInput')));
  assert.match(field, /useState\(value\)/);
  assert.match(field, /value=\$\{text\}/);
  assert.match(field, /onInput=/);
  assert.doesNotMatch(field, /value=\$\{value\}/);
});

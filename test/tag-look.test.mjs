// How tags get their colour and emoji (public/lib/tagLook.js). Invented tags only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AUTO_COLORS, EMOJI_CHOICES, cleanEmoji, guessEmoji, tagLooks } from '../public/lib/tagLook.js';
import { buildContext } from '../public/lib/threads.js';

let tick = 0;
const tag = (id, parentId = null, extra = {}) => ({
  id, parentId, name: id, color: null, icon: null, order: 0,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(), deletedAt: null, ...extra,
});

test('an emoji is guessed from the words of a name', () => {
  const cases = {
    UI: '🎨', Speed: '⚡', Integration: '🔌', e2e: '🧪', device: '📱', camera: '📷', sound: '🔊', screen: '🖥️', admin: '🛡️', Billing: '💳',
    'Harbor launch': '⚓', 'CI and tests': '🔁', Cameras: '📷', 'billing-service': '💳', Summit: '⛰️', BUGS: '🐛',
  };
  for (const [name, emoji] of Object.entries(cases)) assert.equal(guessEmoji(name), emoji, name);
  for (const name of ['', 'Zxqv', 'a', 'Q3', null, undefined, 42]) assert.equal(guessEmoji(name), null, String(name));
});

test('only one emoji is accepted as a chosen one', () => {
  assert.equal(cleanEmoji('💳'), '💳');
  assert.equal(cleanEmoji(' 🖥️ '), '🖥️');
  assert.equal(cleanEmoji('👨‍👩‍👧'), '👨‍👩‍👧');
  assert.equal(cleanEmoji('🇺🇦'), '🇺🇦');
  assert.equal(cleanEmoji('🎨⚡'), '🎨');
  for (const bad of ['', 'x', 'none', '12', '<b>', '💳 card', '#', null, 7]) assert.equal(cleanEmoji(bad), null, String(bad));
  for (const emoji of EMOJI_CHOICES) assert.equal(cleanEmoji(emoji), emoji, emoji);
});

test('top tags without a colour each take a different palette colour, by the order they were made in', () => {
  const board = { folders: [tag('a', null, { color: 'pink' }), tag('b'), tag('c'), tag('d')] };
  const looks = tagLooks(board);
  assert.deepEqual(looks.get('a'), { base: 'pink', shade: null, colorAuto: false, emoji: null, emojiAuto: true });
  assert.deepEqual(['b', 'c', 'd'].map((id) => looks.get(id).base), AUTO_COLORS.slice(1, 4));
  assert.ok(['b', 'c', 'd'].every((id) => looks.get(id).colorAuto && looks.get(id).shade === null));
});

test('choosing a colour for one tag never recolours another', () => {
  const folders = [tag('a'), tag('b'), tag('c'), tag('b1', 'b'), tag('c1', 'c')];
  const before = tagLooks({ folders });
  for (const color of ['red', 'blue', 'green', '#123456']) {
    const after = tagLooks({ folders: folders.map((f) => (f.id === 'a' ? { ...f, color } : f)) });
    for (const id of ['b', 'c', 'b1', 'c1']) assert.deepEqual(after.get(id), before.get(id), `${id} after a=${color}`);
  }
});

test('with more top tags than colours the palette goes round again', () => {
  const board = { folders: Array.from({ length: AUTO_COLORS.length + 2 }, (_, i) => tag(`t${i}`)) };
  const bases = [...tagLooks(board).values()].map((look) => look.base);
  assert.deepEqual(bases.slice(0, AUTO_COLORS.length), AUTO_COLORS);
  assert.deepEqual(bases.slice(AUTO_COLORS.length), AUTO_COLORS.slice(0, 2));
});

test('a subtag is a shade of its parent: the same colour, each sibling moved differently', () => {
  const board = { folders: [tag('top', null, { color: 'red' }), tag('one', 'top'), tag('two', 'top'), tag('three', 'top'), tag('deep', 'three')] };
  const looks = tagLooks(board);
  for (const id of ['one', 'two', 'three', 'deep']) {
    assert.equal(looks.get(id).base, 'red', id);
    assert.equal(looks.get(id).colorAuto, true, id);
    assert.ok(looks.get(id).shade, id);
  }
  const shades = ['one', 'two', 'three', 'deep'].map((id) => JSON.stringify(looks.get(id).shade));
  assert.equal(new Set(shades).size, 4);
  // A subtag of a subtag starts from its parent's shade and moves less far.
  const three = looks.get('three').shade;
  const deep = looks.get('deep').shade;
  assert.ok(Math.abs(deep.l - three.l) < Math.abs(looks.get('one').shade.l));
});

test('a subtag with its own colour starts a new family', () => {
  const board = { folders: [tag('top', null, { color: 'red' }), tag('own', 'top', { color: '#3366ff' }), tag('kid', 'own')] };
  const looks = tagLooks(board);
  assert.deepEqual({ base: looks.get('own').base, shade: looks.get('own').shade, auto: looks.get('own').colorAuto }, { base: '#3366ff', shade: null, auto: false });
  assert.equal(looks.get('kid').base, '#3366ff');
  assert.ok(looks.get('kid').shade);
});

test('deleting a tag never recolours the others; a deleted tag has no look', () => {
  const folders = [tag('a'), tag('b'), tag('c'), tag('b1', 'b'), tag('b2', 'b'), tag('b3', 'b')];
  const before = tagLooks({ folders });
  const after = tagLooks({ folders: folders.map((f) => (f.id === 'a' || f.id === 'b1' ? { ...f, deletedAt: '2026-02-01T00:00:00.000Z' } : f)) });
  assert.equal(after.has('a'), false);
  assert.equal(after.has('b1'), false);
  for (const id of ['b', 'c', 'b2', 'b3']) assert.deepEqual(after.get(id), before.get(id), id);
});

test('reordering tags does not recolour them (colour follows the order they were made in)', () => {
  const folders = [tag('a'), tag('b'), tag('c')];
  const before = tagLooks({ folders });
  const after = tagLooks({ folders: [folders[2], folders[0], folders[1]].map((f, order) => ({ ...f, order })) });
  for (const id of ['a', 'b', 'c']) assert.deepEqual(after.get(id), before.get(id), id);
});

test('emoji: chosen wins, "none" switches it off, otherwise guessed (unless guessing is off)', () => {
  const board = { folders: [
    tag('Billing'), tag('Camera', null, { icon: '🎬' }), tag('Sound', null, { icon: 'none' }), tag('Zxqv'), tag('Speed', null, { icon: 'not an emoji' }),
  ] };
  const looks = tagLooks(board);
  assert.deepEqual([looks.get('Billing').emoji, looks.get('Billing').emojiAuto], ['💳', true]);
  assert.deepEqual([looks.get('Camera').emoji, looks.get('Camera').emojiAuto], ['🎬', false]);
  assert.deepEqual([looks.get('Sound').emoji, looks.get('Sound').emojiAuto], [null, false]);
  assert.deepEqual([looks.get('Zxqv').emoji, looks.get('Zxqv').emojiAuto], [null, true]);
  assert.equal(looks.get('Speed').emoji, '⚡');
  const off = tagLooks(board, { guess: false });
  assert.equal(off.get('Billing').emoji, null);
  assert.equal(off.get('Camera').emoji, '🎬');
});

test('odd data does not break it: unknown parents, loops, missing fields, no board', () => {
  assert.equal(tagLooks(null).size, 0);
  assert.equal(tagLooks({}).size, 0);
  const looks = tagLooks({ folders: [
    tag('lost', 'nowhere'), tag('x', 'y'), tag('y', 'x'), { id: 'bare' }, null, tag('odd', null, { color: 'not-a-colour' }),
  ] });
  for (const id of ['lost', 'x', 'y', 'bare', 'odd']) assert.ok(looks.get(id)?.base, id);
  assert.equal(looks.get('odd').colorAuto, true);
});

test('the page context carries the looks, and can switch guessing off', () => {
  const board = { folders: [tag('Billing')], stages: [], threads: {}, notes: [] };
  assert.equal(buildContext({ threads: [], projects: [], board }).looks.get('Billing').emoji, '💳');
  assert.equal(buildContext({ threads: [], projects: [], board, tagEmoji: false }).looks.get('Billing').emoji, null);
});

test('a tag that was just made (no date yet) does not push the colours of the others along', () => {
  const folders = [tag('a'), tag('b'), tag('b1', 'b')];
  const before = tagLooks({ folders });
  const after = tagLooks({ folders: [...folders, tag('tmp_new', null, { createdAt: null }), tag('tmp_kid', 'b', { createdAt: null })] });
  for (const id of ['a', 'b', 'b1']) assert.deepEqual(after.get(id), before.get(id), id);
  assert.equal(after.get('tmp_new').base, AUTO_COLORS[2]);
});

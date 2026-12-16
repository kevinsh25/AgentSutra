import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capitalize, truncate } from '../src/text.mjs';

test('capitalize upper-cases the first letter', () => {
  assert.equal(capitalize('hello'), 'Hello');
  assert.equal(capitalize(''), '');
});

test('truncate leaves short text alone', () => {
  assert.equal(truncate('short', 10), 'short');
  assert.equal(truncate('exactly10!', 10), 'exactly10!');
});

test('truncate shortens long text to at most max characters, ending in an ellipsis', () => {
  assert.equal(truncate('The quick brown fox', 10), 'The quick…');
  assert.equal(truncate('abcdefghij', 5), 'abcd…');
});

test('truncate drops spaces before the ellipsis', () => {
  assert.equal(truncate('one two three', 9), 'one two…');
});

test('truncate takes a custom suffix that counts towards the limit', () => {
  assert.equal(truncate('abcdefghij', 6, '...'), 'abc...');
});

test('truncate with a limit smaller than the suffix returns the start of the suffix', () => {
  assert.equal(truncate('abcdefghij', 2, '...'), '..');
});

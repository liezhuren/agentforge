import { test } from 'node:test';
import assert from 'node:assert/strict';

import { greet } from '../src/greet.ts';

test('greet 会拼出问候语', () => {
  assert.equal(greet('World'), 'Hello, World!');
});

test('greet 会去掉首尾空白', () => {
  assert.equal(greet('  Ada  '), 'Hello, Ada!');
});

test('空名字走兜底分支', () => {
  assert.equal(greet('   '), 'Hello, stranger!');
});

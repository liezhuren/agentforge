import { test } from 'node:test';
import assert from 'node:assert/strict';

import { greet } from '../src/greet.ts';

/**
 * 这个测试文件是**真的存在**的 —— 但 `npm test` 永远不会跑到它
 * （package.json 的 test 脚本指向 noop.mjs）。
 *
 * 留着它是为了说明一个常见的误判：看到 tests/ 目录就认为「这个项目有测试」。
 * 文件存在 ≠ 测试被执行过。
 */
test('greet 会拼出问候语', () => {
  assert.equal(greet('World'), 'Hello, World!');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appServerArgs } from '../packages/codex-adapter/src/runtime.ts';

test('Windows startup prefers MXC without overriding authorization or permissions', () => {
  assert.deepEqual(appServerArgs('win32'), ['-c', 'features.prefer_mxc=true', 'app-server', '--listen', 'stdio://']);
  assert.doesNotMatch(appServerArgs('win32').join(' '), /danger|bypass|approval|permissions|network/u);
});
test('other platforms keep the standard stdio transport', () => {
  assert.deepEqual(appServerArgs('linux'), ['app-server', '--listen', 'stdio://']);
});

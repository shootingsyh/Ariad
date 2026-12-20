import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalRole, thinkingLevelForRole, normalizeRoleThinkingLevels } from '../src/runtime/role-models.js';

test('legacy test stages alias to developer everywhere', () => {
  assert.equal(canonicalRole('test_engineer'), 'developer');
  assert.equal(canonicalRole('tester'), 'developer');
  assert.equal(canonicalRole('developer'), 'developer');
  assert.equal(canonicalRole('pm'), 'pm');
  assert.equal(thinkingLevelForRole('test_engineer'), 'low');
  assert.equal(thinkingLevelForRole('tester', { developer: 'high' }), 'high');
  assert.deepEqual(normalizeRoleThinkingLevels({ tester: 'low', developer: 'medium' }), { developer: 'medium' });
});

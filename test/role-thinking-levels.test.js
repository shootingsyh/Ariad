import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRoleThinkingLevels, thinkingLevelForRole } from '../src/runtime/role-models.js';

test('defaults: developer/reviewer low, pm/tech_lead/debugger medium', () => {
  assert.equal(thinkingLevelForRole('developer'), 'low');
  assert.equal(thinkingLevelForRole('reviewer'), 'low');
  assert.equal(thinkingLevelForRole('ux_reviewer'), 'low');
  assert.equal(thinkingLevelForRole('pm'), 'medium');
  assert.equal(thinkingLevelForRole('tech_lead'), 'medium');
  assert.equal(thinkingLevelForRole('project_debugger'), 'medium');
});

test('manifest overrides win per role', () => {
  assert.equal(thinkingLevelForRole('developer', { developer: 'high' }), 'high');
  assert.equal(thinkingLevelForRole('reviewer', { developer: 'high' }), 'low');
});

test('normalize validates roles and levels', () => {
  assert.deepEqual(normalizeRoleThinkingLevels({ pm: 'LOW' }), { pm: 'low' });
  assert.throws(() => normalizeRoleThinkingLevels({ nope: 'low' }), /unknown Ariad thinking-level role/);
  assert.throws(() => normalizeRoleThinkingLevels({ pm: 'turbo' }), /must be one of/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { Check } from 'typebox/value';

import {
  createResultSubmissionGuard,
  piDeclaredRoleResultToolSchema,
  piRoleResultToolSchema,
  MAX_CONSECUTIVE_INVALID_RESULT_SUBMISSIONS,
} from '../src/runtime/pi-agent-session-provider.js';

// A reviewer payload whose checkUpdates status is outside done|not_done
// must be invalid under the schema the model is shown.
const incidentPayload = {
  outcome: 'PASS',
  summary: 'reviewed',
  result: { checkUpdates: [{ checkId: 'c1', status: 'probably' }] },
};

const validTesterPayload = {
  outcome: 'PASS',
  summary: 'reviewed',
  result: { checkUpdates: [{ checkId: 'c1', status: 'done', reason: 'unit tests pass' }] },
};

test('the incident payload is invalid under the schema the model is shown', () => {
  assert.equal(Check(piDeclaredRoleResultToolSchema('reviewer'), incidentPayload), false);
  assert.equal(Check(piRoleResultToolSchema('reviewer'), incidentPayload), false);
  assert.equal(Check(piDeclaredRoleResultToolSchema('reviewer'), validTesterPayload), true);
});

test('guard trips after the configured number of consecutive invalid submissions', () => {
  const guard = createResultSubmissionGuard('reviewer', 3);
  const first = guard.validate(incidentPayload);
  assert.equal(first.ok, false);
  assert.equal(first.tripped, false);
  assert.ok(first.detail.length > 0);
  assert.equal(guard.validate(incidentPayload).tripped, false);
  const third = guard.validate(incidentPayload);
  assert.equal(third.ok, false);
  assert.equal(third.tripped, true);
  assert.equal(third.invalidCount, 3);
});

test('a valid submission resets the consecutive-invalid count', () => {
  const guard = createResultSubmissionGuard('reviewer', 3);
  guard.validate(incidentPayload);
  guard.validate(incidentPayload);
  assert.equal(guard.validate(validTesterPayload).ok, true);
  const after = guard.validate(incidentPayload);
  assert.equal(after.invalidCount, 1);
  assert.equal(after.tripped, false);
});

test('the default breaker limit is a small finite number', () => {
  assert.ok(Number.isInteger(MAX_CONSECUTIVE_INVALID_RESULT_SUBMISSIONS));
  assert.ok(MAX_CONSECUTIVE_INVALID_RESULT_SUBMISSIONS >= 2);
  assert.ok(MAX_CONSECUTIVE_INVALID_RESULT_SUBMISSIONS <= 20);
});

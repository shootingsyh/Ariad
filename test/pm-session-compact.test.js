import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { maybeCompactPersistentSessionBeforeRun, maybeCompactPmSessionBeforeRun, sessionCompactRatio, pmSessionCompactRatio, SESSION_COMPACT_RATIO, PM_SESSION_COMPACT_RATIO, rotateOversizedPersistentSession, sessionMaxBytes, SESSION_MAX_BYTES } from '../src/runtime/pi-agent-session-provider.js';
const maybeCompactPmSessionBeforeRunUnderTest = maybeCompactPersistentSessionBeforeRun;

function fakeSession({ tokens, contextWindow = 1000, compactError = null } = {}) {
  const state = { compactCalls: 0 };
  return {
    state,
    getContextUsage() {
      return tokens == null ? { tokens: null, contextWindow } : { tokens, contextWindow };
    },
    async compact() {
      state.compactCalls += 1;
      if (compactError) throw compactError;
    },
  };
}

const pmSpec = { role: 'pm', sessionPolicy: 'persistent', projectId: 'P1', taskId: 'T1' };

test('pm persistent session over 70% of the model window compacts before the run', async () => {
  const session = fakeSession({ tokens: 800 });
  assert.equal(await maybeCompactPmSessionBeforeRun(session, pmSpec), true);
  assert.equal(session.state.compactCalls, 1);
});

test('pm persistent session at exactly 70% does not compact (must exceed)', async () => {
  const session = fakeSession({ tokens: 700 });
  assert.equal(await maybeCompactPmSessionBeforeRun(session, pmSpec), false);
  assert.equal(session.state.compactCalls, 0);
});

test('pm persistent session under threshold does not compact', async () => {
  const session = fakeSession({ tokens: 300 });
  assert.equal(await maybeCompactPmSessionBeforeRun(session, pmSpec), false);
  assert.equal(session.state.compactCalls, 0);
});

test('unguarded roles never compact through this guard', async () => {
  const session = fakeSession({ tokens: 990 });
  // tech_lead is guarded since the TL general agent runs a
  // batch-persistent session (2026-12-19); a fresh TL session and
  // other roles never compact through this guard.
  assert.equal(await maybeCompactPmSessionBeforeRun(session, { role: 'tech_lead', sessionPolicy: 'fresh' }), false);
  assert.equal(await maybeCompactPmSessionBeforeRun(session, { role: 'developer', sessionPolicy: 'persistent' }), false);
  assert.equal(session.state.compactCalls, 0);
});

test('project_debugger persistent session over 70% compacts before the run', async () => {
  const session = fakeSession({ tokens: 850 });
  const spec = { role: 'project_debugger', sessionPolicy: 'persistent', projectId: 'P1', taskId: 'T9' };
  assert.equal(await maybeCompactPmSessionBeforeRun(session, spec), true);
  assert.equal(session.state.compactCalls, 1);
});

test('project_debugger persistent session under threshold does not compact', async () => {
  const session = fakeSession({ tokens: 400 });
  const spec = { role: 'project_debugger', sessionPolicy: 'persistent', projectId: 'P1', taskId: 'T9' };
  assert.equal(await maybeCompactPmSessionBeforeRun(session, spec), false);
  assert.equal(session.state.compactCalls, 0);
});

test('legacy pm-named exports remain aliases of the generalized guard', () => {
  assert.equal(maybeCompactPmSessionBeforeRun, maybeCompactPmSessionBeforeRunUnderTest);
  assert.equal(pmSessionCompactRatio, sessionCompactRatio);
  assert.equal(PM_SESSION_COMPACT_RATIO, SESSION_COMPACT_RATIO);
});

test('fresh pm sessions do not compact through this guard', async () => {
  const session = fakeSession({ tokens: 990 });
  assert.equal(await maybeCompactPmSessionBeforeRun(session, { role: 'pm', sessionPolicy: 'fresh' }), false);
  assert.equal(session.state.compactCalls, 0);
});

test('unknown context usage skips compaction', async () => {
  const session = fakeSession({ tokens: null });
  assert.equal(await maybeCompactPmSessionBeforeRun(session, pmSpec), false);
  assert.equal(session.state.compactCalls, 0);
});

test('a failing compaction returns false instead of throwing into the run', async () => {
  const session = fakeSession({ tokens: 900, compactError: new Error('boom') });
  assert.equal(await maybeCompactPmSessionBeforeRun(session, pmSpec), false);
  assert.equal(session.state.compactCalls, 1);
});

test('ratio honours ARIAD_SESSION_COMPACT_RATIO / legacy ARIAD_PM_COMPACT_RATIO and falls back to 0.7', () => {
  assert.equal(SESSION_COMPACT_RATIO, 0.7);
  assert.equal(sessionCompactRatio({}), 0.7);
  assert.equal(sessionCompactRatio({ ARIAD_SESSION_COMPACT_RATIO: '0.5' }), 0.5);
  assert.equal(sessionCompactRatio({ ARIAD_PM_COMPACT_RATIO: '0.6' }), 0.6);
  assert.equal(sessionCompactRatio({ ARIAD_SESSION_COMPACT_RATIO: '0.5', ARIAD_PM_COMPACT_RATIO: '0.6' }), 0.5);
  assert.equal(sessionCompactRatio({ ARIAD_SESSION_COMPACT_RATIO: '2' }), 0.7);
  assert.equal(sessionCompactRatio({ ARIAD_SESSION_COMPACT_RATIO: 'abc' }), 0.7);
});

test('custom ratio option is honoured', async () => {
  const session = fakeSession({ tokens: 600 });
  assert.equal(await maybeCompactPmSessionBeforeRun(session, pmSpec, { ratio: 0.5 }), true);
  assert.equal(session.state.compactCalls, 1);
});

// Persistent-session hard bound (2026-12-10): compaction is a provider
// call and can fail permanently once the transcript outgrows the
// summarization input limit; rotation archives the oversized
// transcript so the role starts fresh instead of dying every run.

function sessionDirWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-session-rotate-'));
  for (const { name, bytes, mtime } of files) {
    const path = join(dir, name);
    writeFileSync(path, 'x'.repeat(bytes));
    utimesSync(path, mtime, mtime);
  }
  return dir;
}

test('oversized newest transcript rotates: every transcript archived', () => {
  const dir = sessionDirWith([
    { name: 'old.jsonl', bytes: 100, mtime: new Date('2026-01-01T00:00:00Z') },
    { name: 'new.jsonl', bytes: 5000, mtime: new Date('2026-01-02T00:00:00Z') },
  ]);
  try {
    assert.equal(rotateOversizedPersistentSession(dir, { maxBytes: 1000 }), true);
    const names = readdirSync(dir).sort();
    assert.equal(names.length, 2);
    assert.ok(names.every(name => name.includes('.archived-') && !name.endsWith('.jsonl')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('transcript under the cap does not rotate', () => {
  const dir = sessionDirWith([
    { name: 'new.jsonl', bytes: 500, mtime: new Date('2026-01-02T00:00:00Z') },
  ]);
  try {
    assert.equal(rotateOversizedPersistentSession(dir, { maxBytes: 1000 }), false);
    assert.deepEqual(readdirSync(dir), ['new.jsonl']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only the newest transcript decides: a huge older file does not rotate a fresh session', () => {
  const dir = sessionDirWith([
    { name: 'old.jsonl', bytes: 5000, mtime: new Date('2026-01-01T00:00:00Z') },
    { name: 'new.jsonl', bytes: 100, mtime: new Date('2026-01-02T00:00:00Z') },
  ]);
  try {
    assert.equal(rotateOversizedPersistentSession(dir, { maxBytes: 1000 }), false);
    assert.deepEqual(readdirSync(dir).sort(), ['new.jsonl', 'old.jsonl']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('missing or empty session dir does not rotate or throw', () => {
  assert.equal(rotateOversizedPersistentSession(join(tmpdir(), 'ariad-no-such-dir-xyz'), { maxBytes: 1000 }), false);
  const dir = sessionDirWith([]);
  try {
    assert.equal(rotateOversizedPersistentSession(dir, { maxBytes: 1000 }), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sessionMaxBytes honours ARIAD_SESSION_MAX_BYTES and falls back to the default cap', () => {
  assert.equal(SESSION_MAX_BYTES, 8 * 1024 * 1024);
  assert.equal(sessionMaxBytes({}), SESSION_MAX_BYTES);
  assert.equal(sessionMaxBytes({ ARIAD_SESSION_MAX_BYTES: String(16 * 1024 * 1024) }), 16 * 1024 * 1024);
  assert.equal(sessionMaxBytes({ ARIAD_SESSION_MAX_BYTES: '10' }), SESSION_MAX_BYTES);
  assert.equal(sessionMaxBytes({ ARIAD_SESSION_MAX_BYTES: 'abc' }), SESSION_MAX_BYTES);
});

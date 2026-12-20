// Sweep accounting (owner design, 2026-11-22): the accounting is
// DERIVED from the draft's diff against its base version - never
// authored by the Tech Lead, and no longer gated on a hand-written
// list. (History: from b9da159 to 2026-11-22 the Tech Lead had to
// author a complete sweep accounting in its result, and the plan
// validator rejected batches whose final Tech Lead result lacked
// one - SWEEP_ACCOUNTING_INCOMPLETE. SRPG batch-234 showed the
// failure mode: the accounting described the draft the Tech Lead
// MEANT to write, a repair round rebuilt the draft without the
// change, and the batch promoted an unchanged tree. The derived
// accounting below is computed from the diff itself, so it cannot
// disagree with what would actually land.)

export const SWEEP_AUTHORSHIP_PURPOSES = ['TL_PLANNING'];


// The batch's Tech Lead authorship results, read from the v2 store:
// the TL general agent wake record's submissions in this batch. Only
// tasks with a recorded ROLE_RESULT count; the latest such result
// per task wins. Validation runs inline in the TL submission
// transition, after the ROLE_RESULT is recorded, so the current
// submission is already in history when this scan runs.
export function authorshipResultsForBatch(store, task) {
  const batchId = task?.input?.planningBatchId;
  if (!batchId || typeof store?.listAllTasks !== 'function') return [];
  return (store.listAllTasks(task.projectId) ?? [])
    .filter(t => t?.input?.planningBatchId === batchId && SWEEP_AUTHORSHIP_PURPOSES.includes(t?.input?.purpose))
    .map(t => {
      const entry = [...(t.history ?? [])].reverse().find(h => h?.type === 'ROLE_RESULT');
      return entry ? { taskId: t.id, result: entry.result ?? null } : null;
    })
    .filter(item => item && item.result != null);
}

// Derived sweep accounting (owner design, 2026-11-22): the accounting is
// COMPUTED from the draft's actual diff against its base version, never
// authored by the Tech Lead. Every pre-existing task is accounted for by
// construction: removed -> retired, field-changed -> revised (reason
// names the changed fields), untouched -> non-conflicting; tasks the
// draft adds are listed as created. Reviewers judge these dispositions
// against the batch's purpose; there is no hand-written list to lose.
export function derivedSweepAccounting(diff, baseTaskIds) {
  const entries = [];
  const changed = diff?.detail?.tasks ?? {};
  const removed = new Set(diff?.tasks?.removed ?? []);
  for (const id of baseTaskIds ?? []) {
    if (removed.has(id)) {
      entries.push({ taskId: id, disposition: 'retired', reason: 'removed by the draft' });
    } else if (changed[id]) {
      entries.push({ taskId: id, disposition: 'revised', reason: `fields changed: ${Object.keys(changed[id]).join(', ')}` });
    } else {
      entries.push({ taskId: id, disposition: 'non-conflicting', reason: 'unchanged by the draft' });
    }
  }
  for (const id of diff?.tasks?.added ?? []) {
    entries.push({ taskId: id, disposition: 'created', reason: 'new in the draft' });
  }
  return entries;
}

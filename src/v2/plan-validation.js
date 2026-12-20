/** Deterministic plan validation, extracted from the plan_validator
 * role so the Tech Lead general agent's submission path and the
 * sub-plan validator share one verdict function. Pure over the store
 * and the open DB draft: no LLM, no task creation. Returns
 * { outcome: 'PASS'|'NOT_PASS', result: { valid, plan, error, errorCode } }. */
import { join } from 'node:path';
import { validatePlanAutonomy } from './autonomy.js';
import { evaluateIssueAssignment } from './issue-assignment.js';
import { planningBatchRequests } from './planning-helpers.js';
import { planPathOfRequest } from './plan-entry.js';
import { docsRegimeAdopted, requirementsStatus } from './project-docs.js';
import { authorshipResultsForBatch } from './sweep-accounting.js';
import { VersionedStore } from './versioned-store.js';

// Feature-phase validation (three-pass pipeline): passes 1 and 2 land
// feature contracts and documents before any task tree exists, so the
// full-draft verdict does not apply yet. A phase draft passes when its
// contracts are structurally valid and every contract this draft adds
// or changes already carries its feature document and index entry.
// Task-tree problems are expected at this point - pass 3 owns the task
// tree - and are reported as deferred advisories, not failures.
// The full validation still runs on the finished plan.
function validateFeaturePhase({ store, task, validatorProject }) {
  const phase = task.input?.phase === 'nonfunctional' ? 'nonfunctional' : 'functional';
  const fail = (error, errorCode) => ({
    outcome: 'NOT_PASS',
    result: { valid: false, plan: null, phase, error, errorCode },
  });
  const draftStore = new VersionedStore(store.filePath ?? join(validatorProject.workspace, '.ariad', 'state.db'));
  try {
    const draft = draftStore.getOpenDraft();
    if (!draft) {
      return fail('NO_OPEN_DRAFT: this is a DB-first (versionedTree) project - author the feature tree into a database draft with the ariad_tree_patch tool (openDraft, then applyOps) before validation', 'NO_OPEN_DRAFT');
    }
    const contracts = draftStore.listSpecContracts(draft.version);
    if (!contracts.length) {
      return fail('FEATURE_DRAFT_EMPTY: the open DB draft contains no feature contracts - author the feature tree into it with ariad_tree_patch applyOps before validation', 'FEATURE_DRAFT_EMPTY');
    }
    const { errors: allErrors, inherited: inheritedErrors } = draftStore.newVersionErrors(draft.version);
    const isContractError = e => e.startsWith('contract ') || e.includes('feature tree cycle');
    const contractErrors = allErrors.filter(isContractError);
    if (contractErrors.length) {
      return fail('DRAFT_INVALID: ' + contractErrors.join('; '), 'DRAFT_INVALID');
    }
    try {
      const diff = draftStore.diffDraft();
      validateFeatureDocs(validatorProject.workspace, {
        changedNodeIds: [...diff.contracts.added, ...diff.contracts.changed],
        removedNodeIds: diff.contracts.removed,
      });
    } catch (error) {
      return fail(error?.message ?? String(error), error?.code ?? 'PROJECT_DOCS_INCOMPLETE');
    }
    return {
      outcome: 'PASS',
      result: {
        valid: true,
        phase,
        plan: {
          source: 'db-draft-features',
          version: draft.version,
          phase,
          contractCount: contracts.length,
          taskCount: draftStore.listSpecTasks(draft.version).length,
          taskErrorsDeferredToTaskPass: allErrors.filter(e => !isContractError(e)),
          legacyInheritedErrors: inheritedErrors,
        },
        error: null,
        errorCode: null,
      },
    };
  } finally {
    draftStore.close();
  }
};

export function validatePlanDraft({ store, task, project: validatorProject, uxReviewEnabled = false, artPipelineEnabled = false }) {
// DB-first validation (the only validation since 2026-10-31):
// the verdict rests on the open DB draft alone.
  // Requirements gate, front-moved from promotion (design
  // 2026-10-31): a DB draft is validated only against
  // human-approved requirements, so a decomposition can no
  // longer be built and reviewed on unfinalized ground. PM
  // authors the document; the human approves it (hash-pinned).
  if (docsRegimeAdopted(validatorProject.workspace)) {
    const reqStatus = requirementsStatus(validatorProject.workspace);
    if (!reqStatus.exists) {
      return {
        outcome: 'NOT_PASS',
        result: { valid: false, plan: null, error: 'REQUIREMENTS_NOT_FINALIZED: .ariad/docs/REQUIREMENTS.md is missing \u2014 PM must author the version requirements document (reverse-engineering a baseline from the implemented state when none exists) and a human must approve it before a DB draft can be validated', errorCode: 'REQUIREMENTS_NOT_FINALIZED' },
      };
    }
    if (!reqStatus.approved) {
      return {
        outcome: 'NOT_PASS',
        result: { valid: false, plan: null, error: 'REQUIREMENTS_NOT_APPROVED: the requirements document was edited after approval (or never approved) \u2014 a human must approve it (ariad project approve-requirements) before a DB draft can be validated', errorCode: 'REQUIREMENTS_NOT_APPROVED' },
      };
    }
  }
  const draftStore = new VersionedStore(store.filePath ?? join(validatorProject.workspace, '.ariad', 'state.db'));
  try {
    const draft = draftStore.getOpenDraft();
    if (!draft) {
      return {
        outcome: 'NOT_PASS',
        result: { valid: false, plan: null, error: 'NO_OPEN_DRAFT: this is a DB-first (versionedTree) project - the plan must be authored into a database draft with the ariad_tree_patch tool (openDraft, then applyOps); planner artifact files alone cannot be promoted', errorCode: 'NO_OPEN_DRAFT' },
      };
    }
    const draftTasks = draftStore.listSpecTasks(draft.version);
    const draftContracts = draftStore.listSpecContracts(draft.version);
    if (draftTasks.length === 0) {
      return {
        outcome: 'NOT_PASS',
        result: { valid: false, plan: null, error: 'DRAFT_EMPTY: the open DB draft contains no tasks - author the tree into it with ariad_tree_patch applyOps before validation', errorCode: 'DRAFT_EMPTY' },
      };
    }
    const { errors: draftErrors, inherited: legacyInheritedErrors } = draftStore.newVersionErrors(draft.version, { requireUxDecision: uxReviewEnabled, requireArtContracts: artPipelineEnabled, requireCheckCoverage: true });
    // Takeover provenance gate (owner, 2026-12-19): a tree built on
    // the takeover path must say where every check came from, in the
    // diff itself. An unmarked check would read as required behavior
    // when it may only be behavior the existing code happens to have.
    const batchRequestsForProvenance = planningBatchRequests(store, task);
    const provenancePaths = new Set(batchRequestsForProvenance.map(item => planPathOfRequest(item.request)));
    if (provenancePaths.has('takeover') || provenancePaths.has('iterate')) {
      // On iterate only NEW checks are held to the marker: the
      // completed baseline tree predates provenance and stays as-is.
      const prodCheckKeys = new Set();
      if (!provenancePaths.has('takeover')) {
        const prodVersion = draftStore.getProdVersion();
        if (prodVersion != null) {
          for (const contract of draftStore.listSpecContracts(prodVersion)) {
            for (const check of contract.checks ?? []) prodCheckKeys.add(`${contract.id}:${check.id}`);
          }
        }
      }
      for (const contract of draftContracts) {
        if ((contract.nodeType ?? contract.kind) !== 'feature') continue;
        for (const check of contract.checks ?? []) {
          if (!check.source && !prodCheckKeys.has(`${contract.id}:${check.id}`)) {
            draftErrors.push(`contract ${contract.id}: check ${check.id} has no source marker - new checks on the takeover/iterate path must declare source requirements|code-inferred (code-inferred also confidence "low")`);
          }
        }
      }
    }
    if (draftErrors.length) {
      return {
        outcome: 'NOT_PASS',
        result: { valid: false, plan: null, error: 'DRAFT_INVALID: ' + draftErrors.join('; '), errorCode: 'DRAFT_INVALID' },
      };
    }
    // Autonomy policy, carried into the DB-first validator: a
    // plan may not require external/manual human labor unless
    // the human explicitly requested it.
    try {
      validatePlanAutonomy({ tasks: draftTasks }, planningBatchRequests(store, task));
    } catch (error) {
      return {
        outcome: 'NOT_PASS',
        result: { valid: false, plan: null, error: error?.message ?? String(error), errorCode: error?.code ?? 'INVALID_AUTONOMY_REQUIREMENT' },
      };
    }
    // Sweep accounting (owner design, 2026-11-22): the
    // accounting is no longer authored by the Tech Lead or gated
    // here. It is DERIVED from the draft diff and attached to
    // the PASS plan below; reviewers judge the diff itself.
    // Issue assignment gate (2026-11-16): in a batch that
    // triages issues, the batch's final Tech Lead result must
    // disposition every triaged issue, and every task ID it
    // claims as an assignee must exist - in this draft or
    // among the project's live tasks (inserted fix tasks
    // live outside the spec). An unverified claim is how
    // SRPG batch-79 lost T-fix-troops-down-dimension-gate:
    // decompose claimed it, the PM accepted, it existed
    // nowhere, and the issue sat TRIAGED_UNASSIGNED.
    if (typeof store?.listAllTasks === 'function') {
      const batchRequests = planningBatchRequests(store, task);
      if (batchRequests.some(item => item?.request?.purpose === 'TRIAGE_AND_ASSIGN_ISSUE')) {
        const liveTaskIds = (store.listAllTasks(task.projectId) ?? []).map(t => t.id).filter(Boolean);
        const verdict = evaluateIssueAssignment({
          requests: batchRequests,
          authorshipResults: authorshipResultsForBatch(store, task),
          draftTaskIds: draftTasks.map(t => t.id).filter(Boolean),
          liveTaskIds,
        });
        if (!verdict.ok) {
          return {
            outcome: 'NOT_PASS',
            result: { valid: false, plan: null, error: `${verdict.code}: ${verdict.error}`, errorCode: verdict.code },
          };
        }
      }
    }
    // DB-first verdict rests on the draft alone: do not fall
    // through to the on-disk planner bundle below - it is a
    // legacy medium for versioned projects and a stale bundle
    // must not fail a valid draft (SRPG, 2026-10-31).
    // The PASS result carries only a stub (owner design,
    // 2026-11-22): the plan lives in the versioned store,
    // and the PM payload builder loads the full draft
    // from the store by version at dispatch time
    // (planPayloadFromStore) - reviewers judge the diff
    // and read the complete draft text from the workspace
    // file it names when they need it; no validator task
    // archives another copy of the tree.
    const planDiff = draftStore.diffDraft();
    return {
      outcome: 'PASS',
      result: { valid: true, plan: { source: 'db-draft', version: draft.version, taskCount: draftTasks.length, diffHash: planDiff.diffHash, legacyInheritedErrors }, error: null, errorCode: null },
    };
  } finally {
    draftStore.close();
  }
}

import { isDeliveryKind, TASK_KINDS } from './control-task-policy.js';
import { executorTransitionFromResult } from './role-executor-transition.js';
import { acceptanceCriterionIds } from './acceptance.js';
import { taskHasArtistFlow } from './planning-helpers.js';

// Milestone owns role transitions. Never interpret a failed or unknown result
// as PASS. Tester evidence and reviewer source-control checks remain enforced
// by their respective role-result producer and afterPersist hooks.
function failureCount(task) {
  let count = 0;
  for (let i = (task.history ?? []).length - 1; i >= 0; i--) {
    const entry = task.history[i];
    if (entry?.type !== 'ROLE_RESULT') continue;
    if (entry.role === 'project_debugger' && entry.outcome === 'WRONG_IMPLEMENTATION_APPROACH') break;
    if (['tester', 'reviewer', 'ux_reviewer'].includes(entry.role) && entry.outcome === 'NOT_PASS') count++;
  }
  return count;
}

// The stage a delivery task returns to when a route sends it back to
// production: developer for code tasks, artist for ART_TASKs (an art
// task has no developer stage anywhere in its flow).
function homeStageFor(kind) {
  return kind === TASK_KINDS.ART_TASK ? 'artist' : 'developer';
}

// Owner rule (2026-11-03): a project_debugger diagnosis is carried into a
// developer work order automatically - execution continues with the
// diagnosis as guidance instead of parking at a human gate. The carry is
// bounded: after DEBUGGER_AUTO_CARRY_LIMIT consecutive auto-carries for a
// task (reset by a PASS or a human decision) the diagnosis parks as
// NEEDS_HUMAN, matching the standing rule that only a system that stays
// broken after retries, or a requirements problem, calls the human. A
// debugger may also set result.operatorRequired=true when the fix is
// genuinely outside project roles' power (operator must personally repair
// infrastructure, credentials, or model/provider policy); that parks
// immediately.
export const DEBUGGER_AUTO_CARRY_LIMIT = 2;

export function debuggerAutoCarries(task) {
  let count = 0;
  const history = task?.history ?? [];
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (!entry) continue;
    if (entry.type === 'HUMAN_DECISION') break;
    if (entry.type === 'ROLE_RESULT' && entry.outcome === 'PASS') break;
    if (entry.type === 'DEBUGGER_ROUTE' && entry.autoCarried === true) count++;
  }
  return count;
}

export function debuggerAutoCarry(task, result) {
  return ['SYSTEM_RUNTIME_FAILURE', 'MODEL_CAPABILITY_MISMATCH'].includes(result?.outcome)
    && result?.result?.operatorRequired !== true
    && debuggerAutoCarries(task) < DEBUGGER_AUTO_CARRY_LIMIT;
}

// A blocked PLANNING task has no delivery stages: its recovery route is
// the planning stage that owns its purpose (the stage the planner flow
// created it with), so a re-run re-enters the planning flow where the
// task left off. Verdicts that ask for a product or requirements
// decision cannot be expressed as a planning stage; those park the
// planning task at its human gate instead (see the blockedRoute patch
// in the project_debugger case below).
export function plannerHomeStage(purpose) {
  if (purpose === 'PLANNER_PM_REVIEW' || purpose === 'REQUIREMENTS_AUTHORING') return 'pm';
  if (typeof purpose === 'string' && purpose.includes('VALIDATE')) return 'plan_validator';
  if (typeof purpose === 'string' && purpose.includes('CRITIC')) return 'tech_lead_critic';
  return 'tech_lead';
}

function consecutiveRoleFailures(task, role) {
  let count = 0;
  for (let i = (task.history ?? []).length - 1; i >= 0; i--) {
    const entry = task.history[i];
    if (entry?.type !== 'ROLE_RESULT') continue;
    if (entry.role === role && entry.outcome !== 'PASS') count++;
    else if (entry.role === role && entry.outcome === 'PASS') break;
    else if (entry.role === 'project_debugger') break;
  }
  return count;
}

// Owner rule (2026-11-19): full-journey cases are end-of-line verification.
// A full journey revalidates the whole product surface, so its verdict is
// invalidated by every later change still queued behind the task under test.
// Such cases are reserved for integration/release tasks, where they run once
// after the small changes have landed. Ordinary tasks verify with
// scope-limited cases for the surfaces they touch.
//
// The classification is declared, never sniffed from project file names:
// the plan schema reserves the executionScope tag 'full-journey', and the
// Test Engineer must tag every whole-product journey case with it (the
// Test Engineer prompt states the rule). The validator enforces the tier
// mechanically; what counts as a journey in a given project is that
// project's own business, not platform knowledge.
//
// Owner refinement (2026-11-22): the gate classifies declared execution,
// not scenario shape. A case may follow the full journey's shape on any
// task when everything outside the task's own scope is mocked and the
// real application process is never launched for those parts; executed
// that way the case is scope-limited and carries no 'full-journey' tag.
export const FULL_JOURNEY_SCOPE_TAG = 'full-journey';

export function isFullJourneyCase(c) {
  if (!c || typeof c !== 'object') return false;
  const scope = Array.isArray(c.executionScope) ? c.executionScope : [];
  return scope.includes(FULL_JOURNEY_SCOPE_TAG);
}

export function isIntegrationOrReleaseTask(task) {
  if (task?.taskKind === TASK_KINDS.INTEGRATION_TASK) return true;
  return /release/i.test(String(task?.id ?? ''));
}

// The full-journey gate exists to force a review before an ordinary task
// spends a whole-product run. The project debugger is that review: when a
// task has escalated and the debugger returns RETRY_WITH_GUIDANCE (approach
// sound, one guided retry), its DEBUGGER_ROUTE entry in the task history is
// the authorization for the journey case it approved. Without this, the
// guided retry routes back to the developer, the Test Engineer resubmits
// the same necessary journey case, validation rejects it again, and the
// escalation loops into the same wall until the task parks at a human gate
// (2026-11-21: a task whose only decisive verification was a supported-entry
// journey an ordinary task may not declare).
export function debuggerAuthorizedFullJourney(task) {
  return (task?.history ?? []).some(entry =>
    entry?.type === 'DEBUGGER_ROUTE' && entry?.diagnosis === 'RETRY_WITH_GUIDANCE');
}

export function testPlanValidationIssues(task, result) {
  const cases = result.result?.testPlan?.testCases;
  const criteria = acceptanceCriterionIds(task);
  const errors = [];
  if (!Array.isArray(cases) || !cases.length) return ['testPlan.testCases must contain at least one test'];
  for (const [i, c] of cases.entries()) {
    if (!c || typeof c.entry !== 'string' || !c.entry.trim() || typeof c.command !== 'string' || !c.command.trim() || !Array.isArray(c.covers) || !Array.isArray(c.executionScope)) errors.push('testCases[' + i + '] requires entry, command, covers and executionScope');
    else for (const id of c.covers) if (!criteria.includes(id)) errors.push('testCases[' + i + '].covers invalid criterion ' + JSON.stringify(id) + '; allowed: ' + criteria.join(', '));
  }
  if (!isIntegrationOrReleaseTask(task) && !debuggerAuthorizedFullJourney(task)) {
    for (const [i, c] of cases.entries()) {
      if (isFullJourneyCase(c)) errors.push('testCases[' + i + '] (' + (c.id ?? c.entry) + ') is a full-journey case; full journeys are reserved for integration/release tasks - replace it with scope-limited cases for the surfaces this task changes, or keep the journey shape with everything outside its own scope mocked (the real application process is never launched for out-of-scope surfaces) and drop the reserved full-journey tag');
    }
  }
  for (const id of criteria) if (!cases.some(c => c?.covers?.includes(id))) errors.push('missing coverage for ' + id);
  return errors;
}

export function milestoneResultTransition(task, result, { uxReviewEnabled = false } = {}) {
  const kind = task.taskKind;
  const diagnostic = kind === TASK_KINDS.DIAGNOSTIC && task.stage === 'project_debugger';
  if (!isDeliveryKind(kind) && !diagnostic) return null;
  const outcome = result?.outcome;
  let signal;
  switch (task.stage) {
    case 'artist': {
      // Only ART_TASKs route their artist stage through this executor;
      // on ordinary tasks the artist stage keeps its role transition.
      if (kind !== TASK_KINDS.ART_TASK) return null;
      // Owner rule (2026-12-19): art produced by the operator through
      // the external provider (external-submit, operatorSubmit) is
      // trusted as-is and skips art_reviewer adjudication. Only the
      // operatorSubmit marker takes this route - an artist bound to a
      // model provider never sets it, so its PASS still goes to
      // ART_REVIEW exactly as before.
      if (outcome === 'PASS' && result?.result?.operatorSubmit === true) {
        return {
          state: 'DONE',
          transitionHistory: {
            type: 'EXTERNAL_OPERATOR_ACCEPTED', role: 'artist',
            summary: 'Operator-submitted external art accepted without art_reviewer adjudication (owner rule 2026-12-19).',
            submittedBy: result.result.submittedBy ?? null,
            at: new Date().toISOString(),
          },
        };
      }
      signal = outcome === 'PASS' ? 'PASS' : 'ESCALATE';
      break;
    }
    case 'art_reviewer': {
      if (kind !== TASK_KINDS.ART_TASK) return null;
      if (outcome === 'CONTRACT_DEFECT') {
        // An under-specified contract is a planning defect, not an
        // artist failure (art pipeline design v2): park the task for a
        // Tech Lead replan that repairs the contract, mirroring the
        // debugger TASK_TOO_LARGE route below.
        return {
          state: 'WAITING_REPLAN', stage: 'artist',
          planningRequest: {
            id: 'art-contract-replan:' + task.id + ':' + task.version,
            request: {
              purpose: 'REPLAN_TASK', taskId: task.id,
              diagnosis: result.result ?? { summary: result.summary ?? null },
            },
          },
          transitionHistory: {
            type: 'ART_CONTRACT_DEFECT', role: 'art_reviewer',
            summary: result.summary ?? 'Art contract is under-specified; returned to the Tech Lead as a planning defect.',
            at: new Date().toISOString(),
          },
        };
      }
      signal = outcome === 'PASS' ? 'PASS'
        : outcome === 'NOT_PASS' && consecutiveRoleFailures(task, 'art_reviewer') < 3 ? 'RETRY' : 'ESCALATE';
      break;
    }
    case 'developer':
      signal = outcome === 'PASS' ? 'PASS'
        : outcome === 'NOT_PASS' && consecutiveRoleFailures(task, 'developer') < 3 ? 'RETRY' : 'ESCALATE';
      break;
    case 'test_engineer':
      signal = outcome === 'PASS'
        ? (testPlanValidationIssues(task, result).length === 0 ? 'PASS'
          : (task.history ?? []).filter(h => h.type === 'TEST_PLAN_VALIDATION_FAILED').length < 2 ? 'FIX_PLAN' : 'ESCALATE')
        : (failureCount(task) >= 3 ? 'ESCALATE' : 'RETRY');
      break;
    case 'tester':
      signal = outcome === 'PASS' ? 'PASS'
        : outcome === 'NOT_PASS' && result.result?.testPlanInvalid === true ? 'REPLAN_TESTS'
        : outcome === 'NOT_PASS' && failureCount(task) < 3 ? 'RETRY' : 'ESCALATE';
      break;
    case 'reviewer':
      signal = outcome === 'PASS'
        ? (uxReviewEnabled && task.ux?.required === true ? 'UX_REVIEW' : 'PASS')
        : outcome === 'NOT_PASS' && failureCount(task) < 3 ? 'RETRY' : 'ESCALATE';
      break;
    case 'ux_reviewer':
      signal = outcome === 'PASS' ? 'PASS'
        : outcome === 'NOT_PASS' && failureCount(task) < 3
          ? (taskHasArtistFlow(task) ? 'RETRY_ARTIST' : 'RETRY') : 'ESCALATE';
      break;
    case 'project_debugger': {
      // A separate diagnostic task may need to mutate its blocked task.
      // Replanning also enqueues work. Preserve those side effects until
      // they are migrated into an atomic executor operation.
      if (outcome === 'PARK_UNTIL_PREREQUISITES') {
        // Park is a machine verdict, not prose (owner brief, 2026-12-03):
        // the task is sound and correctly scoped, but it cannot pass
        // until prerequisite work owned elsewhere completes or
        // publishes its evidence. It parks in WAITING_REPLAN with NO
        // planning request - there is nothing to replan - and the
        // scheduler releases it once its prerequisites (the debugger's
        // named prerequisiteTaskIds, else its dependsOn plus
        // parentage-derived prerequisites) are all DONE/SKIPPED.
        // TASK_TOO_LARGE stays the split verdict; a park verdict never
        // shares that diagnosis.
        const blockedTaskId = task.input?.blockedTaskId ?? null;
        const history = {
          type: 'DEBUGGER_ROUTE', role: 'project_debugger', route: 'parked',
          diagnosis: outcome,
          guidance: result.result?.guidance ?? result.summary ?? null,
          ...(Array.isArray(result.result?.prerequisiteTaskIds) ? { prerequisiteTaskIds: result.result.prerequisiteTaskIds } : {}),
          ...(blockedTaskId ? { source: 'system_block_diagnosis' } : {}),
          at: new Date().toISOString(),
        };
        if (blockedTaskId && task.input?.blockedTaskKind === TASK_KINDS.PLANNING) {
          return {
            state: 'DONE',
            blockedRoute: {
              taskId: blockedTaskId,
              patch: { stage: 'tech_lead', state: 'READY', execution: null },
              history,
            },
            transitionHistory: null,
          };
        }
        return {
          ...(blockedTaskId ? { state: 'DONE', blockedRoute: {
            taskId: blockedTaskId,
            patch: { stage: homeStageFor(task.input?.blockedTaskKind), state: 'WAITING_REPLAN', execution: null },
            history,
          } } : { state: 'WAITING_REPLAN', stage: homeStageFor(kind) }),
          transitionHistory: blockedTaskId ? null : history,
        };
      }
      if (outcome === 'TASK_TOO_LARGE') {
        const blockedTaskId = task.input?.blockedTaskId ?? null;
        const targetTaskId = blockedTaskId ?? task.id;
        const history = {
          type: 'DEBUGGER_ROUTE', role: 'project_debugger', route: 'tech_lead',
          diagnosis: outcome, guidance: result.result?.guidance ?? result.summary ?? null,
          ...(blockedTaskId ? { source: 'system_block_diagnosis' } : {}),
          at: new Date().toISOString(),
        };
        if (blockedTaskId && task.input?.blockedTaskKind === TASK_KINDS.PLANNING) {
          // A planning task owns no delivery work to replan: its tech
          // lead re-runs the step with the split proposal as guidance.
          return {
            state: 'DONE',
            blockedRoute: {
              taskId: blockedTaskId,
              patch: { stage: 'tech_lead', state: 'READY', execution: null },
              history,
            },
            transitionHistory: null,
          };
        }
        return {
          ...(blockedTaskId ? { state: 'DONE', blockedRoute: {
            taskId: blockedTaskId,
            patch: { stage: homeStageFor(task.input?.blockedTaskKind), state: 'WAITING_REPLAN', execution: null },
            history,
          } } : { state: 'WAITING_REPLAN', stage: homeStageFor(kind) }),
          planningRequest: {
            id: 'debugger-replan:' + task.id + ':' + task.version,
            request: { purpose: 'REPLAN_TASK', taskId: targetTaskId, diagnosis: result.result ?? result },
          },
          transitionHistory: blockedTaskId ? null : history,
        };
      }
      const autoCarry = debuggerAutoCarry(task, result);
      if (outcome === 'WRONG_IMPLEMENTATION_APPROACH') signal = 'REPAIRED';
      // RETRY_WITH_GUIDANCE is the bounded-repair verdict (approach sound,
      // one guided retry): it rides the REPAIRED route, but only with the
      // guidance actually attached - a guideless retry falls to ROUTE_PM.
      else if (outcome === 'RETRY_WITH_GUIDANCE' && typeof result.result?.guidance === 'string' && result.result.guidance.trim()) signal = 'REPAIRED';
      else if (outcome === 'ASSET_ISSUE') signal = 'ROUTE_ARTIST';
      else if (['REQUIREMENT_DECISION_REQUIRED', 'UNKNOWN_PROJECT_CAUSE'].includes(outcome)) signal = 'ROUTE_PM';
      else if (['SYSTEM_RUNTIME_FAILURE', 'MODEL_CAPABILITY_MISMATCH'].includes(outcome)) signal = autoCarry ? 'REPAIRED' : 'NEEDS_HUMAN';
      else signal = 'ROUTE_PM';
      const transition = executorTransitionFromResult(diagnostic
        ? { ...task, taskKind: TASK_KINDS.MILESTONE_TASK } : task, signal);
      const targetKind = task.input?.blockedTaskId ? task.input?.blockedTaskKind : kind;
      const route = { REPAIRED: homeStageFor(targetKind), ROUTE_ARTIST: 'artist', ROUTE_PM: 'pm' }[signal];
      const blockedTaskId = task.input?.blockedTaskId ?? null;
      const blockedPlanning = blockedTaskId != null
        && task.input?.blockedTaskKind === TASK_KINDS.PLANNING;
      // A planning task blocked at the project_debugger stage already
      // received the in-flow debugger's terminal diagnosis on a payload
      // the gate rejected; re-running the purpose home stage (for a
      // VALIDATE purpose, the plan validator) only rechecks the unchanged
      // payload and loops until the auto-carry budget exhausts
      // (2026-12-10 batch-774-775 ISSUE_DISPOSITION_MISSING). The repair
      // belongs to the payload's author, mirroring the in-flow debugger
      // recovery route. A task blocked at its home stage (session death)
      // still re-runs that stage.
      const blockedRouteStage = blockedPlanning && signal === 'REPAIRED'
        ? (task.input?.blockedTaskStage === 'project_debugger'
          ? 'tech_lead'
          : plannerHomeStage(task.input?.blockedTaskPurpose))
        : route;
      const blockedPatch = !route ? null
        : blockedPlanning && signal !== 'REPAIRED'
          ? { state: 'NEEDS_HUMAN', execution: null }
          : { stage: blockedRouteStage, state: 'READY', execution: null };
      const blockedRoute = blockedTaskId && blockedPatch ? {
        taskId: blockedTaskId,
        patch: blockedPatch,
        history: {
          type: 'DEBUGGER_ROUTE', role: 'project_debugger', route: blockedRouteStage,
          diagnosis: outcome ?? 'UNKNOWN',
          guidance: result.result?.guidance ?? (autoCarry ? (result.summary ?? result.result?.reason ?? null) : null),
          ...(autoCarry ? {
            autoCarried: true,
            summary: result.summary ?? result.result?.reason ?? null,
            evidence: result.result?.evidence ?? [],
            affectedComponent: result.result?.affectedComponent ?? null,
          } : {}),
          ...(blockedPlanning && signal !== 'REPAIRED' ? {
            summary: result.summary ?? result.result?.reason ?? null,
            questions: result.result?.questions ?? [],
          } : {}),
          source: 'system_block_diagnosis', at: new Date().toISOString(),
        },
      } : null;
      return {
        ...(blockedRoute ? { state: 'DONE', blockedRoute } : transition.patch),
        transitionHistory: signal === 'NEEDS_HUMAN' ? {
          type: 'SYSTEM_DIAGNOSIS', role: 'project_debugger', blockedTaskId,
          diagnosis: outcome, summary: result.summary ?? result.result?.reason ?? 'Execution failure requires operator action.',
          evidence: result.result?.evidence ?? [],
          affectedComponent: result.result?.affectedComponent ?? null,
          guidance: result.result?.guidance ?? null,
          questions: ['Review the diagnosis, repair the runtime/model policy as appropriate, then explicitly resume the project.'],
          at: new Date().toISOString(),
        } : {
          type: 'DEBUGGER_ROUTE', role: 'project_debugger', route: blockedRouteStage,
          diagnosis: outcome ?? 'UNKNOWN',
          guidance: result.result?.guidance ?? (autoCarry ? (result.summary ?? result.result?.reason ?? null) : null),
          ...(blockedRouteStage === 'pm' ? { summary: result.summary ?? result.result?.reason ?? null } : {}),
          ...(autoCarry ? {
            autoCarried: true,
            summary: result.summary ?? result.result?.reason ?? null,
            evidence: result.result?.evidence ?? [],
            affectedComponent: result.result?.affectedComponent ?? null,
          } : {}),
          at: new Date().toISOString(),
        },
      };
    }
    default:
      // Debugger's product/requirement decisions require the existing explicit
      // PM/TL routing; do not invent a generic automatic repair verdict.
      return null;
  }
  const patch = executorTransitionFromResult(task, signal)?.patch ?? null;
  if (kind === TASK_KINDS.ART_TASK && task.stage === 'artist' && signal === 'ESCALATE') {
    // Keep the history contract of the artist role transition this
    // executor replaces for ART_TASKs: capability gaps are named, not
    // buried in a generic escalation.
    return { ...(patch ?? {}), transitionHistory: {
      type: outcome === 'NEEDS_CAPABILITY' ? 'CAPABILITY_REQUIRED' : 'ARTIST_REPAIR_FAILED',
      role: 'artist',
      summary: result.summary ?? 'Artist could not complete the required production.',
      ...(outcome === 'NEEDS_CAPABILITY'
        ? {
            missingCapabilities: result.result?.missingCapabilities ?? [],
            recommendations: result.result?.recommendations ?? [],
          }
        : {}),
      at: new Date().toISOString(),
    } };
  }
  if (signal === 'FIX_PLAN') return { ...patch, transitionHistory: {
    type: 'TEST_PLAN_VALIDATION_FAILED', role: 'test_engineer',
    errors: testPlanValidationIssues(task, result), at: new Date().toISOString(),
  } };
  return patch;
}

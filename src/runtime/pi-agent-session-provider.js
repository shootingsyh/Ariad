import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent';
import { bundledSkillPaths, bundledSkillsCatalog, deliverySystemPrompt } from './bundled-skills.js';
import { Type } from 'typebox';
import { Check, Errors } from 'typebox/value';
import { buildStandaloneRolePrompt } from './role-run-prompt.js';
import { validateTestPlanCoverage } from './test-plan-coverage.js';
import { migrateLegacyPiAuth } from './pi-auth-migration.js';
import { registerAriadProjectTools } from './pi-project-tools.js';
import { managedBashCheckIntervalMs, registerManagedBashTools, sweepManagedBashOrphans } from './managed-bash.js';

import {
  piToolsForTask,
  buildAriadPiModelsConfig,
  ariadPiPaths,
  resolveAriadPiModelRef,
} from './pi-runtime-config.js';
import { globalPiModelsPath, readPiModelsConfig } from './config-service.js';

const RESULT_TOOL = 'ariad_role_result';
const DELIVERY_ROLES = new Set(['developer', 'test_engineer', 'tester', 'artist', 'reviewer', 'ux_reviewer', 'art_reviewer']);
const REVIEWER_MUTATING_TOOLS = new Set(['edit', 'write', 'ariad_memory_write']);
// The only sessions allowed to write the human-approved requirements
// document: the PM, while running a requirements-authoring task.
const REQUIREMENTS_AUTHOR_PURPOSES = new Set(['REQUIREMENTS_AUTHORING', 'LOCAL_REPLAN_REQUIREMENTS']);
export const ARIAD_DELIVERY_SYSTEM_PROMPT = 'You are an Ariad execution agent. The canonical task artifact in the user message is authoritative. Follow the active role protocol, obey runtime tool policy, use tools as needed, and finish by calling ariad_role_result exactly once. Your file writes are confined to this project workspace: never edit Ariad itself or other projects - report such defects instead of fixing them. Never open or modify the Ariad state databases (.ariad/*.db) or the human-approval ledger (.ariad/docs/approvals.json) through any tool or command: approvals are recorded only by the operator CLI, and task and plan data are changed only by the Tech Lead through the planning tools, so if a task appears to require a state-database change, escalate with ariad_report_issue instead of doing it yourself.';

// Codex quota failover lands on the local Glimmer service at xhigh
// reasoning: planning roles are the ones that fall back, and they get
// the local model's deepest setting. Ordinary sessions run medium.
const DEFAULT_CODEX_QUOTA_FALLBACK = 'museinference/glimmer_1_5';
const CODEX_QUOTA_FALLBACK_THINKING_LEVEL = 'xhigh';

/** Only a confirmed account usage/quota exhaustion triggers provider failover. */
export function isCodexQuotaExhaustion(error) {
  const message = String(error?.message ?? error ?? '');
  return /usage limit has been reached|usage limit reached|quota (?:has been )?exceeded|insufficient_quota|you(?:'ve| have) (?:hit|reached) (?:your|the) (?:ChatGPT )?(?:usage|weekly|monthly) limit/i.test(message);
}

function codexQuotaFallbackSpec(spec) {
  if (!String(spec.context?.roleModelRef ?? '').startsWith('openai-codex/')) return null;
  const alternate = process.env.ARIAD_CODEX_QUOTA_FALLBACK || DEFAULT_CODEX_QUOTA_FALLBACK;
  if (!alternate || alternate === spec.context.roleModelRef) return null;
  resolveAriadPiModelRef(alternate);
  return {
    ...spec,
    sessionPolicy: 'fresh', // Never poison the primary model's persistent session.
    attemptId: String(spec.attemptId ?? spec.taskId) + ':quota-fallback',
    context: {
      ...spec.context,
      thinkingLevel: CODEX_QUOTA_FALLBACK_THINKING_LEVEL,
      roleModelRef: alternate,
      roleModels: { ...(spec.context?.roleModels ?? {}), [spec.role]: alternate },
      sessionKey: null,
    },
  };
}


const ROLE_RESULT_OUTCOMES = Object.freeze({
  artist: ['PASS', 'NOT_PASS', 'NEEDS_CAPABILITY'],
  developer: ['PASS', 'NOT_PASS'],
  test_engineer: ['PASS', 'NOT_PASS'],
  tester: ['PASS', 'NOT_PASS'],
  reviewer: ['PASS', 'NOT_PASS'],
  ux_reviewer: ['PASS', 'NOT_PASS'],
  art_reviewer: ['PASS', 'NOT_PASS', 'CONTRACT_DEFECT'],
  project_debugger: [
    'RETRY_WITH_GUIDANCE',
    'WRONG_IMPLEMENTATION_APPROACH',
    'TASK_TOO_LARGE',
    'PARK_UNTIL_PREREQUISITES',
    'ASSET_ISSUE',
    'REQUIREMENT_DECISION_REQUIRED',
    'SYSTEM_RUNTIME_FAILURE',
    'MODEL_CAPABILITY_MISMATCH',
    'UNKNOWN_PROJECT_CAUSE',
  ],
  tech_lead: ['PLANNED', 'REPLANNED'],
  tech_lead_critic: ['CLEAN', 'MINOR_ONLY', 'ISSUES'],
  pm: ['PLAN_ACCEPTED', 'PLAN_REVISION_REQUIRED', 'PRODUCT_DECISION', 'NEEDS_HUMAN'],
  memory_curator: ['PASS', 'NOT_PASS'],
});

const anchorSchema = Type.Object({
  kind: Type.Union([Type.Literal('symbol'), Type.Literal('range')]),
  file: Type.String({ minLength: 1 }),
  symbol: Type.Optional(Type.String({ minLength: 1 })),
  startLine: Type.Optional(Type.Integer({ minimum: 1 })),
  endLine: Type.Optional(Type.Integer({ minimum: 1 })),
  // Tool-issued anchors (ariad_anchor_lookup) carry the hash pin and VALID
  // status they were resolved with; the schema must accept that canonical
  // shape verbatim.
  fileHash: Type.Optional(Type.String({ minLength: 1 })),
  status: Type.Optional(Type.String({ minLength: 1 })),
}, { additionalProperties: false });

const discoveredIssueSchema = Type.Object({
  title: Type.String({ minLength: 1 }),
  description: Type.String({ minLength: 1 }),
  severity: Type.Optional(Type.Union([
    Type.Literal('low'), Type.Literal('medium'), Type.Literal('high'), Type.Literal('critical'),
  ])),
  blocking: Type.Optional(Type.Boolean()),
  affectedComponent: Type.Optional(Type.String()),
  affectedInterface: Type.Optional(Type.String()),
  evidence: Type.Optional(Type.Array(Type.Any())),
  dedupeKey: Type.Optional(Type.String()),
}, { additionalProperties: false });

const commonFields = {
  summary: Type.String({ minLength: 1 }),
  keyPoints: Type.Optional(Type.Array(Type.String())),
  artifacts: Type.Optional(Type.Array(Type.String())),
};

function openResult(fields = {}) {
  return Type.Object(fields, { additionalProperties: true });
}

export function piRoleResultToolSchema(role) {
  const outcomes = ROLE_RESULT_OUTCOMES[role];
  const outcome = outcomes
    ? Type.Union(outcomes.map(value => Type.Literal(value)))
    : Type.String({ minLength: 1 });

  let result = Type.Optional(openResult());
  if (role === 'developer') {
    result = Type.Optional(openResult({
      discoveredIssues: Type.Optional(Type.Array(discoveredIssueSchema)),
      interfaceRealizations: Type.Array(Type.Object({
        interfaceId: Type.String({ minLength: 1 }),
        anchors: Type.Array(anchorSchema),
      }, { additionalProperties: false })),
    }));
  } else if (role === 'test_engineer') {
    result = Type.Object({
      testPlan: Type.Object({
        scope: Type.Array(Type.String()),
        excluded: Type.Array(Type.String()),
        testCases: Type.Array(Type.Object({
          id: Type.String({ minLength: 1 }),
          entry: Type.String({ minLength: 1 }),
          command: Type.String({ minLength: 1 }),
          covers: Type.Array(Type.String({ pattern: '^AC[1-9][0-9]*$' })),
          executionScope: Type.Array(Type.String()),
        }, { additionalProperties: true })),
        testRepairs: Type.Array(Type.Any()),
      }, { additionalProperties: true }),
      discoveredIssues: Type.Optional(Type.Array(discoveredIssueSchema)),
    }, { additionalProperties: true });
  } else if (role === 'tester') {
    result = Type.Object({
      discoveredIssues: Type.Optional(Type.Array(discoveredIssueSchema)),
      criteria: Type.Array(Type.Object({
        criterionId: Type.String({ minLength: 1 }),
        status: Type.Union([
          Type.Literal('SATISFIED'),
          Type.Literal('FAILED'),
          Type.Literal('UNVERIFIED'),
          Type.Literal('BLOCKED'),
        ]),
        evidenceType: Type.Union([
          Type.Literal('runtime'),
          Type.Literal('static'),
          Type.Literal('behavioral'),
          Type.Literal('proxy'),
          Type.Literal('manual'),
        ]),
        evidence: Type.Array(Type.Any()),
        reason: Type.String({ minLength: 1 }),
      }, { additionalProperties: false })),
      interfaceVerifications: Type.Array(Type.Object({
        interfaceId: Type.String({ minLength: 1 }),
        evidence: Type.Array(Type.Any()),
        anchors: Type.Optional(Type.Array(anchorSchema)),
      }, { additionalProperties: false })),
    }, { additionalProperties: true });
  } else if (role === 'reviewer') {
    result = Type.Optional(openResult({
      discoveredIssues: Type.Optional(Type.Array(discoveredIssueSchema)),
      interfaceReviews: Type.Array(Type.Object({
        interfaceId: Type.String({ minLength: 1 }),
        status: Type.Literal('APPROVED'),
        reason: Type.String({ minLength: 1 }),
      }, { additionalProperties: false })),
    }));
  } else if (role === 'tech_lead') {
    const stage = Type.Union([Type.Literal('RUN'), Type.Literal('SKIP')]);
    const route = Type.Object({
      requestType: Type.Union([
        Type.Literal('PLAN'), Type.Literal('REPLAN'),
        Type.Literal('TASK_SPLIT'), Type.Literal('TASK_REPAIR'),
        Type.Literal('INTERFACE_REPAIR'),
      ]),
      reason: Type.String({ minLength: 1 }),
      scope: Type.Object({
        featureRoots: Type.Array(Type.String({ minLength: 1 })),
        milestoneRoots: Type.Array(Type.String({ minLength: 1 })),
      }, { additionalProperties: false }),
      stages: Type.Object({ feature: stage, milestone: stage, interface: stage }, { additionalProperties: false }),
      constraints: Type.Optional(Type.Object({
        preserveCompletedTasks: Type.Optional(Type.Boolean()),
        preserveProductSemantics: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false })),
    }, { additionalProperties: false });
    result = Type.Optional(Type.Union([route, openResult()]));
  } else if (role === 'tech_lead_critic') {
    result = Type.Object({
      issues: Type.Array(Type.Object({
        severity: Type.Union([
          Type.Literal('error'),
          Type.Literal('major'),
          Type.Literal('minor'),
        ]),
        message: Type.String({ minLength: 1 }),
      }, { additionalProperties: false })),
      summary: Type.String({ minLength: 1 }),
    }, { additionalProperties: true });
  } else if (role === 'pm') {
    result = Type.Object({
      reason: Type.String({ minLength: 1 }),
      startDelivery: Type.Optional(Type.Boolean()),
      guidance: Type.Optional(Type.String()),
      decision: Type.Optional(Type.String()),
      customerOutcomeSummary: Type.Optional(Type.String()),
      questions: Type.Optional(Type.Array(Type.String())),
    }, { additionalProperties: true });
  }

  if (role === 'tech_lead') {
    return Type.Object({ outcome: Type.Union([Type.Literal('PLANNED'), Type.Literal('REPLANNED')]), ...commonFields, result: Type.Optional(openResult()) }, { additionalProperties: false });
  }
  return Type.Object({
    outcome,
    ...commonFields,
    result,
  }, { additionalProperties: false });
}

// The schema registered as the tool's parameters IS the schema that
// validates the submission (piRoleResultToolSchema). There is deliberately
// no second, divergent "declared" schema: on 2026-11-01 a tester session
// burned ~1000 submissions because the registered schema marked the
// tester's result.criteria Optional while the validation schema required
// it - the model followed the contract it was shown and was rejected by a
// hidden one. Per-role requiredness also replaces the former blanket rule
// that every delivery result carry all three interface seal slots: a
// role's result must carry the slots its own schema names (developer:
// interfaceRealizations; tester: criteria + interfaceVerifications;
// reviewer: interfaceReviews). Downstream seal validation tolerates the
// absence of slots a role does not own.
export function piDeclaredRoleResultToolSchema(role) {
  return piRoleResultToolSchema(role);
}

export const MAX_CONSECUTIVE_INVALID_RESULT_SUBMISSIONS = 5;

// Counts consecutive schema-invalid ariad_role_result submissions within
// one session. A model that cannot repair its submission from the
// validation detail would otherwise retry forever (observed: ~1000
// attempts); when the count reaches the limit the tool terminates the
// session without an accepted result, and the attempt then fails through
// the normal missing-result path instead of looping.
export function createResultSubmissionGuard(role, limit = MAX_CONSECUTIVE_INVALID_RESULT_SUBMISSIONS) {
  const schema = piRoleResultToolSchema(role);
  let invalidCount = 0;
  return {
    validate(params) {
      if (Check(schema, params)) {
        invalidCount = 0;
        return { ok: true, invalidCount };
      }
      invalidCount += 1;
      const detail = [...Errors(schema, params)]
        .slice(0, 8)
        .map(error => `${error.path || '/'}: ${error.message}`)
        .join('; ');
      return { ok: false, invalidCount, detail, tripped: invalidCount >= limit };
    },
  };
}


export const MAX_IDENTICAL_TOOL_CALL_STREAK = 6;
export const MAX_TOOL_CALLS_PER_RUN = 400;

// Per-run progress limits, overridable for tests/ops. The defaults are set
// from observed runs: a productive slow run is call-sparse (long model
// generations dominate), while a stuck run is call-dense.
export function runProgressGuardLimits(env = process.env) {
  const parse = (raw, fallback) => {
    const n = Number.parseInt(raw ?? '', 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    loopStreakLimit: parse(env.ARIAD_RUN_LOOP_STREAK, MAX_IDENTICAL_TOOL_CALL_STREAK),
    maxToolCalls: parse(env.ARIAD_RUN_MAX_TOOL_CALLS, MAX_TOOL_CALLS_PER_RUN),
  };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function shortHash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// Watches one run's tool traffic for the two shapes of a run that will
// never finish on its own:
// - LOOP: the same tool call with the same arguments returning the same
//   result, repeated back to back. The 2026-12-01 SRPG incident: a
//   developer session issued one identical bash probe 791 times over
//   ~8 hours; every compaction re-injected the same summary, so the loop
//   survived compaction and only an operator daemon restart stopped it.
// - BUDGET: a hard cap on tool calls per run, the backstop for varied
//   but equally progress-free call patterns.
// The guard only observes and records a trip verdict; the provider owns
// terminating the session (abort) and failing the attempt with the
// verdict as the failure, so diagnosis routes it like any runtime
// failure. The result tool is excluded: its repeat submissions have
// their own guard (createResultSubmissionGuard).
export function createRunProgressGuard({ loopStreakLimit = MAX_IDENTICAL_TOOL_CALL_STREAK, maxToolCalls = MAX_TOOL_CALLS_PER_RUN } = {}) {
  let totalCalls = 0;
  let lastPairHash = null;
  let lastToolName = null;
  let streak = 0;
  let tripped = null;
  return {
    noteToolCall(toolName, input) {
      totalCalls += 1;
      if (!tripped && totalCalls > maxToolCalls) {
        tripped = {
          kind: 'ARIAD_RUN_BUDGET_EXCEEDED',
          detail: `run exceeded ${maxToolCalls} tool calls without submitting a result (last tool: ${toolName}); the run is terminated as progress-free`,
        };
      }
      return tripped;
    },
    noteToolResult(toolName, input, resultText, isError) {
      const pairHash = shortHash(toolName + '\n' + stableStringify(input ?? {}) + '\n' + (isError ? 'error' : 'ok') + '\n' + (resultText ?? ''));
      if (pairHash === lastPairHash) {
        streak += 1;
      } else {
        lastPairHash = pairHash;
        lastToolName = toolName;
        streak = 1;
      }
      if (!tripped && streak >= loopStreakLimit) {
        tripped = {
          kind: 'ARIAD_LOOP_DETECTED',
          detail: `tool ${lastToolName} was called ${streak} times in a row with identical arguments and identical results; the run is terminated as stuck`,
        };
      }
      return tripped;
    },
    get tripped() { return tripped; },
    snapshot() { return { totalCalls, streak, tripped }; },
  };
}

const BASH_DEVICE_ALLOWLIST = new Set(['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr']);
const REVIEWER_GIT_VERBS = new Set(['status', 'diff', 'add', 'commit', 'push', 'log', 'show']);

function bashTokens(command) {
  return (String(command).match(/"[^"]*"|'[^']*'|[^\s;|&<>()]+/g) ?? [])
    .map(token => token.replace(/^["']|["']$/g, ''));
}

/**
 * Deterministic guardrail (not a sandbox): bash sessions run with the
 * project workspace as cwd, and commands must stay inside it. Absolute
 * paths outside the workspace are rejected — the failure this prevents
 * is a role scanning or reading the host (`find /`, `cat /etc/...`).
 * An absolute path to an executable FILE is a program invocation (e.g.
 * a Godot binary) and is allowed; its arguments are still checked.
 */
export function bashConfinementViolation(command, workspace) {
  if (typeof command !== 'string' || typeof workspace !== 'string' || !workspace.trim()) return null;
  const root = workspace.replace(/\/+$/, '');
  if (/(^|[;&|]\s*)cd\s+(?:\.\.(?:\/|\s|$)|\.\.$)/.test(command)) {
    return 'cd .. leaves the workspace root';
  }
  const tokens = bashTokens(command);
  // Virtual cwd depth below the workspace root, moved only by cd inside
  // this same command. Relative path tokens resolve against it: a token
  // whose resolution climbs above the root escapes the workspace exactly
  // like an absolute path outside it (2026-11-21 incident: a delivery
  // session edited the Ariad repo through ../../ relative paths, which
  // the absolute-path check below never saw).
  let depth = 0;
  const normalize = (raw) => {
    let token = raw;
    const eq = token.lastIndexOf('=');
    if (eq > 0) token = token.slice(eq + 1);
    return token.replace(/[,;]+$/, '');
  };
  const walkRelative = (token, fromDepth) => {
    let d = fromDepth;
    for (const seg of token.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { d -= 1; if (d < 0) return -1; }
      else d += 1;
    }
    return d;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = normalize(tokens[i]);
    if (token === '~' || token.startsWith('~/') || token.startsWith('$HOME') || token.startsWith('${HOME}')) {
      return `home-relative path escapes the workspace: ${tokens[i]}`;
    }
    if (token === 'cd') {
      const target = i + 1 < tokens.length ? normalize(tokens[i + 1]) : null;
      if (target === null) return 'bare cd leaves the workspace (goes home)';
      if (target === '-') continue;
      i += 1; // the cd target is checked here, not again as a plain token
      if (target === '~' || target.startsWith('~/') || target.startsWith('$HOME') || target.startsWith('${HOME}')) {
        return `home-relative path escapes the workspace: ${target}`;
      }
      if (target.startsWith('/')) {
        if (target === root) { depth = 0; continue; }
        if (target.startsWith(`${root}/`)) { depth = target.slice(root.length + 1).split('/').filter(Boolean).length; continue; }
        return `absolute path outside the workspace: ${target}`;
      }
      const next = walkRelative(target, depth);
      if (next < 0) return `relative path escapes the workspace: ${target}`;
      depth = next;
      continue;
    }
    if (!token.startsWith('/')) {
      if (token.includes('/') && walkRelative(token, depth) < 0) {
        return `relative path escapes the workspace: ${tokens[i]}`;
      }
      continue;
    }
    if (token === '/') return 'filesystem root used as a path argument';
    if (token === root || token.startsWith(`${root}/`)) continue;
    if (BASH_DEVICE_ALLOWLIST.has(token) || token.startsWith('/dev/fd/')) continue;
    try {
      const stat = statSync(token);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) continue;
    } catch {}
    return `absolute path outside the workspace: ${token}`;
  }
  return null;
}



// Ariad state databases are never a bash target, in any mode: the
// file-tool branch protects them for edit/write, and this closes the
// same door for bash, where a role once edited the live store through
// a spawned interpreter and wedged the daemon's connection (2026-11-22
// tc6 incident). The scan is over the command text, so it stops the
// direct and improvised paths; the delivery prompt states the rule too.
const ARIAD_STATE_DB_BASH_RE = /\bstate2?\.db(?:-wal|-shm|-journal)?\b|\.ariad\/[^\s'"]*?\.db(?:-wal|-shm|-journal)?\b/i;

export function bashStateDbReference(command) {
  if (typeof command !== 'string') return null;
  const match = command.match(ARIAD_STATE_DB_BASH_RE);
  return match ? match[0] : null;
}

// The human-approval ledger gets the same bash treatment: a role
// session that cannot reach it through the file tools must not reach
// it through an interpreter either (2026-12-06: a planning session
// wrote a fabricated approval into it to pass its own gate).
const ARIAD_APPROVALS_BASH_RE = /\bapprovals\.json\b/i;

export function bashApprovalsReference(command) {
  if (typeof command !== 'string') return null;
  const match = command.match(ARIAD_APPROVALS_BASH_RE);
  return match ? match[0] : null;
}

export function deliveryToolPolicy(role, toolName, context = {}) {
  // Ariad state protection (2026-11-03 incident): a role session used the
  // built-in edit/write tools on .ariad/state2.db as a binary file and
  // zeroed the project's planning store, then reported the damage as a
  // successful repair. Built-in file tools must never read or write the
  // project's SQLite stores (any *.db / *.db-wal / *.db-shm /
  // *.db-journal under .ariad/), and the append-only audit logs
  // (debug-ops.jsonl, control-actions.jsonl) are write-protected for
  // role sessions. Reads of the audit logs stay allowed.
  if (toolName === 'read' || toolName === 'edit' || toolName === 'write') {
    const target = context.input?.path ?? context.input?.file_path ?? context.input?.filePath;
    if (typeof target === 'string' && target && context.workspace) {
      const abs = resolve(context.workspace, target);
      const rel = relative(context.workspace, abs).split('\\').join('/');
      // Workspace write boundary (2026-11-21 incident): a delivery
      // session repaired a defect in Ariad's own task-context serializer
      // by editing the Ariad repo directly. The defect was real, but
      // platform code is not the project's to change: role sessions may
      // only modify files inside their own project workspace. Reads stay
      // unrestricted (beyond the protections below) so a role can still
      // inspect referenced code before escalating; a defect that lives
      // outside the workspace is reported, not edited.
      if (toolName !== 'read' && (rel === '..' || rel.startsWith('../'))) {
        return { block: true, reason: `WORKSPACE_BOUNDARY: ${toolName} on ${target} is denied - role sessions may only modify files inside their project workspace (${context.workspace}). If the defect is in Ariad itself or in another project, report it (ariad_report_issue) or escalate instead of editing it.` };
      }
      const base = rel.split('/').pop() ?? '';
      const inAriad = rel === '.ariad' || rel.startsWith('.ariad/');
      const isDbFile = /\.db(?:-wal|-shm|-journal)?$/i.test(base);
      if (inAriad && isDbFile) {
        return { block: true, reason: `PROTECTED_ARIAD_STATE: ${toolName} on ${rel} is denied - Ariad state databases under .ariad/ are never file-tool targets (a direct binary edit corrupted a project store on 2026-11-03). Use the Ariad tools (ariad_tree_patch for the spec tree) instead.` };
      }
      const isAuditLog = base === 'debug-ops.jsonl' || base === 'control-actions.jsonl';
      if (inAriad && isAuditLog && toolName !== 'read') {
        return { block: true, reason: `PROTECTED_ARIAD_AUDIT: ${toolName} on ${rel} is denied - .ariad/${base} is an append-only audit log written only by the Ariad system, never by a role session.` };
      }
      // Approval ledger protection (2026-12-06 incident): a planning
      // session wrote a fabricated human approval for its own UX
      // design outline into .ariad/docs/approvals.json - approvedBy
      // 'human-cli', timestamped in the future - to pass the gate it
      // was supposed to stop at. The ledger is written only by the
      // operator CLI (recordRequirementsApproval /
      // recordUxDesignApproval in project-docs.js, which runs outside
      // role sessions); no role reads or writes it through tools.
      if (rel === '.ariad/docs/approvals.json') {
        return { block: true, reason: `PROTECTED_ARIAD_APPROVALS: ${toolName} on ${rel} is denied - the human-approval ledger is written only by the operator CLI (ariad project approve-requirements / approve-ux-design), never by a role session.` };
      }
      // Requirements document protection (2026-11-15 incident): the
      // human-approved REQUIREMENTS.md is hash-pinned (project-docs.js),
      // but planning sessions kept editing it to match a stale draft -
      // the Tech Lead rewrote it seconds after a human restore, and the
      // requirements gate bounced on every run. The document is authored
      // only by the PM inside a requirements-authoring task and takes
      // effect only after human approval; every other role session reads
      // it as the source of truth and never writes it.
      if (rel === '.ariad/docs/REQUIREMENTS.md' && toolName !== 'read') {
        const authoring = role === 'pm' && REQUIREMENTS_AUTHOR_PURPOSES.has(context.taskPurpose ?? null);
        if (!authoring) {
          return { block: true, reason: `PROTECTED_REQUIREMENTS_DOC: ${toolName} on ${rel} is denied - the requirements document is human-approved and hash-pinned; it is authored only by the PM in a requirements-authoring task and changes take effect only after human approval (ariad project approve-requirements). Plan from the approved text on disk; if the plan cannot follow it, escalate instead of editing the document.` };
        }
      }
    }
  }
  if ((role === 'reviewer' || role === 'ux_reviewer' || role === 'art_reviewer') && REVIEWER_MUTATING_TOOLS.has(toolName)) {
    return { block: true, reason: `Ariad reviewer runtime policy denies mutating tool: ${toolName}` };
  }
  if (toolName === 'bash') {
    const command = context.input?.command;
    if (role === 'reviewer' || role === 'ux_reviewer' || role === 'art_reviewer') {
      // Reviewer bash exists for git finalization only (see the reviewer
      // protocol): every command segment must be an allowed git call.
      if (typeof command !== 'string' || !command.trim()) {
        return { block: true, reason: 'Ariad reviewer runtime policy: bash is git-only and needs a command to evaluate' };
      }
      for (const segment of command.split(/[;|&\n]+/)) {
        const tokens = bashTokens(segment);
        if (tokens.length === 0) continue;
        if (tokens[0] !== 'git' || !REVIEWER_GIT_VERBS.has(tokens[1] ?? '')) {
          return { block: true, reason: `Ariad reviewer runtime policy: bash is git-only (status/diff/add/commit/push/log/show); denied segment: ${segment.trim().slice(0, 80)}` };
        }
      }
    }
    const violation = bashConfinementViolation(command, context.workspace);
    if (violation) {
      return { block: true, reason: `Ariad bash confinement: ${violation}. Stay inside the project workspace; use relative paths, ariad_code_search, or ariad_anchor_lookup for code lookup.` };
    }
    const dbRef = bashStateDbReference(command);
    if (dbRef) {
      return { block: true, reason: `PROTECTED_ARIAD_STATE: bash never touches the Ariad state database (${dbRef}). Task and plan data are changed only by the Tech Lead through the planning tools; if this task seems to require a state change, stop and escalate with ariad_report_issue instead.` };
    }
    const approvalsRef = bashApprovalsReference(command);
    if (approvalsRef) {
      return { block: true, reason: `PROTECTED_ARIAD_APPROVALS: bash never touches the human-approval ledger (${approvalsRef}). Approvals are recorded only by the operator CLI (ariad project approve-requirements / approve-ux-design); if this task seems to require an approval, stop and escalate instead.` };
    }
  }
  if (role === 'tech_lead' && (toolName === 'edit' || toolName === 'write')) {
    // Existing planner JSON is changed only through ariad_planner_patch:
    // a degenerate model generation must never land verbatim in a shared
    // planning artifact (2026-10-30 batch-52). New planner files may still
    // be created with write; once a file exists, edit is always denied and
    // write-overwrite is denied, so the patch tool is the only mutation
    // path (the Tech Lead has no bash or delete tool to bypass with).
    const target = context.input?.path ?? context.input?.file_path ?? context.input?.filePath;
    if (typeof target === 'string' && target && context.workspace) {
      const abs = resolve(context.workspace, target);
      const rel = relative(join(context.workspace, '.ariad', 'artifacts', 'planner'), abs);
      if (!rel.startsWith('..') && rel.endsWith('.json')) {
        const segments = rel.split('/');
        const guarded = segments[0] === 'milestones' || segments[0] === 'logical'
          || (segments[0] === 'interfaces' && (segments[1] === 'features' || segments[1] === 'milestones'));
        if (guarded && (toolName === 'edit' || existsSync(abs))) {
          return { block: true, reason: `Ariad planner policy: existing planner artifacts change only through ariad_planner_patch (structured ops, validated before write); direct ${toolName} on planner/${rel} is denied. Create new planner files with write, then patch them.` };
        }
      }
    }
  }
  return null;
}

/** Pi model discovery is per workspace, shared by concurrent role sessions.
 * Remote-provider runs must never erase local llama.cpp definitions. */
export function ensureLocalPiModelsConfig(path, roleModels) {
  const generated = buildAriadPiModelsConfig(roleModels);
  const generatedProviders = Object.entries(generated.providers ?? {});
  if (generatedProviders.length === 0) return false;
  let current = { providers: {} };
  if (existsSync(path)) current = JSON.parse(readFileSync(path, 'utf8'));
  // The user's global Pi configuration (maintained by the config UI /
  // CLI navigation layer) flows into every workspace: its providers are
  // the base, the workspace file's own entries override, and generated
  // llamacpp definitions fill the remaining gaps.
  const globalPath = globalPiModelsPath();
  if (resolve(path) !== resolve(globalPath)) {
    const globalConfig = readPiModelsConfig(globalPath);
    if (globalConfig?.providers) {
      current = {
        ...globalConfig,
        ...current,
        providers: { ...(globalConfig.providers ?? {}), ...(current.providers ?? {}) },
      };
    }
  }
  const providers = { ...(current.providers ?? {}) };
  for (const [provider, local] of generatedProviders) {
    const prior = providers[provider];
    const models = new Map((prior?.models ?? []).map(model => [model.id, model]));
    for (const model of local.models) models.set(model.id, model);
    providers[provider] = { ...prior, ...local, models: [...models.values()] };
  }
  const next = { ...current, providers };
  const content = JSON.stringify(next, null, 2) + '\n';
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return false;
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, 'utf8');
  renameSync(temporary, path);
  return true;
}

// Hard bound for persistent sessions (2026-12-10). Pre-run compaction
// (below) is the soft bound, but compaction is itself a provider
// call: when it fails (quota) the transcript keeps growing, and once
// it passes the provider's summarization input limit compaction can
// never succeed again - every later run dies on the context window
// and the role is permanently poisoned (project_debugger reached
// 28MB this way and froze SRPG planning for ~18h). Rotation is the
// provider-independent escape hatch: archive the oversized
// transcript and start the role fresh. Continuity is lost, but the
// task history a run needs is re-supplied in its prompt. The cap is
// overridable via ARIAD_SESSION_MAX_BYTES for operations.
export const SESSION_MAX_BYTES = 8 * 1024 * 1024;

export function sessionMaxBytes(env = process.env) {
  const parsed = Number(env?.ARIAD_SESSION_MAX_BYTES);
  if (Number.isFinite(parsed) && parsed >= 1024 * 1024) return parsed;
  return SESSION_MAX_BYTES;
}

export function rotateOversizedPersistentSession(sessionDir, { maxBytes = sessionMaxBytes() } = {}) {
  let files;
  try {
    files = readdirSync(sessionDir)
      .filter(file => file.endsWith('.jsonl'))
      .map(file => {
        const path = join(sessionDir, file);
        const stat = statSync(path);
        return { path, size: stat.size, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch { return false; }
  // continueRecent resumes the newest transcript; only its size can
  // poison the next run. When it is oversized, archive every
  // transcript in the dir so the role starts clean instead of
  // resuming an older slice of the same history.
  if (!files.length || files[0].size <= maxBytes) return false;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    for (const entry of files) renameSync(entry.path, `${entry.path}.archived-${stamp}`);
  } catch { return false; }
  return true;
}

export function piSessionManagerForSpec(spec, paths, workspace) {
  const persistent = spec.sessionPolicy === 'persistent';
  const identity = persistent
    ? String(spec.sessionKey ?? spec.context?.sessionKey ?? '').trim()
    : String(spec.attemptId ?? spec.runId ?? `${spec.projectId ?? 'project'}:${spec.taskId ?? 'task'}:${spec.role ?? 'role'}:${Date.now()}`);
  if (persistent && !identity) throw new Error(`Persistent Pi role ${spec.role} requires sessionKey`);

  const sessionHash = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  const scope = persistent ? 'persistent' : 'fresh';
  const sessionDir = join(paths.sessionsDir, scope, sessionHash);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'ariad-session.json'), JSON.stringify({
    projectId: spec.projectId ?? null,
    taskId: spec.taskId ?? null,
    role: spec.role ?? null,
    attemptId: spec.attemptId ?? null,
    sessionPolicy: persistent ? 'persistent' : 'fresh',
    sessionKey: persistent ? identity : null,
  }, null, 2) + '\n', 'utf8');

  if (persistent && rotateOversizedPersistentSession(sessionDir)) {
    console.warn(`[pi-session] ${spec.role} persistent session rotated (project=${spec.projectId ?? '?'} task=${spec.taskId ?? '?'}): transcript exceeded ${sessionMaxBytes()} bytes, archived and starting fresh`);
  }
  return persistent
    ? SessionManager.continueRecent(workspace, sessionDir)
    : SessionManager.create(workspace, sessionDir);
}

// Owner decision 2026-11-04: the persistent-session roles that stay
// persistent (PM, project debugger) must compact before a run once their
// context grows past 70% of the model window, so they can never reach
// the provider's hard context limit the way the pre-2026-11-04 persistent
// TL session did (TL now runs fresh per task instead). The threshold is
// overridable via ARIAD_SESSION_COMPACT_RATIO (legacy alias:
// ARIAD_PM_COMPACT_RATIO) for tests/operations.
export const SESSION_COMPACT_RATIO = 0.7;
export const PM_SESSION_COMPACT_RATIO = SESSION_COMPACT_RATIO;
const COMPACT_GUARDED_ROLES = new Set(['pm', 'project_debugger']);

export function sessionCompactRatio(env = process.env) {
  const parsed = Number(env?.ARIAD_SESSION_COMPACT_RATIO ?? env?.ARIAD_PM_COMPACT_RATIO);
  if (Number.isFinite(parsed) && parsed > 0.05 && parsed < 0.99) return parsed;
  return SESSION_COMPACT_RATIO;
}
export const pmSessionCompactRatio = sessionCompactRatio;

export async function maybeCompactPersistentSessionBeforeRun(session, spec, { ratio = sessionCompactRatio() } = {}) {
  if (!COMPACT_GUARDED_ROLES.has(spec?.role) || spec?.sessionPolicy !== 'persistent') return false;
  let usage = null;
  try { usage = session?.getContextUsage?.(); } catch { usage = null; }
  if (!usage || usage.tokens == null || !(usage.contextWindow > 0)) return false;
  if (usage.tokens <= ratio * usage.contextWindow) return false;
  try {
    await session.compact();
    console.log(`[pi-session] ${spec.role} persistent session compacted before run (project=${spec.projectId ?? '?'} task=${spec.taskId ?? '?'} context=${usage.tokens}/${usage.contextWindow})`);
    return true;
  } catch (err) {
    console.warn(`[pi-session] ${spec.role} session compaction failed (project=${spec.projectId ?? '?'} task=${spec.taskId ?? '?'}): ${err?.message ?? err}`);
    return false;
  }
}
export const maybeCompactPmSessionBeforeRun = maybeCompactPersistentSessionBeforeRun;

// The Pi SDK ships a built-in MCP extension, but the package exports do not
// expose the built-in extension registry, so Ariad loads the extension file
// from the installed package on disk. If the SDK layout ever changes, MCP
// support degrades to "no MCP tools" instead of breaking session creation.
export function bundledPiMcpExtensionPath() {
  try {
    const sdkMain = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const candidate = join(dirname(dirname(sdkMain)), 'dist', 'extensions', 'mcp', 'index.js');
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

// Per-project MCP servers live in the project's Pi agent dir (mcp.json,
// standard mcpServers shape). Ariad registers them with the SDK's MCP
// extension for the roles that may drive external tools; the extension owns
// the protocol, the connections and the tool declarations.
export function readProjectMcpServers(agentDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(agentDir, 'mcp.json'), 'utf8'));
    const servers = parsed?.mcpServers;
    if (!servers || typeof servers !== 'object') return [];
    return Object.entries(servers).filter(([, config]) => config && typeof config === 'object');
  } catch {
    return [];
  }
}

const MCP_ROLES = new Set(['artist']);

// Art pipeline (design v2): once a project enables the pipeline, the
// media production tools exist only inside ART_TASK executions - an
// ordinary task's artist stage no longer receives them. While the
// pipeline is dormant (the default) the historical behaviour is kept:
// every artist session receives the project's MCP servers.
export function mcpServersAllowedFor(spec) {
  if (!MCP_ROLES.has(spec?.role)) return false;
  if (spec?.context?.artPipelineEnabled !== true) return true;
  return spec?.taskKind === 'ART_TASK';
}

export async function createDefaultPiRunSession(spec) {
  const workspace = spec.workspace || process.cwd();
  const roleModels = spec.context?.roleModels ?? {};
  const modelRef = spec.context?.roleModelRef;
  if (!modelRef) throw new Error(`No explicit Ariad model configured for role ${spec.role}`);

  const target = resolveAriadPiModelRef(modelRef);
  const paths = ariadPiPaths(workspace);
  mkdirSync(paths.root, { recursive: true });
  if (!spec.context?.preservePiConfig) {
    migrateLegacyPiAuth(paths.authPath, { providers: [target.provider] });
  }
  if (!spec.context?.preservePiConfig) {
    ensureLocalPiModelsConfig(paths.modelsPath, roleModels);
  }

  const modelRuntime = await ModelRuntime.create({
    authPath: paths.authPath,
    modelsPath: paths.modelsPath,
    allowModelNetwork: true,
  });

  if (target.provider === 'meta' && process.env.META_API_KEY) {
    await modelRuntime.setRuntimeApiKey('meta', process.env.META_API_KEY);
  }

  const model = modelRuntime.getModel(target.provider, target.model);
  if (!model) {
    throw new Error(
      `MODEL_PROVIDER_UNAVAILABLE: provider=${target.provider} model=${target.model} configuredRef=${modelRef}`,
    );
  }

  let terminalResult = null;
  const resultSubmissionGuard = createResultSubmissionGuard(spec.role);
  const runProgressGuard = createRunProgressGuard(runProgressGuardLimits());
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
  });
  const mcpExtensionPath = bundledPiMcpExtensionPath();
  const mcpServers = mcpServersAllowedFor(spec) ? readProjectMcpServers(paths.root) : [];
  let managedBash = null;
  const loader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir: paths.root,
    settingsManager,
    noSkills: true,
    additionalSkillPaths: bundledSkillPaths(),
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...(mcpExtensionPath ? { additionalExtensionPaths: [mcpExtensionPath] } : {}),
    ...(DELIVERY_ROLES.has(spec.role) ? {
      systemPromptOverride: () => deliverySystemPrompt(ARIAD_DELIVERY_SYSTEM_PROMPT, bundledSkillsCatalog()),
      appendSystemPromptOverride: () => [],
    } : {}),
    extensionFactories: [(pi) => {
      registerAriadProjectTools(pi, {
        workspace,
        codeIntelligence: spec.codeIntelligence ?? null,
        projectStoreFile: spec.projectStoreFile ?? null,
        reportIssue: spec.reportIssue ?? null,
        insertTriagedFixTask: spec.insertTriagedFixTask ?? null,
        taskContext: { taskId: spec.taskId ?? null, role: spec.role ?? null, projectId: spec.projectId ?? null },
      });
      // Supervised bash (managed-bash.js) shadows the built-in bash in the
      // SDK tool registry for every session; the role allowlist still
      // decides which sessions actually see it.
      managedBash = registerManagedBashTools(pi, { workspace, checkIntervalMs: managedBashCheckIntervalMs() });
      for (const [name, config] of mcpServers) {
        try {
          pi.registerMcpServer(name, config);
        } catch {
          // A malformed server entry must never break session creation.
        }
      }
      // The tool policy (state/requirements protection, workspace write
      // boundary, bash confinement, reviewer limits) applies to every
      // role session, not only delivery/planning roles: a session's tool
      // surface is decided by its allowlist, but the policy floor is not.
      pi.on('tool_call', event => {
        if (!event?.parentToolCallId && event?.toolName !== RESULT_TOOL) {
          runProgressGuard.noteToolCall(event.toolName, event?.input ?? event?.args ?? {});
        }
        return deliveryToolPolicy(spec.role, event.toolName, { input: event?.input ?? event?.args ?? {}, workspace, taskPurpose: spec.context?.task?.purpose ?? null }) ?? undefined;
      });
      pi.on('tool_result', event => {
        if (event?.parentToolCallId || event?.toolName === RESULT_TOOL) return;
        const resultText = (Array.isArray(event.content) ? event.content : [])
          .map(part => (part?.type === 'text' ? String(part.text ?? '') : '[' + (part?.type ?? 'content') + ']'))
          .join('\n');
        runProgressGuard.noteToolResult(event.toolName, event?.input ?? {}, resultText, !!event.isError);
      });
      pi.registerTool({
        name: RESULT_TOOL,
        label: 'Ariad role result',
        description: 'Submit the authoritative structured result for this Ariad role. Arguments are strictly validated. Use only the outcome values and result shape allowed by this tool schema. This must be the final action.',
        parameters: piDeclaredRoleResultToolSchema(spec.role),
        async execute(_toolCallId, params) {
          const verdict = resultSubmissionGuard.validate(params);
          if (!verdict.ok) {
            if (verdict.tripped) {
              return {
                content: [{ type: 'text', text: `ARIAD_ROLE_RESULT_CIRCUIT_BREAKER: ${verdict.invalidCount} consecutive schema-invalid submissions of ${RESULT_TOOL} in this session; the session is terminated without an accepted result. Last validation detail: role=${spec.role}; ${verdict.detail}` }],
                details: { accepted: false, circuitBreaker: true, invalidSubmissions: verdict.invalidCount },
                terminate: true,
              };
            }
            throw new Error(`ARIAD_ROLE_RESULT_SCHEMA_INVALID: role=${spec.role}; ${verdict.detail}`);
          }
          if (spec.role === 'test_engineer' && params.outcome === 'PASS') {
            // The required ID set comes from the task spec's acceptance
            // criteria (stable AC1..ACn); resolveRequiredCriterionIds falls
            // back to deriving them from acceptanceCriteria when the caller
            // did not pre-derive the explicit list.
            validateTestPlanCoverage(spec.context?.task ?? {}, params.result?.testPlan?.testCases);
          }
          if (spec.role === 'pm' && params.outcome === 'NEEDS_HUMAN') {
            // Escalation whitelist: a human may only be summoned over the
            // requirements themselves, and only with concrete questions.
            const questions = params.result?.questions;
            if (!Array.isArray(questions) || !questions.some(q => typeof q === 'string' && q.trim())) {
              throw new Error('ARIAD_PM_HUMAN_ESCALATION_INVALID: NEEDS_HUMAN is reserved for problems with the requirements/goal themselves and requires concrete questions in result.questions. If the plan needs work, submit PLAN_REVISION_REQUIRED instead.');
            }
          }
          terminalResult = {
            outcome: params.outcome,
            summary: params.summary,
            keyPoints: params.keyPoints ?? [],
            artifacts: params.artifacts ?? [],
            result: params.result ?? null,
          };
          return {
            content: [{ type: 'text', text: 'Ariad role result accepted.' }],
            details: { accepted: true },
            terminate: true,
          };
        },
      });
    }],
  });
  await loader.reload();

  const sessionManager = piSessionManagerForSpec(spec, paths, workspace);

  const roleTools = piToolsForTask({ role: spec.role, taskKind: spec.taskKind });
  const { session } = await createAgentSession({
    cwd: workspace,
    agentDir: paths.root,
    model,
    modelRuntime,
    resourceLoader: loader,
    settingsManager,
    sessionManager,
    thinkingLevel: spec.context?.thinkingLevel ?? 'medium',
    // With MCP servers registered for this role, the session cannot use the
    // SDK's exact-name allowlist: MCP tool names only exist once the server
    // connects, and the allowlist would filter them out of the tool registry
    // for good. Instead the role's tools become the initial active set, and
    // the MCP tools the project's own mcp.json configured activate as they
    // register with the session.
    ...(mcpServers.length ? {} : { tools: roleTools }),
  });
  if (mcpServers.length) session.setActiveToolsByName(roleTools);
  await session.bindExtensions({ mode: 'json' });
  // Supervised bash dies with its session: anything the session left
  // running is terminated when the provider disposes the session.
  const disposeSession = session.dispose?.bind(session);
  session.dispose = () => { try { managedBash?.dispose(); } catch { /* noop */ } return disposeSession?.(); };
  // A resumed persistent session always runs this run's configured
  // model, whatever model its stored transcript was created with.
  if (session.model?.provider !== model.provider || session.model?.id !== model.id) {
    await session.setModel(model, { persist: false });
  }
  await maybeCompactPersistentSessionBeforeRun(session, spec);

  return {
    session,
    getTerminalResult: () => terminalResult,
    getRunProgressGuard: () => runProgressGuard,
  };
}

export class PiAgentSessionProvider {
  constructor({ createRunSession = createDefaultPiRunSession } = {}) {
    this.id = 'pi-agent-session';
    this.createRunSession = createRunSession;
    this.runs = new Map();
    this.sequence = 0;
    // Reap supervised-bash orphans left behind by a previous daemon
    // generation (and, on this startup sweep only, the legacy e2e orphans
    // that predate the birthmark system).
    try {
      const reaped = sweepManagedBashOrphans({ includeLegacyE2e: true, throttleMs: 0 });
      if (reaped.length > 0) console.log('[managed-bash] startup sweep reaped ' + reaped.length + ' orphaned process(es): ' + reaped.map((r) => r.pid + '(' + r.reason + ')').join(', '));
    } catch { /* the sweeper must never break provider construction */ }
  }

  async start(spec) {
    if (!spec?.projectId || !spec?.taskId || !spec?.role) {
      throw new Error('PiAgentSessionProvider requires projectId, taskId, and role');
    }
    const externalId = `pi:${spec.projectId}:${spec.taskId}:${++this.sequence}`;
    const record = {
      state: 'RUNNING',
      result: null,
      failure: null,
      session: null,
      startedAt: new Date().toISOString(),
    };
    this.runs.set(externalId, record);
    try { sweepManagedBashOrphans({}); } catch { /* throttled internally; best effort */ }

    const buildRunPrompt = (runSpec, { quotaRetry = false } = {}) => [
      buildStandaloneRolePrompt(runSpec.context ?? {}, runSpec.prompt ?? ''),
      '',
      'ARIAD RUNTIME CONTEXT',
      JSON.stringify({
        projectId: runSpec.projectId,
        taskId: runSpec.taskId,
        role: runSpec.role,
        attemptId: runSpec.attemptId ?? null,
        sessionPolicy: runSpec.sessionPolicy ?? 'fresh',
      }),
      '',
      ...(quotaRetry ? [
        'A previous attempt at this same task was cut off when the primary model exhausted its usage quota. The workspace may contain partial work from that attempt: assess the current state on its merits, do not assume it is correct or complete, and complete the assigned role work in full.',
        '',
      ] : []),
      `When the assigned role work is actually complete, call ${RESULT_TOOL} exactly once. Do not finish with ordinary prose.`,
    ].join('\n');
    const prompt = buildRunPrompt(spec);

    const checkTerminalResult = run => {
      const result = run.getTerminalResult?.() ?? null;
      if (result) return result;
      const messages = Array.isArray(run.session?.messages) ? run.session.messages : [];
      // The provider error that ended the turn is not guaranteed to be the
      // final in-memory message (a trailing tool/system entry can follow
      // it), so judge by the most recent assistant message of the current
      // turn -- everything after the latest user message. An error there
      // means the model died mid-turn; surface it so quota exhaustion
      // fails over to the fallback model instead of being misread as a
      // missing result (batch-688 planner attempts died exactly this way).
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m?.role === 'user') break;
        if (m?.role !== 'assistant') continue;
        if (m?.stopReason === 'error' && m?.errorMessage) {
          throw new Error(`PI_PROVIDER_ERROR: ${m.errorMessage}`);
        }
        break;
      }
      throw new Error('ARIAD_ROLE_RESULT_MISSING: Pi session ended without terminal result tool');
    };

    record.promise = (async () => {
      let watchdogFailure = null;
      let watchdog = null;
      try {
        const run = await this.createRunSession(spec);
        record.session = run.session;
        // Progress watchdog: when the run's progress guard trips (loop or
        // budget), abort the session and fail the attempt with the guard's
        // verdict, so the failure routes through diagnosis like any other
        // runtime failure instead of burning the machine indefinitely.
        let activeRun = run;
        const watchdogMs = Number.parseInt(process.env.ARIAD_RUN_WATCHDOG_INTERVAL_MS ?? '', 10);
        watchdog = setInterval(() => {
          if (watchdogFailure || record.state === 'CANCELLED') return;
          const trip = activeRun?.getRunProgressGuard?.()?.tripped ?? null;
          if (trip) {
            watchdogFailure = new Error(trip.kind + ': ' + trip.detail);
            try { activeRun.session?.abort?.(); } catch {}
          }
        }, Number.isFinite(watchdogMs) && watchdogMs > 0 ? watchdogMs : 5000);
        watchdog.unref?.();
        let result;
        try {
          await run.session.prompt(prompt);
          if (watchdogFailure) throw watchdogFailure;
          try {
            result = checkTerminalResult(run);
          } catch (error) {
            if (!String(error?.message ?? '').startsWith('ARIAD_ROLE_RESULT_MISSING') || record.state === 'CANCELLED') throw error;
            // The session ended without submitting. The work may be fully
            // done in the workspace with only the mandatory result-tool
            // call missing — the provider owns this seam (the supervisor
            // only ever sees run states), so the SAME session is prompted
            // once to submit its completed result before the attempt is
            // failed. The submission lands through the same tool and the
            // same validation as an on-time one.
            await run.session.prompt('You ended your turn without submitting your role result. If the assigned role work is complete, submit it now by calling ' + RESULT_TOOL + ' exactly once with the full structured result; do not redo the work and do not reply with prose instead. If the work is not actually complete, complete it first and then submit.');
            if (watchdogFailure) throw watchdogFailure;
            result = checkTerminalResult(run);
            result = {
              ...result,
              keyPoints: [
                ...(result.keyPoints ?? []),
                'ARIAD_RESULT_RECOVERED: session submitted after a same-session resume prompt',
              ],
            };
          }
        } catch (error) {
          const fallbackSpec = isCodexQuotaExhaustion(error) ? codexQuotaFallbackSpec(spec) : null;
          if (!fallbackSpec || record.state === 'CANCELLED') throw error;
          // Quota failover NEVER transplants a second model into this
          // session's transcript. The inheriting model, handed a long
          // foreign transcript plus a terse "continue" nudge, rushes a
          // bare result and drops the role's structured payload (E2E
          // evidence: every seal failure came from a switched session;
          // uninterrupted sessions on any model sealed cleanly). Run
          // the role again in a FRESH session on the fallback model,
          // from the canonical task artifact, as the fallback spec
          // describes. One failover per attempt: if the fresh session
          // also fails, the attempt fails.
          try { run.session?.dispose?.(); } catch {}
          const fallbackRun = await this.createRunSession(fallbackSpec);
          record.session = fallbackRun.session;
          activeRun = fallbackRun;
          if (record.state === 'CANCELLED') throw error;
          await fallbackRun.session.prompt(buildRunPrompt(fallbackSpec, { quotaRetry: true }));
          if (watchdogFailure) throw watchdogFailure;
          result = checkTerminalResult(fallbackRun);
          result = {
            ...result,
            keyPoints: [
              ...(result.keyPoints ?? []),
              `ARIAD_MODEL_QUOTA_FALLBACK: ${spec.context.roleModelRef} -> ${fallbackSpec.context.roleModelRef} (fresh session)`,
            ],
          };
        }
        if (record.state === 'CANCELLED') return;
        record.result = result;
        record.state = 'COMPLETED';
      } catch (error) {
        if (record.state === 'CANCELLED') {
          record.failure = record.failure ?? 'PI_RUN_CANCELLED';
        } else {
          const effective = watchdogFailure ?? error;
          record.failure = effective instanceof Error ? effective.message : String(effective);
          record.state = 'FAILED';
        }
      } finally {
        if (watchdog) clearInterval(watchdog);
        try { record.session?.dispose?.(); } catch {}
      }
    })();

    return { externalId };
  }

  async poll(handle) {
    const record = this.runs.get(handle.externalId);
    if (!record) return { state: 'LOST', failure: 'PI_RUN_NOT_FOUND', restartOrphan: true };
    if (record.state === 'COMPLETED') {
      return {
        state: 'COMPLETED',
        ...record.result,
      };
    }
    if (record.state === 'FAILED' || record.state === 'CANCELLED') {
      return { state: record.state, failure: record.failure ?? 'PI_RUN_FAILED' };
    }
    return { state: record.state };
  }

  async cancel(handle) {
    const record = this.runs.get(handle.externalId);
    if (!record) return { state: 'NOT_FOUND', confirmed: true };
    record.state = 'CANCELLED';
    record.failure = 'PI_RUN_CANCELLED';
    try { await record.session?.abort?.(); } catch {}
    return { state: 'CANCELLED', confirmed: true };
  }

  async close() {
    for (const [externalId] of this.runs) {
      await this.cancel({ externalId });
    }
  }
}

export { RESULT_TOOL as ARIAD_PI_RESULT_TOOL };

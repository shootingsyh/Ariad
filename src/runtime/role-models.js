export const ARIAD_MODEL_ROLES = Object.freeze([
  'artist',
  'developer',
  'reviewer',
  'project_debugger',
  'tech_lead',
  'pm',
]);

// Roles with an optional model binding: accepted wherever role models
// are normalized, but required only while the feature that uses them is
// enabled (see requiredModelRoles). Kept out of ARIAD_MODEL_ROLES so
// install-level role defaults stay complete without them.
// Legacy stages removed 2026-12-19: test_engineer/tester merged into
// developer (dev writes its own unittests). Persisted tasks may still
// carry those stages; every role-resolution path must alias them.
export function canonicalRole(role) {
  return (role === 'test_engineer' || role === 'tester') ? 'developer' : role;
}

export const OPTIONAL_MODEL_ROLES = Object.freeze(['art_reviewer']);

// The art reviewer is pinned to a cloud model (art pipeline design v2):
// it must be able to run while the local model service is stopped for a
// GPU window, so a local (llamacpp) binding is refused at every write
// path that normalizes role models - config set-roles, project
// set-role-models, project create/adopt.
export const CLOUD_ONLY_MODEL_ROLES = Object.freeze(['art_reviewer']);

export function normalizeRoleModels(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('roleModels must be an object');
  }
  const allowed = new Set([...ARIAD_MODEL_ROLES, ...OPTIONAL_MODEL_ROLES]);
  const result = {};
  for (const [role, raw] of Object.entries(value)) {
    // Persisted manifests may carry now-removed roles (system_debugger,
    // tester/test_engineer, and tech_lead_critic - removed 2026-12-19).
    // Ignore them so old projects still start; the roles no longer exist.
    if (role === 'system_debugger' || role === 'tester' || role === 'test_engineer' || role === 'tech_lead_critic') continue;
    if (!allowed.has(role)) throw new Error(`unknown Ariad model role: ${role}`);
    const model = String(raw ?? '').trim();
    if (!model || !model.includes('/')) {
      throw new Error(`role model for ${role} must be an explicit provider/model ref`);
    }
    // external/<name> binds a role to the fake external provider: the
    // task parks awaiting an operator submission instead of running a
    // model session. Only the artist role may be bound that way - every
    // other role's work must actually execute inside Ariad.
    if (model.startsWith('external/') && role !== 'artist') {
      throw new Error(`role model for ${role} must not be an external provider ref: only artist may be bound external/<name>`);
    }
    if (CLOUD_ONLY_MODEL_ROLES.includes(role) && (model.startsWith('llamacpp/') || model.startsWith('museinference/'))) {
      throw new Error(`role model for ${role} must not be a local (llamacpp/museinference) model: ${role} is pinned to a cloud model because it runs while the local model service is stopped`);
    }
    result[role] = model;
  }
  return result;
}

export function missingRoleModels(roleModels = {}, roles = ARIAD_MODEL_ROLES) {
  return roles.filter(role => !String(roleModels?.[role] ?? '').trim());
}

export function requireCompleteRoleModels(roleModels = {}, { roles = ARIAD_MODEL_ROLES } = {}) {
  const normalized = normalizeRoleModels(roleModels);
  const missing = missingRoleModels(normalized, roles);
  if (missing.length) throw new Error(`Ariad role models are required before start; missing: ${missing.join(', ')}`);
  return normalized;
}

/** Roles a project actually requires models for. A project that opted
 * out of the artist feature at startup does not owe an artist model,
 * and art_reviewer is owed only while the art pipeline is enabled. */
export function requiredModelRoles({ artistEnabled = true, artPipelineEnabled = false } = {}) {
  const roles = ARIAD_MODEL_ROLES.filter(role => artistEnabled || role !== 'artist');
  return artPipelineEnabled ? [...roles, 'art_reviewer'] : roles;
}

// Per-role thinking levels (owner, 2026-12-20: developer/reviewer low,
// everyone else medium). Manifest field roleThinkingLevels overrides
// per role; the Codex-quota fallback still forces xhigh regardless.
export const ARIAD_THINKING_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh']);
export const DEFAULT_ROLE_THINKING_LEVELS = Object.freeze({
  artist: 'medium',
  developer: 'low',
  reviewer: 'low',
  ux_reviewer: 'low',
  art_reviewer: 'medium',
  project_debugger: 'medium',
  tech_lead: 'medium',
  pm: 'medium',
});

export function normalizeRoleThinkingLevels(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('roleThinkingLevels must be an object');
  }
  const allowed = new Set([...ARIAD_MODEL_ROLES, ...OPTIONAL_MODEL_ROLES, 'ux_reviewer']);
  const result = {};
  for (const [role, raw] of Object.entries(value)) {
    if (role === 'tester' || role === 'test_engineer' || role === 'system_debugger' || role === 'tech_lead_critic') continue;
    if (!allowed.has(role)) throw new Error(`unknown Ariad thinking-level role: ${role}`);
    const level = String(raw ?? '').trim().toLowerCase();
    if (!ARIAD_THINKING_LEVELS.includes(level)) {
      throw new Error(`thinking level for ${role} must be one of ${ARIAD_THINKING_LEVELS.join('/')}`);
    }
    result[role] = level;
  }
  return result;
}

export function thinkingLevelForRole(role, overrides = {}) {
  const normalized = normalizeRoleThinkingLevels(overrides ?? {});
  const canonical = canonicalRole(role);
  return normalized[canonical] ?? DEFAULT_ROLE_THINKING_LEVELS[canonical] ?? 'medium';
}

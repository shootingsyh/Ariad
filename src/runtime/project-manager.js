import { mkdirSync, existsSync, readFileSync, writeFileSync, appendFileSync, readdirSync, renameSync, cpSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeRoleModels, normalizeRoleThinkingLevels, requireCompleteRoleModels, requiredModelRoles } from './role-models.js';
import { artistEnabled, inspectProjectSlots } from './plugin-slots.js';
import { ensureAriadGitignore, ensureWorkspaceGitignore, ensureProjectIgnoreDir } from './workspace-ignore.js';
import { VersionedStore } from '../v2/versioned-store.js';

function slugify(name) {
  const value = String(name ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!value || value === '.' || value === '..') throw new Error('project name must contain letters or numbers');
  return value;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function ensureGitRepo(workspace) {
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
    throw new Error(`workspace does not exist or is not a directory: ${workspace}`);
  }
  if (!existsSync(join(workspace, '.git'))) {
    throw new Error(`takeover sourcePath must be an existing Git repository: ${workspace}`);
  }
}

function removableGeneratedWorkspace(workspace) {
  if (!existsSync(workspace)) return true;
  return readdirSync(workspace, { withFileTypes: true })
    .every(entry => ['.git', '.ariad'].includes(entry.name));
}

export class AriadProjectManager {
  constructor({ projectsRoot, now = () => new Date() }) {
    if (!projectsRoot) throw new Error('projectsRoot is required');
    this.projectsRoot = resolve(projectsRoot);
    this.now = now;
    mkdirSync(this.projectsRoot, { recursive: true });
  }

  paths(name) {
    const id = slugify(name);
    const root = join(this.projectsRoot, id);
    const workspace = join(root, 'workspace');
    const ariad = join(workspace, '.ariad');
    return {
      id,
      root,
      workspace,
      ariad,
      manifest: join(ariad, 'project.json'),
      db: join(ariad, 'state.db'),
      adoptedRef: join(root, 'project-ref.json'),
    };
  }

  resolveProjectPaths(name) {
    const p = this.paths(name);
    if (existsSync(p.adoptedRef)) {
      const ref = readJson(p.adoptedRef);
      const workspace = resolve(ref.workspace);
      const ariad = join(workspace, '.ariad');
      return {
        ...p,
        workspace,
        ariad,
        manifest: join(ariad, 'project.json'),
        db: join(ariad, ref.dbFile ?? 'state.db'),
        adopted: true,
      };
    }
    if (existsSync(p.manifest)) {
      const manifest = readJson(p.manifest);
      if (typeof manifest.dbFile === 'string' && manifest.dbFile) {
        return { ...p, db: join(p.ariad, manifest.dbFile), adopted: false };
      }
    }
    return { ...p, adopted: false };
  }

  create(name, { goal = null, sourcePath = null, roleModels = null, frontdeskBinding = null, projectAgent = undefined, features = null } = {}) {
    // No creation mode to choose (owner, 2026-12-19): whether a
    // project is a takeover is a fact about its state (existing code,
    // no feature tree), determined by the planning entrance, not a
    // flag the operator picks. `mode` survives in the manifest only
    // as a record of origin.
    const effectiveMode = sourcePath ? 'TAKEOVER' : 'NEW';
    const artistOn = features?.artist?.enabled !== false;
    const comfyuiOn = features?.comfyui?.enabled === true;
    const completeRoleModels = requireCompleteRoleModels(roleModels ?? {}, {
      roles: requiredModelRoles({ artistEnabled: artistOn }),
    });
    const base = this.paths(name);
    if (existsSync(base.manifest) || existsSync(base.adoptedRef)) {
      throw new Error(`Ariad project already exists: ${base.id}`);
    }

    const adoptedWorkspace = effectiveMode === 'TAKEOVER' && sourcePath ? resolve(sourcePath) : null;
    const workspace = adoptedWorkspace ?? base.workspace;
    const ariad = join(workspace, '.ariad');
    const manifest = join(ariad, 'project.json');
    const db = join(ariad, 'state.db');

    if (adoptedWorkspace) {
      ensureGitRepo(adoptedWorkspace);
      if (existsSync(manifest)) {
        throw new Error(`source repository already contains an Ariad project: ${manifest}`);
      }
      mkdirSync(base.root, { recursive: true });
    } else {
      mkdirSync(workspace, { recursive: true });
      if (!existsSync(join(workspace, '.git'))) {
        try {
          execFileSync('git', ['init', '-b', 'main'], { cwd: workspace, stdio: 'ignore' });
        } catch (error) {
          throw new Error(`failed to initialize Git workspace for ${base.id}: ${error?.message ?? String(error)}`);
        }
      }
    }

    mkdirSync(ariad, { recursive: true });
    ensureAriadGitignore(ariad);
    ensureWorkspaceGitignore(workspace);
    ensureProjectIgnoreDir(workspace);
    // Born DB-first (2026-10-31): every project starts life versioned.
    // The versioned store is initialized on the project database at
    // creation and the manifest carries the marker; the legacy
    // file-planner flow no longer births projects.
    const versioned = new VersionedStore(db);
    try { versioned.initProject(base.id); } finally { versioned.close(); }
    const createdAt = this.now().toISOString();
    writeJson(manifest, {
      id: base.id,
      name: String(name),
      goal,
      mode: effectiveMode,
      sourcePath: adoptedWorkspace,
      adopted: Boolean(adoptedWorkspace),
      createdAt,
      workspace,
      stateDb: db,
      versionedTree: true,
      desiredState: 'STOPPED',
      executionState: 'IDLE',
      projectVersion: 0,
      activeVersion: 1,
      roleModels: completeRoleModels,
      features: { artist: { enabled: artistOn }, ...(comfyuiOn ? { comfyui: { enabled: true } } : {}) },
      frontdeskBinding: frontdeskBinding ?? projectAgent ?? null,
    });
    if (adoptedWorkspace) {
      writeJson(base.adoptedRef, { id: base.id, workspace: adoptedWorkspace });
    }
    const created = this.status(base.id);
    return { ...created, slots: inspectProjectSlots({ workspace: created.workspace, manifest: created }) };
  }

  adopt(name, sourcePath, { roleModels = null, features = null } = {}) {
    const base = this.paths(name);
    const exists = existsSync(base.manifest) || existsSync(base.adoptedRef);
    if (!exists) {
      if (!sourcePath) throw new Error('sourcePath is required for adoption');
      return this.create(name, {
        sourcePath,
        roleModels,
        features,
      });
    }

    const current = this.status(base.id);
    const adoptRoles = requiredModelRoles({
      artistEnabled: artistEnabled(current),
      artPipelineEnabled: current.artPipeline?.enabled === true,
    });
    const effectiveRoleModels = roleModels == null
      ? requireCompleteRoleModels(current.roleModels ?? {}, { roles: adoptRoles })
      : requireCompleteRoleModels(roleModels, { roles: adoptRoles });
    if (current.adopted) {
      return roleModels == null ? current : this.writeManifest(base.id, { roleModels: effectiveRoleModels });
    }
    if (current.desiredState !== 'STOPPED') throw new Error('project must be STOPPED before adoption');
    const targetWorkspace = resolve(sourcePath ?? current.sourcePath ?? '');
    if (!targetWorkspace) throw new Error('sourcePath is required for adoption');
    ensureGitRepo(targetWorkspace);

    const oldWorkspace = resolve(current.workspace);
    if (!removableGeneratedWorkspace(oldWorkspace)) {
      throw new Error('cannot adopt: isolated workspace contains product files outside .ariad/.git; reconcile them manually first');
    }

    const targetAriad = join(targetWorkspace, '.ariad');
    const targetManifest = join(targetAriad, 'project.json');
    if (existsSync(targetManifest)) {
      throw new Error(`target repository already contains an Ariad project: ${targetManifest}`);
    }
    mkdirSync(targetAriad, { recursive: true });

    const oldAriad = join(oldWorkspace, '.ariad');
    if (existsSync(oldAriad)) cpSync(oldAriad, targetAriad, { recursive: true, force: false, errorOnExist: true });
    ensureAriadGitignore(targetAriad);
    ensureWorkspaceGitignore(targetWorkspace);
    ensureProjectIgnoreDir(targetWorkspace);

    const adoptedVersioned = new VersionedStore(join(targetAriad, 'state.db'));
    try { adoptedVersioned.initProject(base.id); } finally { adoptedVersioned.close(); }
    const next = {
      ...current,
      root: undefined,
      mode: 'TAKEOVER',
      sourcePath: targetWorkspace,
      adopted: true,
      workspace: targetWorkspace,
      stateDb: join(targetAriad, 'state.db'),
      versionedTree: true,
      roleModels: effectiveRoleModels,
    };
    writeJson(targetManifest, next);
    mkdirSync(base.root, { recursive: true });
    writeJson(base.adoptedRef, { id: base.id, workspace: targetWorkspace });

    // After the external durable state is complete, remove the generated workspace
    // so there is only one Ariad state location.
    if (existsSync(oldWorkspace)) rmSync(oldWorkspace, { recursive: true, force: true });
    return this.status(base.id);
  }

  list() {
    if (!existsSync(this.projectsRoot)) return [];
    return readdirSync(this.projectsRoot, { withFileTypes: true })
      .filter((entry) => {
        if (!entry.isDirectory()) return false;
        const p = this.paths(entry.name);
        return existsSync(p.manifest) || existsSync(p.adoptedRef);
      })
      .map((entry) => this.status(entry.name));
  }

  status(name) {
    const p = this.resolveProjectPaths(name);
    if (!existsSync(p.manifest)) throw new Error(`unknown Ariad project: ${p.id}`);
    const manifest = readJson(p.manifest);
    const frontdeskBinding = manifest.frontdeskBinding ?? null;
    return {
      ...manifest,
      mode: manifest.mode ?? 'NEW',
      sourcePath: manifest.sourcePath ?? null,
      adopted: manifest.adopted ?? p.adopted ?? false,
      frontdeskBinding,
      roleModels: normalizeRoleModels(manifest.roleModels ?? {}),
      roleThinkingLevels: normalizeRoleThinkingLevels(manifest.roleThinkingLevels ?? {}),
      uxReview: manifest.uxReview?.enabled === true ? { enabled: true } : { enabled: false },
      artPipeline: manifest.artPipeline?.enabled === true ? { enabled: true } : { enabled: false },
      debug: { holdAfterPlanReview: manifest.debug?.holdAfterPlanReview === true },
      features: { artist: { enabled: manifest.features?.artist?.enabled !== false } },
      executionState: manifest.executionState ?? 'IDLE',
      stateDb: p.db,
      projectVersion: Number.isInteger(manifest.projectVersion) ? manifest.projectVersion : 0,
      activeVersion: Number.isInteger(manifest.activeVersion)
        ? manifest.activeVersion
        : (Number.isInteger(manifest.projectVersion) ? manifest.projectVersion + 1 : 1),
      root: p.root,
    };
  }

  projectSlots(name) {
    const project = this.status(name);
    return {
      project: project.id,
      workspace: project.workspace,
      ...inspectProjectSlots({ workspace: project.workspace, manifest: project }),
    };
  }

  writeManifest(name, patch) {
    const p = this.resolveProjectPaths(name);
    const current = this.status(p.id);
    writeJson(p.manifest, { ...current, root: undefined, ...patch });
    return this.status(p.id);
  }

  setRoleModels(name, roleModels) {
    const current = this.status(name);
    return this.writeManifest(name, {
      roleModels: {
        ...(current.roleModels ?? {}),
        ...normalizeRoleModels(roleModels),
      },
    });
  }

  // Per-role thinking levels (manifest roleThinkingLevels); unset
  // roles fall back to DEFAULT_ROLE_THINKING_LEVELS (developer and
  // reviewer low, the rest medium - owner, 2026-12-20).
  setRoleThinkingLevels(name, roleThinkingLevels) {
    const current = this.status(name);
    if (current.desiredState !== 'STOPPED') throw new Error('ROLE_THINKING_LEVELS_CONFIGURATION_REQUIRES_STOPPED_PROJECT');
    return this.writeManifest(name, {
      roleThinkingLevels: {
        ...(current.roleThinkingLevels ?? {}),
        ...normalizeRoleThinkingLevels(roleThinkingLevels),
      },
    });
  }

  setArtPipeline(name, { enabled }) {
    if (typeof enabled !== 'boolean') throw new Error('artPipeline.enabled must be boolean');
    const project = this.status(name);
    if (project.desiredState !== 'STOPPED') throw new Error('ART_PIPELINE_CONFIGURATION_REQUIRES_STOPPED_PROJECT');
    return this.writeManifest(name, { artPipeline: { enabled } });
  }

  setUxReview(name, { enabled }) {
    if (typeof enabled !== 'boolean') throw new Error('uxReview.enabled must be boolean');
    const project = this.status(name);
    if (project.desiredState !== 'STOPPED') throw new Error('UX_REVIEW_CONFIGURATION_REQUIRES_STOPPED_PROJECT');
    return this.writeManifest(name, { uxReview: { enabled } });
  }

  setDebugHold(name, { enabled }) {
    if (typeof enabled !== 'boolean') throw new Error('debug.holdAfterPlanReview must be boolean');
    const project = this.status(name);
    if (project.desiredState !== 'STOPPED') throw new Error('DEBUG_HOLD_CONFIGURATION_REQUIRES_STOPPED_PROJECT');
    return this.writeManifest(name, { debug: { holdAfterPlanReview: enabled } });
  }

  // Per-project local-slot quota (manifest field localSlots, synced
  // into the store at runtime construction like artPipeline). Like
  // the other configuration setters it requires a stopped project,
  // so a running project's dispatch cap never changes mid-flight.
  // slots: integer >= 0, or null to clear (no per-project cap).
  setLocalSlots(name, { slots } = {}) {
    if (slots !== null && !(Number.isInteger(slots) && slots >= 0)) {
      throw new Error('localSlots must be an integer >= 0, or null to clear');
    }
    const project = this.status(name);
    if (project.desiredState !== 'STOPPED') throw new Error('LOCAL_SLOTS_CONFIGURATION_REQUIRES_STOPPED_PROJECT');
    return this.writeManifest(name, { localSlots: slots });
  }

  setDesiredState(name, desiredState, audit = {}) {
    if (!['RUNNING', 'PAUSED', 'STOPPED'].includes(desiredState)) throw new Error(`invalid desired state: ${desiredState}`);
    const current = this.status(name);
    const event = {
      at: this.now().toISOString(),
      projectId: current.id,
      action: audit.action ?? 'SET_DESIRED_STATE',
      source: audit.source ?? 'internal',
      requestId: audit.requestId ?? null,
      from: current.desiredState,
      to: desiredState,
      changed: current.desiredState !== desiredState,
      daemonPid: process.pid,
    };
    const path = join(current.workspace, '.ariad', 'control-actions.jsonl');
    // Write ahead: never change lifecycle state without a durable audit event.
    appendFileSync(path, JSON.stringify(event) + '\n', { encoding: 'utf8', mode: 0o600 });
    return this.writeManifest(name, { desiredState });
  }

  setVersionState(name, { projectVersion, activeVersion }) {
    const patch = {};
    if (Number.isInteger(projectVersion) && projectVersion >= 0) patch.projectVersion = projectVersion;
    if (Number.isInteger(activeVersion) && activeVersion >= 1) patch.activeVersion = activeVersion;
    if (Object.keys(patch).length === 0) throw new Error('version state requires projectVersion or activeVersion');
    return this.writeManifest(name, patch);
  }

  setExecutionState(name, executionState) {
    const allowed = ['IDLE', 'PLANNING', 'RUNNING', 'NEEDS_HUMAN', 'FAILED', 'SUCCEEDED'];
    if (!allowed.includes(executionState)) throw new Error(`invalid execution state: ${executionState}`);
    const current = this.status(name);
    if (current.executionState === executionState) return current;
    return this.writeManifest(name, { executionState });
  }

  bindFrontdesk(name, frontdeskBinding) {
    return this.writeManifest(name, { frontdeskBinding });
  }

  unbindFrontdesk(name) {
    return this.bindFrontdesk(name, null);
  }

  bindProjectAgent(name, projectAgent) {
    return this.bindFrontdesk(name, projectAgent);
  }
}

export function defaultProjectsRoot(homeDir) {
  return join(homeDir, '.ariad', 'projects');
}

export { slugify };

import { join } from 'node:path';
import { ARIAD_MODEL_ROLES, normalizeRoleModels, normalizeRoleThinkingLevels } from './role-models.js';
import { ARIAD_PI_SPECIAL_NEEDS } from './pi-runtime-config.js';

export class AriadControlTools {
  constructor({ manager, service }) {
    if (!manager) throw new Error('AriadControlTools requires manager');
    if (!service) throw new Error('AriadControlTools requires service');
    this.manager = manager;
    this.service = service;
  }

  list() {
    return this.service.list();
  }

  status(name) {
    return this.service.status(name);
  }

  models(name = null) {
    const project = name ? this.manager.status(name) : null;
    return {
      requiredRoles: ARIAD_MODEL_ROLES,
      providerNamespaces: [...ARIAD_PI_SPECIAL_NEEDS.hostedProviders, 'llamacpp', 'museinference'],
      modelRefFormat: 'provider/model',
      roleModels: project?.roleModels ?? null,
      missingRoles: project
        ? ARIAD_MODEL_ROLES.filter(role => !project.roleModels?.[role])
        : null,
    };
  }


  setArtPipeline(name, artPipeline) {
    if (!name) throw new Error('project name is required');
    return this.manager.setArtPipeline(name, artPipeline);
  }

  setUxReview(name, uxReview) {
    if (!name) throw new Error('project name is required');
    return this.manager.setUxReview(name, uxReview);
  }

  setDebugHold(name, debugHold) {
    if (!name) throw new Error('project name is required');
    return this.manager.setDebugHold(name, debugHold);
  }

  setLocalSlots(name, localSlots) {
    if (!name) throw new Error('project name is required');
    return this.manager.setLocalSlots(name, localSlots ?? {});
  }

  setRoleModels(name, roleModels) {
    if (!name) throw new Error('project name is required');
    const normalized = normalizeRoleModels(roleModels ?? {});
    if (Object.keys(normalized).length === 0) throw new Error('roleModels is required');
    return this.manager.setRoleModels(name, normalized);
  }

  setRoleThinkingLevels(name, roleThinkingLevels) {
    if (!name) throw new Error('project name is required');
    const normalized = normalizeRoleThinkingLevels(roleThinkingLevels ?? {});
    if (Object.keys(normalized).length === 0) throw new Error('roleThinkingLevels is required');
    return this.manager.setRoleThinkingLevels(name, normalized);
  }

  async create({ name, goal = null, roleModels, sourcePath = null, features = null } = {}) {
    if (!name) throw new Error('project name is required');
    const project = this.manager.create(name, { goal, roleModels, sourcePath, features });
    const status = this.service.status(project.id);
    // Initialize-time provisioning for declared capabilities: a project
    // that declares features.comfyui gets its ComfyUI MCP registered and
    // smoke-checked before create reports success; failure is loud here,
    // not at the artist's first generation. Repair path after fixing the
    // machine environment: project provision-comfyui.
    if (status.features?.comfyui?.enabled === true) {
      status.comfyuiProvision = await this.service.provisionComfyui(project.id);
    }
    return status;
  }

  // The single planning entrance (owner, 2026-12-19): takeover /
  // replan / iterate are one action; the path is determined from
  // project state. A name that does not exist yet is created first
  // (sourcePath adopts existing code as the workspace).
  plan({ name, instruction, goal = null, sourcePath = null, roleModels = null, features = null } = {}) {
    if (!name) throw new Error('project name is required');
    if (!String(instruction ?? '').trim()) throw new Error('plan requires an instruction');
    return this.service.createOperatorPlan(name, {
      id: 'control-' + Date.now().toString(36),
      instruction, goal, sourcePath, roleModels, features,
    });
  }

  async adopt({ name, sourcePath, roleModels = null, features = null } = {}) {
    if (!name) throw new Error('project name is required');
    if (!sourcePath) throw new Error('sourcePath is required for adoption');
    const project = this.manager.adopt(name, sourcePath, { roleModels, features });
    if (project.features?.comfyui?.enabled === true) {
      project.comfyuiProvision = await this.service.provisionComfyui(project.id);
    }
    return project;
  }

  start(name, audit = {}) {
    return this.service.ensureRunning(name, audit);
  }

  pause(name, audit = {}) {
    return this.service.ensurePaused(name, audit);
  }

  softStop(name, audit = {}) {
    return this.service.ensurePaused(name, { ...audit, action: 'SOFT_STOP' });
  }


  resume(name, audit = {}) {
    return this.service.ensureResumed(name, audit);
  }

  stop(name, audit = {}) {
    return this.service.ensureStopped(name, audit);
  }

  openIssue(name, issue) {
    return this.service.openIssue(name, issue);
  }

  provisionComfyui(name) {
    if (!name) throw new Error('project name is required');
    return this.service.provisionComfyui(name);
  }

  dbCapture(name) {
    return this.service.dbCapture(name);
  }

  dbRestore(name) {
    return this.service.dbRestore(name);
  }

  listIssues(name, states = null) {
    return this.service.listIssues(name, states);
  }

  externalQueue(name) {
    if (!name) throw new Error('project name is required');
    return this.service.externalQueue(name);
  }

  externalSubmit(name, taskId, submission) {
    if (!name) throw new Error('project name is required');
    if (!taskId) throw new Error('task id is required');
    return this.service.externalSubmit(name, taskId, submission ?? {});
  }

  decide(name, decision) {
    if (!name) throw new Error('project name is required');
    if (!decision || !String(decision).trim()) throw new Error('decision text is required');
    return this.service.submitDecision(name, decision);
  }

  async execute(action, input = {}) {
    switch (action) {
      case 'list': return this.list();
      case 'status': return this.status(input.name);
      case 'models': return this.models(input.name ?? null);
      case 'set_role_models': return this.setRoleModels(input.name, input.roleModels);
      case 'set_ux_review': return this.setUxReview(input.name, input.uxReview);
      case 'set_art_pipeline': return this.setArtPipeline(input.name, input.artPipeline);
      case 'set_debug_hold': return this.setDebugHold(input.name, input.debugHold);
      case 'set_local_slots': return this.setLocalSlots(input.name, input.localSlots);
      case 'set_role_thinking_levels': return this.setRoleThinkingLevels(input.name, input.roleThinkingLevels);
      case 'create': return this.create(input);
      case 'plan': return this.plan(input);
      case 'adopt': return this.adopt(input);
      case 'start': return this.start(input.name, { source: input.auditSource ?? 'unknown-client', requestId: input.requestId ?? null });
      case 'pause': return this.pause(input.name, { source: input.auditSource ?? 'unknown-client', requestId: input.requestId ?? null });
      case 'soft_stop': return this.softStop(input.name, { source: input.auditSource ?? 'unknown-client', requestId: input.requestId ?? null });
      case 'resume': return this.resume(input.name, { source: input.auditSource ?? 'unknown-client', requestId: input.requestId ?? null });
      case 'stop': return this.stop(input.name, { source: input.auditSource ?? 'unknown-client', requestId: input.requestId ?? null });
      case 'open_issue': return this.openIssue(input.name, input.issue ?? input);
      case 'provision_comfyui': return this.provisionComfyui(input.name);
      case 'db_capture': return this.dbCapture(input.name);
      case 'db_restore': return this.dbRestore(input.name);
      case 'list_issues': return this.listIssues(input.name, input.states ?? null);
      case 'decide': return this.decide(input.name, input.decision);
      case 'external_queue': return this.externalQueue(input.name);
      case 'external_submit': return this.externalSubmit(input.name, input.taskId, input.submission);
      default: throw new Error(`unknown Ariad control action: ${action}`);
    }
  }
}

export function createAriadControlTools(options) {
  return new AriadControlTools(options);
}

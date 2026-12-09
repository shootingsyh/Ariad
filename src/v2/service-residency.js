// Service residency: sharing one local GPU between resident services.
//
// The contended physical resource in a local deployment is the GPU
// (capacity 1). Two services want it resident: llamacpp, which serves
// the 'local-llm' resource the local roles require, and the media
// production stack (ComfyUI and the audio bridges), which serves the
// 'local-media' resource an ART_TASK's artist stage requires. Only one
// service can be resident at a time, and switching is expensive (stop,
// start, model reload), so work for the non-resident service is grouped:
// it accumulates until a batch is worth a switch, then the scheduler
// drains the resident service's in-flight work, switches residency, and
// runs the batch inside one residency window.
//
// This module is the decision logic only: pure functions over the task
// list. The scheduler owns the side effects (service stop/start through
// injected ops, the durable residency record on the project, the ensure
// hold marker). Nothing here is art-specific except the demand signal:
// any future resource whose service competes for the same GPU joins by
// declaring its resource in SERVICE_BY_RESOURCE and producing demand the
// same way. Where no residency ops are configured (no local service to
// contend with - everything on network models), the scheduler never
// consults this module and all work dispatches flat.

export const LOCAL_MEDIA_RESOURCE = 'local-media';

// Resource name -> the service that must be resident to serve it.
export const SERVICE_BY_RESOURCE = Object.freeze({
  'local-llm': 'llama',
  [LOCAL_MEDIA_RESOURCE]: 'media',
});

export function serviceForRequirements(requirements = []) {
  for (const requirement of requirements) {
    const name = typeof requirement === 'string' ? requirement : requirement?.name;
    const service = SERVICE_BY_RESOURCE[name];
    if (service) return service;
  }
  return null;
}

export const DEFAULT_RESIDENCY_CONFIG = Object.freeze({
  // A switch costs a model stop + start + reload; below this many
  // pending tasks a batch is not worth switching for on its own.
  batchSize: 10,
  // ...but no task waits longer than this for a batch to fill.
  maxWaitMs: 24 * 60 * 60 * 1000,
  // A video batch generates for minutes per task; cap one window's
  // generation wall-clock so it cannot starve the local queue for hours.
  // Tasks past the budget roll to the next window.
  videoBudgetMs: 60 * 60 * 1000,
});

const MEDIA_ORDER = ['image', 'video', 'audio'];

export function mediaTypeOfTask(task) {
  return task?.mediaType ?? task?.contract?.mediaType ?? null;
}

function isArtTask(task) {
  return task?.taskKind === 'ART_TASK';
}

// Production demand: ART_TASKs whose artist stage has not started yet.
// (A task at art_reviewer is a continuation of an already-produced
// batch, not new demand.)
export function artDemandByMedia(tasks = []) {
  const byMedia = new Map();
  for (const task of tasks) {
    if (!isArtTask(task)) continue;
    if (task.state !== 'READY' || task.stage !== 'artist') continue;
    const mediaType = mediaTypeOfTask(task) ?? 'unknown';
    if (!byMedia.has(mediaType)) byMedia.set(mediaType, []);
    byMedia.get(mediaType).push(task);
  }
  return byMedia;
}

const DEP_SATISFIED_STATES = new Set(['DONE', 'SKIPPED']);

// Media types with a blocked consumer: a READY non-art task whose every
// unmet dependency is an ART_TASK. That consumer is otherwise runnable,
// so its batch must not wait for accumulation thresholds.
export function blockedArtByMedia(tasks = []) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const blocked = new Map();
  for (const task of tasks) {
    if (isArtTask(task) || task.state !== 'READY') continue;
    const unmet = (task.dependsOn ?? [])
      .map(depId => byId.get(depId))
      .filter(dep => dep && !DEP_SATISFIED_STATES.has(dep.state));
    if (unmet.length === 0) continue;
    if (!unmet.every(dep => isArtTask(dep))) continue;
    for (const dep of unmet) {
      const mediaType = mediaTypeOfTask(dep) ?? 'unknown';
      if (!blocked.has(mediaType)) blocked.set(mediaType, new Set());
      blocked.get(mediaType).add(dep.id);
    }
  }
  return blocked;
}

// Decide whether to switch residency to the media service, and for
// which batch. Returns { mediaType, taskIds, reason } or null. The
// caller performs the switch only once the resident service has drained
// (localBusy false); triggers are state-based, so a decision that
// cannot be taken yet simply re-fires on the next pass.
export function evaluateMediaSwitch({ tasks = [], nowMs = Date.now(), config = {} } = {}) {
  const { batchSize, maxWaitMs } = { ...DEFAULT_RESIDENCY_CONFIG, ...config };
  const demand = artDemandByMedia(tasks);
  if (demand.size === 0) return null;
  const blocked = blockedArtByMedia(tasks);
  const mediaTypes = [...demand.keys()].sort((a, b) => {
    const ai = MEDIA_ORDER.indexOf(a); const bi = MEDIA_ORDER.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a.localeCompare(b);
  });
  for (const mediaType of mediaTypes) {
    const group = demand.get(mediaType);
    const taskIds = group.map(task => task.id);
    if (blocked.get(mediaType)?.size) {
      return { mediaType, taskIds, reason: 'blocked-consumer' };
    }
    if (group.length >= batchSize) {
      return { mediaType, taskIds, reason: 'accumulation' };
    }
    const oldest = Math.min(...group.map(task => Date.parse(task.createdAt ?? '') || nowMs));
    if (nowMs - oldest >= maxWaitMs) {
      return { mediaType, taskIds, reason: 'waited-too-long' };
    }
  }
  // No threshold met, but there is no local demand either: nothing is
  // waiting for llamacpp (the only ready local work is itself blocked
  // on this art), so a switch costs nothing the local queue would have
  // used and the pending art runs now. This is also the cold-start
  // case - a project that starts with an art backlog does its art
  // first. A merely momentary gap between local tasks is NOT idle:
  // ready local work counts as demand whether or not it has started.
  const byId = new Map(tasks.map(task => [task.id, task]));
  const blockedConsumers = new Set();
  for (const task of tasks) {
    if (isArtTask(task) || task.state !== 'READY') continue;
    const unmet = (task.dependsOn ?? [])
      .map(depId => byId.get(depId))
      .filter(dep => dep && !DEP_SATISFIED_STATES.has(dep.state));
    if (unmet.length > 0 && unmet.every(dep => isArtTask(dep))) blockedConsumers.add(task.id);
  }
  const localDemand = tasks.some(task =>
    !isArtTask(task)
    && ['READY', 'WORKING', 'RESULT_READY'].includes(task.state)
    && (task.scope ?? 'delivery') === 'delivery'
    && !blockedConsumers.has(task.id));
  if (!localDemand) {
    const mediaType = mediaTypes[0];
    return { mediaType, taskIds: demand.get(mediaType).map(task => task.id), reason: 'idle-machine' };
  }
  return null;
}

const BATCH_SETTLED_STATES = new Set(['DONE', 'SKIPPED', 'OBSOLETE', 'NEEDS_HUMAN', 'SYSTEM_BLOCKED', 'BLOCKED', 'WAITING_REPLAN']);

// A batch is settled when every task in it reached a state where it
// will not produce more work inside this residency: finished, or
// routed out (parked on a human gate, blocked, retired, or parked
// pending replan). WAITING_REPLAN belongs here: a parked task needs
// planning - and often local prerequisites the open window itself is
// gating - before it can produce media work again, so counting it
// as unsettled deadlocks the window against the local queue (SRPG,
// 2026-12-08: a batch member parked on two local split tasks held
// its window, and with it the whole local queue, for over a day).
// In-flight members still block settlement on their own (WORKING
// and RESULT_READY are not in this set), so a live batch never
// closes early.
export function residencyBatchSettled(tasks = [], residency = null, { isRunnable = null } = {}) {
  if (!residency?.batchTaskIds?.length) return true;
  const byId = new Map(tasks.map(task => [task.id, task]));
  return residency.batchTaskIds.every(id => {
    const task = byId.get(id);
    if (!task || BATCH_SETTLED_STATES.has(task.state)) return true;
    // With a runnability oracle, a member that cannot run inside
    // this window (its prerequisites are unmet - typically local
    // work the window itself is gating) does not hold the window
    // either: closing lets those prerequisites proceed, and a
    // later window serves the member once it is runnable. The
    // caller consults the oracle only when nothing is in flight,
    // so a live batch is never closed from under its work.
    return isRunnable ? !isRunnable(task) : false;
  });
}

export function residencyBatchInFlight(tasks = [], residency = null) {
  if (!residency?.batchTaskIds?.length) return false;
  const byId = new Map(tasks.map(task => [task.id, task]));
  return residency.batchTaskIds.some(id => {
    const task = byId.get(id);
    return task && (task.state === 'WORKING' || task.state === 'RESULT_READY');
  });
}

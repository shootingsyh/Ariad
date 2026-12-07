import { graphKey } from './sqlite-store.js';

function addEdge(prerequisites, dependents, from, to) {
  if (from === to) throw new Error(`self dependency: ${from}`);
  prerequisites.get(to).add(from);
  dependents.get(from).add(to);
}

// Terminal states in the full ledger: a prerequisite that already
// reached one of these is satisfied by definition, wherever it sits.
const EXTERNALLY_SATISFIED_STATES = new Set(['DONE', 'SKIPPED', 'OBSOLETE']);

export function buildExecutionGraph(tasks, externalStates = null) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (byId.size !== tasks.length) throw new Error('duplicate task ids in execution graph');

  const prerequisites = new Map(tasks.map(task => [task.id, new Set()]));
  const dependents = new Map(tasks.map(task => [task.id, new Set()]));

  for (const task of tasks) {
    for (const depId of task.dependsOn ?? []) {
      const dep = byId.get(depId);
      if (!dep) {
        // Graphs are routinely built from a subset of the ledger (the
        // schedulable set, an open residency batch snapshot). A
        // prerequisite outside the subset that already reached a
        // terminal state in the full ledger is satisfied - skipping the
        // edge must not fail the whole graph and stall the project.
        // Anything else absent is a genuine dangling dependency.
        if (externalStates && EXTERNALLY_SATISFIED_STATES.has(externalStates.get(depId))) continue;
        // A prerequisite that exists in the ledger but has not finished
        // is an external prerequisite: the edge stays in the dependent's
        // prerequisite set (isRunnable keeps it waiting this pass) but
        // contributes no node or ordering constraint to this subgraph.
        if (externalStates && externalStates.has(depId)) {
          prerequisites.get(task.id).add(depId);
          continue;
        }
        // Anything else absent is a genuine dangling dependency.
        throw new Error(`task ${task.id} depends on unknown task ${depId}`);
      }
      if (graphKey(dep) !== graphKey(task)) {
        throw new Error(`task ${task.id} depends outside graph ${graphKey(task)}: ${depId}`);
      }
      addEdge(prerequisites, dependents, depId, task.id);
    }

  }

  // Task-tree parentage guarantees execution order (owner decision,
  // 2026-12-03): a task is an atomic unit that cannot complete in part,
  // so a parent task may not run until every child beneath it has
  // completed - each child is an implicit prerequisite of its parent,
  // derived here by the system rather than left for planners to
  // translate into dependsOn by hand. dependsOn carries only the extra
  // prerequisites parentage does not imply, including cross-subtree
  // ones. (Feature-tree parentage lives in contracts, which are never
  // scheduled, and is unaffected.)
  for (const task of tasks) {
    const parent = task.parentId ? byId.get(task.parentId) : null;
    if (!parent) continue;
    if (graphKey(parent) !== graphKey(task)) continue;
    addEdge(prerequisites, dependents, task.id, parent.id);
  }

  // External prerequisites never resolve inside this graph, so they do
  // not count toward the ordering indegree; isRunnable still sees them.
  const indegree = new Map([...prerequisites].map(([id, deps]) => [id, [...deps].filter(depId => byId.has(depId)).length]));
  const queue = tasks.filter(task => indegree.get(task.id) === 0).map(task => task.id).sort();
  const order = [];

  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const next of dependents.get(id)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) {
        queue.push(next);
        queue.sort();
      }
    }
  }

  if (order.length !== tasks.length) {
    throw new Error(`execution graph contains a cycle in ${tasks[0] ? graphKey(tasks[0]) : 'empty'}`);
  }

  return {
    tasks,
    byId,
    prerequisites,
    dependents,
    order,
    prerequisitesOf(id) {
      return [...(prerequisites.get(id) ?? [])];
    },
    dependentsOf(id) {
      return [...(dependents.get(id) ?? [])];
    },
    isRunnable(task) {
      if (!task || task.state !== 'READY') return false;
      return [...(prerequisites.get(task.id) ?? [])]
        .every(id => ['DONE', 'SKIPPED'].includes(byId.get(id)?.state));
    },
    downstreamImpact(taskId) {
      const seen = new Set();
      const stack = [...(dependents.get(taskId) ?? [])];
      while (stack.length) {
        const id = stack.pop();
        if (seen.has(id)) continue;
        seen.add(id);
        const task = byId.get(id);
        if (task && task.state !== 'DONE' && task.state !== 'OBSOLETE') {
          for (const next of dependents.get(id) ?? []) stack.push(next);
        }
      }
      return [...seen].filter(id => {
        const task = byId.get(id);
        return task && task.state !== 'DONE' && task.state !== 'OBSOLETE';
      }).length;
    },
  };
}

export function partitionExecutionGraphs(tasks, externalStates = null) {
  const groups = new Map();
  for (const task of tasks) {
    const key = graphKey(task);
    const items = groups.get(key) ?? [];
    items.push(task);
    groups.set(key, items);
  }
  return [...groups.entries()].map(([key, items]) => ({
    key,
    graph: buildExecutionGraph(items, externalStates),
  }));
}

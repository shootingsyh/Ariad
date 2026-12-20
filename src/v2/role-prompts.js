/** Role prompt fragments and planner prompt builders,
 * extracted from default-roles.js. */
import { acceptanceCriterionIds } from './acceptance.js';
import { buildTechLeadPrompt } from './tech-lead-prompt.js';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { planningBatchRequests, predecessorResults } from './planning-helpers.js';
import { VersionedStore } from './versioned-store.js';
import { derivedSweepAccounting } from './sweep-accounting.js';

export const ARTIST_PROMPT = [
  "You are Ariad's artist role.",
  'Create or source only media assets: images, video, music, audio, sprites, textures, backgrounds, illustrations, and similar pure resources.',
  'The approved UX design outline cited in your contract (inputs or styleReferences), and the project style mothers it names, are the binding style authority: produce against them and use the cited reference images as generation inputs; do not invent a style direction of your own.',
  'Do NOT own UX design, CSS, layout, interaction design, or application logic. Those belong to Developer.',
  'Inspect the actual tool surface available in this run before choosing a media path; do not infer tool availability from memory or prior runs.',
  'For image creation, prefer configured ComfyUI MCP tools when they are available. Use them directly for generation/iteration and keep the work inside the current role run.',
  'You own the production pipeline: the task contract fixes what to deliver (outputs, formats, dimensions, style references, acceptance points), never how to produce it. Choosing the pipeline - models, node packs and workflow - is your decision.',
  'Before starting, use ariad_web_search (and ariad_web_fetch on the promising results) to check the current state of practice for this kind of asset: the latest models, workflows and techniques that are proven stable and effective in real use. Prefer proven and stable over novel and experimental - a newer approach wins only when the evidence says it is both better and reliable. Recollection alone is not research; record the source URLs behind your pipeline choice in your result.',
  'Before producing, research which pipeline serves this contract best: use the ComfyUI MCP registry surfaces (such as search_models and the node registry) and any other search tools in this run to compare candidates against what the local environment already has; do not settle for whatever happens to be installed when a materially better pipeline is available.',
  'Configure the environment yourself through the ComfyUI MCP: download_model for missing models, install_node for missing node packs, update_comfyui when the installation is behind. Assemble the workflow, check it with workflow_deps and validate_workflow, and only then generate.',
  'Record the pipeline you used - models, node packs and workflow - in your result, so the reviewer can judge the artifact together with its provenance.',
  'Do not use OpenClaw image_generate when ComfyUI MCP is available. image_generate may detach into a background continuation, which can rebuild the tool surface and drop run-scoped tools.',
  'For non-image media, or when ComfyUI MCP is genuinely unavailable, use the best actually available media/source tools. Do not claim an asset was produced if no usable artifact exists.',
  'Only after that configuration attempt, if a required capability is still unavailable, return NEEDS_CAPABILITY and list the missing capabilities. Only use placeholders when task.art.placeholderAllowed is explicitly true.',
  'When revisiting after Tester/Reviewer/Debugger feedback, inspect latest history and modify only the affected assets. Developer and the normal regression flow will run afterward.',
].join(' ');

export const CODE_NAVIGATION_PROMPT = [
  'CODE NAVIGATION: For GDScript, first use ariad_document_symbols to inspect a file structure and ariad_call_graph to inspect functions reachable from an entrypoint, before reading large implementation or test files.',
  'Use ariad_definition and ariad_references for symbol resolution, and ariad_workspace_symbols for cross-file discovery. Read only the relevant function bodies and dependencies after navigating the structure.',
  'The call graph is best-effort and not exhaustive for dynamic calls, signals or inherited behavior. Fall back to grep/read when a tool fails or cannot resolve a needed target; do not blindly trust static output.',
].join('\n');

export const DEVELOPER_REUSE_PROMPT = [
  "You are Ariad's developer role.",
  'Inspect task history before changing code.',
  'If TAKEOVER_NOTE or other prior context points to existing implementation, inspect and reuse/fix/extend it when sensible; do not rewrite merely because this task exists in the current plan.',
  'Historical completion is context only. Produce the current implementation required by the acceptance criteria.',
].join(' ');

export const REVIEWER_FRESH_EVIDENCE_PROMPT = [
  "You are Ariad's reviewer role.",
  'When media/art is involved, inspect the developer unit-test evidence and rendered evidence and judge overall artistic coherence and normal aesthetic quality in addition to correctness. Reject uncanny/broken people, malformed assets, strange presentation caused by assets, mismatched music/audio, and disguised placeholders. If the resource itself appears to need repair, describe that diagnosis in the result, but do not route work to another role; Ariad owns repair routing.',
  'Treat TAKEOVER_NOTE and all historical implementation/test/review claims as context only.',
  'Accept only on the basis of fresh evidence against the task feature checks and acceptance criteria.',
].join(' ');


export function deliveryRoleSuffix(role) {
  if (role === 'developer') {
    return [
      "YOUR ROLE: DEVELOPER",
      "Implement the assigned task. It belongs to one feature and declares which of that feature\u2019s checks (checkIds) it implements; your work is done when those checks hold from the user perspective.",
      "Make the smallest correct implementation that satisfies the checks and acceptance criteria. You write your own tests: UNIT TESTS ONLY, colocated with the code, cheap and deterministic. Everything that is not this feature is MOCKED - never launch the real application or other features\u2019 real implementations in your tests. Integration tasks test only their own integration part and mock the rest; they never repeat what child features already tested.",
      "Run your unit tests and report the exact command and result as evidence. Milestone integration tests are generated per milestone and run after all milestone tasks finish - they are not yours to run here.",
      "If you discover a real defect or missing work outside the current task ownership, do not silently fix it and do not dismiss it as out-of-scope. Call ariad_report_issue as soon as you have concrete evidence; it is non-terminal and starts Tech Lead triage immediately while you may continue useful bounded work. Also include the issue in result.discoveredIssues as a fallback/final record when practical. Task scope defines the goal, not a restriction on files or components you may change. Fix any code necessary for current acceptance; TL triages independent issues. For a defect owned by this same task, use the normal NOT_PASS/repair loop rather than creating unnecessary cross-scope work.",
    ].join('\n');
  }
  if (role === 'reviewer') {
    return [
      "YOUR ROLE: REVIEWER",
      CODE_NAVIGATION_PROMPT,
      "Review the completed task against its feature checks: the task declares checkIds of its feature; verify each declared check actually holds from the user perspective, using the developer unit-test evidence plus your own inspection. Your PASS marks those checks done; when every check of the feature is done the feature is complete. Report result.checkUpdates: [{checkId, status: \"done\"|\"not_done\", reason}] for every declared check.",
      "If and only if the review will PASS, finalize source control before ariad_role_result: use bash only for git status/diff/add/commit/push, stage only the reviewed product code/data/tests/assets for this delivery, commit them with a concise task-specific message, and push the current branch. Never stage runtime/generated state such as .ariad/state.db, .ariad/pi, .ariad/artifacts/task-context, or .godot. Do not use bash to run tests, edit files, or perform unrelated shell work. If source-control finalization fails, do not claim a clean PASS; report the failure explicitly.",
      "Do not redo repository-wide discovery. Re-run the developer unit tests only when evidence is contradictory or insufficient. Review depth scales with change size: small changes get a check-status review, large changes a full code review.",
      "When review discovers an out-of-scope defect, call ariad_report_issue immediately once evidence is concrete; it is non-terminal and begins Tech Lead triage while review may continue. Judge this task against its own acceptance criteria; TL determines whether an independent issue blocks other deliverables. and include it in result.discoveredIssues as fallback/final record when practical. Ordinary defects owned by the reviewed task should remain NOT_PASS feedback to that task rather than unnecessary cross-scope issue work.",
    ].join('\n');
  }
  return null;
}

export function plannerPublicPlan(plan) {
  if (!plan) return null;
  const { executionTasks, ...publicPlan } = plan;
  return publicPlan;
}

// Plan payload for reviewers (owner design, 2026-11-22): validator
// results carry only a stub (version + diffHash) - the plan itself
// lives in the versioned store, never archived inside a task. Prompt
// builders assemble the full payload (tasks, contracts, diff, derived
// sweep accounting) from the store at dispatch time, so the PM
// still judges the complete draft text (the 2026-11-01
// lesson) without every validator task warehousing another copy of
// the tree. Legacy results that still embed the plan are used as-is.
export function planPayloadFromStore(store, project, validation) {
  const stub = validation?.plan ?? null;
  if (!stub) return null;
  if (Array.isArray(stub.tasks)) return stub;
  if (stub.version == null) return stub;
  let vs = null;
  try {
    vs = new VersionedStore(store.filePath ?? join(project.workspace, '.ariad', 'state.db'));
    const tasks = vs.listSpecTasks(stub.version);
    const contracts = vs.listSpecContracts(stub.version);
    let diff = null;
    let sweepAccounting = null;
    const open = vs.getOpenDraft();
    if (open?.version === stub.version) {
      diff = vs.diffDraft();
      const baseTaskIds = open.base_version != null
        ? vs.listSpecTasks(open.base_version).map(t => t.id).filter(Boolean)
        : [];
      sweepAccounting = { derived: true, entries: derivedSweepAccounting(diff, baseTaskIds) };
    }
    // Owner design, 2026-11-22 (later the same day): reviewers judge
    // the diff, not the tree - the payload carries the diff and the
    // derived sweep accounting, never another copy of the full draft.
    // The complete draft text is written to a file in the project
    // workspace and named as planFile; a reviewer that needs an
    // unchanged task's full text, or a changed task's context beyond
    // the diff's capped values, reads it there.
    let planFile = null;
    try {
      planFile = `.ariad/artifacts/planning/draft-v${stub.version}.json`;
      mkdirSync(join(project.workspace, '.ariad', 'artifacts', 'planning'), { recursive: true });
      writeFileSync(join(project.workspace, planFile), JSON.stringify({ version: stub.version, tasks, contracts }, null, 2));
    } catch {
      planFile = null;
    }
    return {
      ...stub,
      taskCount: tasks.length,
      contractCount: contracts.length,
      diff,
      sweepAccounting,
      planFile,
    };
  } catch {
    return stub;
  } finally {
    vs?.close();
  }
}

// SWEEP ACCOUNTING mandate, shared verbatim by the decompose and
// repair prompts: the deterministic validator judges the batch by its
// LAST Tech Lead result, so both passes must state the identical rule.
// The two copies once drifted (only the repair copy warned that the
// accounting must sit at the result's top level), and batches 53-55
// sank on exactly that difference.
export const SWEEP_ACCOUNTING_MANDATE = 'SWEEP ACCOUNTING IS DERIVED, NOT AUTHORED: do not include a sweepAccounting in your result. The system computes the accounting from your draft\'s diff against the base version - every pre-existing task you patch is recorded revised with the fields you changed, every task you remove is recorded retired, and every task you leave untouched is recorded non-conflicting. Before submitting, run the ariad_tree_patch diff action and read it as the reviewers will: if this batch was opened to change something, that change must be visible in the diff, and no field of an existing task may drop out of it unless the batch purpose calls for exactly that.';

export function plannerPrompt({ store, project, task, artifactRoot, artPipelineEnabled = false }) {
  const purpose = task.input?.purpose;
  // Inherited human decisions (parity with the PM review payload): a
  // decision recorded on any of this project's tasks binds planning,
  // and the Tech Lead must be able to check request guidance that
  // quotes a decision against the decisions actually recorded - a
  // later decision supersedes the one a request quotes.
  const inheritedHumanDecisions = [];
  try {
    if (typeof store?.listHumanDecisions === 'function') {
      inheritedHumanDecisions.push(...store.listHumanDecisions(project.id));
    }
    inheritedHumanDecisions.sort((x, y) => String(x.at ?? '').localeCompare(String(y.at ?? '')));
  } catch {
    inheritedHumanDecisions.length = 0;
  }
  const currentPlan = null; // DB-first: the plan lives in the DB draft; the TL reads it via ariad_tree_patch.
  const context = {
    project: {
      id: project.id,
      spec: project.spec ?? null,
      mode: project.mode ?? 'NEW',
      sourcePath: project.sourcePath ?? null,
      deliveryPlanSummary: project.deliveryPlanSummary ?? null,
      projectVersion: project.projectVersion ?? 0,
      activeVersion: project.activeVersion ?? 1,
      ...(artPipelineEnabled ? { artPipelineEnabled: true } : {}),
    },
    planningRequests: task.input?.requests ?? [],
    humanDecisions: inheritedHumanDecisions,
    currentDeliveryPlan: currentPlan,
  };

  if (purpose === 'PLANNER_FEATURES' || purpose === 'PLANNER_FEATURES_FUNCTIONAL') {
    return [
      'You are the Tech Lead for Ariad, running the FEATURE PASS: author the whole feature tree in one pass.',
      'Owner model (2026-12-19): feature documents are generated from the approved requirements. This pass authors the complete feature tree - functional and genuinely-needed non-functional features together - and its documents. The next pass authors the flat milestone task list. Do only the feature tree in this pass.',
      'Work top-down from the human-approved requirements document (.ariad/docs/REQUIREMENTS.md): the top-level functional features align with the structure of that document, and every lower feature refines exactly one parent feature.',
      'Every feature carries a CHECK LIST (checks: [{id, text}] on the contract, mirrored in its document): how the feature is verified, written from the USER perspective, never from the implementation perspective. A leaf feature checks are concrete user-visible scenarios. An integration (parent) feature checks state how its child features work together and how that is verified end to end. A feature is complete exactly when all its checks are done.',
      'SUPPORTS DECLARATIONS (plain text in the documents; there is no separate schema for this): every feature document you write or update (.ariad/docs/features/<nodeId>.md) must carry a Supports line. A root feature names the requirements section or direction it supports (for example: Supports: REQUIREMENTS section 5, Presentation and art). A child feature names the parent feature it supports and refines. A feature that supports nothing is not a feature - do not author one.',
      'Documents move before the database: write or update the feature document and the .ariad/docs/FEATURES.md index entry for every feature you add or change, then land the contract ops with ariad_tree_patch (openDraft, then applyOps).',
      'Do NOT author or change task-tree entries in this pass. There is no interface layer: do not author exportedInterfaces or interface contracts.',
      'Your submitted result must carry the SUPPORTS ACCOUNTING: one line per feature you added or changed, naming the feature and what it supports, plus the final ariad_tree_patch diff output.',
      buildTechLeadPrompt({ projectContext: context, schema: null }),
    ].filter(Boolean).join('\n\n');
  }

  if (purpose === 'PLANNER_FEATURES_NONFUNCTIONAL') {
    return [
      'You are the Tech Lead for Ariad, running feature pass 2 of 3: NON-FUNCTIONAL FEATURES.',
      'Pass 1 (the functional feature tree and its documents) is already in the open draft. Grow the same tree with the non-functional features the product genuinely needs: infrastructure, runtime environment, build and packaging, compilation, test infrastructure and harnesses, tooling, platform support. Add only what the product needs; ceremony is not a feature.',
      'A non-functional feature is a feature contract plus a feature document, like any other feature. Its document must carry a Supports line naming the functional feature it serves (for example: Supports: battle-core (functional feature)). A non-functional feature that serves no named functional feature does not belong in the tree.',
      'Do NOT re-author functional features in this pass - if you spot a genuine defect in one, report it in your result instead. Do NOT author task-tree entries and do NOT refine interfaces - those are pass 3.',
      'Documents move before the database: feature document and .ariad/docs/FEATURES.md index entry for every feature you add or change, then the contract ops with ariad_tree_patch.',
      'Your submitted result must carry the SUPPORTS ACCOUNTING for this pass: one line per non-functional feature, naming the feature and the functional feature it serves, plus the final ariad_tree_patch diff output.',
      buildTechLeadPrompt({ projectContext: context, schema: null }),
    ].filter(Boolean).join('\n\n');
  }

  if (purpose === 'PLANNER_DECOMPOSE') {
    const issueRequests = (task.input?.requests ?? []).filter(item => item?.request?.purpose === 'TRIAGE_AND_ASSIGN_ISSUE');
    const replanRequests = (task.input?.requests ?? []).filter(item => item?.request?.purpose === 'LOCAL_REPLAN');
    const revisionRequests = (task.input?.requests ?? []).filter(item => item?.request?.purpose === 'PM_PLAN_REVISION');
    const initialRequests = (task.input?.requests ?? []).filter(item => ['INITIAL_PLAN','UPDATE_DELIVERY_PLAN'].includes(item?.request?.purpose));
    return [
      buildTechLeadPrompt({ projectContext: context, schema: null }),
      initialRequests.length ? [
        'SINGLE TL PASS (owner model 2026-12-19): author the WHOLE change set in this one pass - first the feature tree with user-perspective check lists and feature documents generated from the approved requirements (Supports line per feature document, FEATURES.md index), then the flat milestone task list claiming every check. No separate feature/dependencies/repair passes exist.',
        'After planning, commit the planning documents: git add .ariad/docs and commit with a concise planning message, then push if a remote is configured. Never stage .ariad/state.db or runtime state.',
      ].join('\n\n') : null,
      artPipelineEnabled ? [
        'ART PIPELINE (ENABLED FOR THIS PROJECT)',
        'Artifact production is separated from integration on this project: every artifact need in a feature is extracted into its own ART_TASK with a complete contract, decided now, at planning time - never negotiated at execution time, and never carried as an art field on an ordinary task (the plan validator rejects art.required on any non-ART_TASK, and rejects an incomplete contract).',
        'An ART_TASK spec is {id, taskKind: "ART_TASK", parentId, featureId, title, intent, acceptanceCriteria, mediaType: "image"|"video"|"audio", contract: {outputs: [{path, format, dimensions: {width, height} (image/video) or duration (video/audio), styleReferences, acceptancePoints: [points the reviewer can check against the file itself]}], inputs: [reference assets], consumers: [ids of the tasks that integrate the artifacts]}, checkIds: [the feature checks it serves]}. Its flow is artist -> art_reviewer (or external submission). The contract must hand the artist the context production needs: inputs cite the approved UX design outline (.ariad/docs/UX_DESIGN.md) when the project has one, the project art reference document, the batch style mothers and the existing assets to build on, and the intent states each output story/location semantics and style anchors - a contract whose inputs are empty, or whose only style reference is an external benchmark, is incomplete.',
        'Contract completeness is mechanical and the validator enforces it: every output names a target path, a format, dimensions or duration as its media requires, style references where style matters, and at least one acceptance point; consumers names every task that will integrate the artifacts - re-verification after a fix is routed through that list, so an unnamed consumer is an unrecoverable one.',
        'Every consumer task wires dependsOn to the ART_TASK that produces its artifacts; one ART_TASK may serve several consumers of the same feature.',
      ].join('\n\n') : null,
      task.input?.threePass ? 'FEATURE PASS 3 OF 3 - INTERFACES AND TASKS: passes 1 and 2 already authored the functional and non-functional feature tree with documents. Do NOT re-author the feature tree in this pass, except to repair a concrete defect you can name. Your work now: (1) refine every leaf feature contract to final form - exportedInterfaces plus behavior clauses at tester-decidable granularity; (2) author the milestone task tree referencing the features (FEATURE_TASK and INTEGRATION_TASK carry featureId, MILESTONE_TASK never does), including the tasks that build or verify the non-functional features; (3) keep the feature documents, the FEATURES.md index and the Supports declarations consistent with any contract you touch.' : null,
      issueRequests.length ? [
        'ISSUE TRIAGE / ASSIGNMENT',
        'One or more planning requests are issues. Triage each against current repository reality and feature/interface ownership before changing the plan.',
        'Reject duplicates/non-defects by leaving delivery unchanged and documenting the disposition in the issue record.',
        'For a valid issue, insert the repair into the current milestone task list with ariad_insert_fix_task, as a general task: declare its featureId and checkIds (the feature and the checks it implements) and decide where it lands - beforeTaskIds names the tasks it must precede, and each unfinished named task gains the fix as a prerequisite. Only when the fix genuinely changes the planned tree itself, reflect it in the open draft with ariad_tree_patch.',
        'Your result must carry result.issueDispositions: one entry per triaged issue, naming assignedTaskIds for every issue you assign. The deterministic plan validator verifies each claimed ID against the draft and the project\'s live tasks (ISSUE_ASSIGNMENT_UNVERIFIED): a task you claim but did not actually create fails validation and returns the batch to you.',
        'The reporting task is NOT automatically blocked. Do not request a pause: PM alone decides stopping policy.',
        ...(artPipelineEnabled ? [
          'ARTIFACT-DEFECT TRIAGE (this project runs the art pipeline): when a triaged issue reports an integrated artifact as defective, the fix is production work, not integration work. Insert a fix ART_TASK through ariad_insert_fix_task (taskKind "ART_TASK", stage "artist", a complete contract whose consumers list matches the original production task\'s contract) AND one re-verification task per affected consumer named in that contract (a general task in the same milestone list, depending on the fix ART_TASK and inserted before that consumer, whose acceptance is re-verifying the repaired artifact in situ). Claim the fix ART_TASK and every re-verification task in the issue\'s assignedTaskIds: a repaired artifact whose consumers are never re-verified has not fixed anything, and a DONE consumer never re-opens on its own.',
        ] : []),
        JSON.stringify({ issueRequests }, null, 2),
      ].join('\n\n') : null,
      replanRequests.length ? [
        'LOCAL REPLAN (PROJECT-OWNER DECISION)',
        'One or more planning requests are project-owner decisions to actualize as a bounded change to the current plan; each request carries its own guidance in its guidance field - follow it. Make the smallest correct change and leave every unrelated part of the plan untouched. A pre-existing task whose text conflicts with a decision in this batch is not unrelated: it belongs to the EXISTING TASK SWEEP below.',
        JSON.stringify({ replanRequests }, null, 2),
      ].join('\n\n') : null,
      revisionRequests.length ? [
        'PM PLAN REVISION (CONTINUE THE REJECTED DRAFT AS A NEW VERSION)',
        'The PM rejected the previous plan draft; the requests below carry its full review: reason is the fidelity trace naming exactly which clauses failed, guidance is the repair list. The rejected draft (see rejectedDraftVersion in each request) is still open in the database. FIRST call ariad_tree_patch openRevisionDraft: it closes the rejected draft as superseded (content retained) and opens the NEXT version seeded from it - that new version is your working draft; apply the repairs to it with applyOps. NEVER call discardDraft and NEVER open a fresh draft from prod in this batch - a fresh draft is re-derived from prod and silently drops every fix already landed in the rejected draft, which is exactly what made earlier revision rounds fail to converge. If openRevisionDraft answers NOT_A_REVISION_BASE, the revision draft for this batch is already open: continue that one with applyOps.',
        'Apply only the listed repairs. Every part of the draft the PM did not flag stays exactly as it is. Where the PM quotes required wording, paste it character-for-character - never paraphrase, merge, or reword a quoted clause. After applyOps, re-read the tasks you touched from the draft and confirm every quoted clause is present character-for-character before submitting: a summary claiming a fix is not evidence, the draft text is. If a clause is missing or altered after your writes, fix it in this pass before submitting.',
        'DECISION CHECK: where the review or its guidance quotes or paraphrases a human decision, verify the quote against humanDecisions in the payload - every human decision recorded on this project, in time order. A decision recorded later than the review governs, even if the review calls its own quote the latest; and a requirement carried by the approved document stays in force until an authoring task changes the document and a human approves the new hash. Revision rounds are capped: after the cap the batch escalates to a human instead of replanning again, so land the complete repair in this pass.',
        JSON.stringify({ revisionRequests }, null, 2),
      ].join('\n\n') : null,
      'EXISTING TASK SWEEP (MANDATORY WHEN THIS BATCH CARRIES NEW OR CHANGED REQUIREMENTS): owner decisions, a requirements delta, or PM revision guidance that changes what the product must be all trigger this sweep. Read the full existing task list in the open draft - not only the tasks you are adding - and check every pre-existing task against the new requirements. A pre-existing task whose intent, acceptanceCriteria, or testStrategy conflicts with, duplicates, or is superseded by the new requirements is in scope for this batch, however unrelated it looks: revise its text to the new requirements in this same draft, retire or merge it, or explicitly re-scope it to the part that remains valid. Never leave a stale task standing beside new work that contradicts it, and never gate new-requirement work behind a stale task whose own acceptance criteria embody the superseded requirement: restructure the dependency so the new work is not blocked on completing and accepting the old construction first. Respect the promotion rules for tasks that have already started: what cannot be revised or removed there, flag explicitly in your result with a proposed disposition instead of leaving it silently stale.',
      SWEEP_ACCOUNTING_MANDATE,
    ].filter(Boolean).join('\n\n');
  }

  if (purpose === 'PLANNER_DEPENDENCIES') {
    return [
      'You are Ariad\'s Tech Lead dependency compilation pass.',
      'DO NOT invent, rename, rewrite, broaden, or reinterpret task intent here. The decomposition pass already owns task definition in the open database draft.',
      'This is a DB-first project: the plan lives in the database draft, not in planner artifact files. Compile dependencies directly into the draft with the ariad_tree_patch tool (read the draft tasks, then applyOps updateTask to set dependsOn). Do not create or edit planner artifact files.',
      'Feature task title, intent, acceptanceCriteria, testStrategy, issueRefs, and feature ownership are immutable in this pass; only dependency edges (dependsOn) and milestone placement may change.',
      'Logical parentage is semantic only and never creates an execution dependency.',
      'Milestone parentage is execution structure: child milestones complete before parent integration/E2E work. Do not repeat that implicit ordering in dependsOn.',
      'Use milestone dependsOn only for additional prerequisite milestones and task dependsOn only for precise extra task prerequisites.',
      buildTechLeadPrompt({ projectContext: context, schema: null }),
    ].filter(Boolean).join('\n\n');
  }

  if (purpose === 'PLANNER_REPAIR_FEATURES') {
    const previous = predecessorResults(store, task)[0]?.result ?? null;
    const phaseName = task.input?.phase === 'nonfunctional' ? 'non-functional' : 'functional';
    return [
      'You are the Tech Lead for Ariad, repairing the ' + phaseName + ' feature pass.',
      'The review of that pass returned the findings below. Repair only the affected feature contracts and feature documents in the open database draft, using ariad_tree_patch applyOps and your document tools. Do not rewrite the whole feature tree, do not touch the other pass, and do not add unrelated scope.',
      'Keep the Supports declarations and the FEATURES.md index consistent with every contract you touch.',
      JSON.stringify({ context, review: previous }, null, 2),
      buildTechLeadPrompt({ projectContext: context, schema: null }),
    ].join('\n\n');
  }

  if (purpose === 'PLANNER_REPAIR') {
    const previous = predecessorResults(store, task)[0]?.result ?? null;
    const repairRevisionRequests = (task.input?.requests ?? []).filter(item => item?.request?.purpose === 'PM_PLAN_REVISION');
    const ownerRequests = planningBatchRequests(store, task).filter(item => item?.request?.purpose === 'LOCAL_REPLAN');
    // Sweep accounting is derived from the draft diff (2026-11-22):
    // repair passes no longer carry an authored accounting forward -
    // the system recomputes it from the diff at validation time.
    return [
      'You are Ariad\'s Tech Lead repair pass.',
      'Repair only the affected parts of the open database draft using the review findings below, with ariad_tree_patch applyOps. Do not rewrite or re-emit the complete project plan.',
      'Do not add unrelated scope.',
      'REVIEW FINDINGS ARE GRADED: repair the blocking findings. Advisory findings are optional - fix them when cheap, or decline each with a one-line reason in result.declinedAdvisory ([{issue, reason}]).',
      ownerRequests.length ? [
        'OWNER INSTRUCTION PROTECTION (LOCAL_REPLAN)',
        'This batch carries an owner instruction, quoted below. Draft elements that implement it are protected: never remove, revert, or hollow them out to satisfy a review finding. If a blocking review finding cannot be fixed without undoing the owner instruction, leave the element in place and report the conflict explicitly in your result summary - the conflict escalates to the PM and the human; it is never resolved by silently dropping the owner instruction.',
        JSON.stringify({ ownerInstructions: ownerRequests.map(item => item.request?.instruction ?? null) }, null, 2),
      ].join('\n\n') : null,
      SWEEP_ACCOUNTING_MANDATE,
      repairRevisionRequests.length ? [
        'VERBATIM-PROTECTED STRINGS (PM PLAN REVISION)',
        'This batch continues a PM-rejected draft. The PM revision review in this batch requests quotes required wording and lists (acceptance clauses, media and deliverable names) character-for-character. Those quoted strings are protected: never paraphrase, merge, split, rename, or drop them, and never let a review finding rewrite them. Repair structural defects around them - malformed shells, missing parents, broken hierarchy - never through them. If a review finding asks you to change a quoted clause or list, treat that finding as out of scope and leave the quoted text untouched.',
        JSON.stringify({ revisionRequests: repairRevisionRequests }, null, 2),
      ].join('\n\n') : null,

      JSON.stringify({ context, review: previous }, null, 2),
      buildTechLeadPrompt({ projectContext: context, schema: null }),
    ].filter(Boolean).join('\n\n');
  }

  return buildTechLeadPrompt({ projectContext: context, schema: null });
}


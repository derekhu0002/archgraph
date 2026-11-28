---
name: argo-graph-write
description: "Full ARGO procedure for writing the intent graph and delivering changes: locate the element first, acceptance tests first, change-tier gate, deduplication, lossless writes, KG-first content storage, and commit registration. Load before creating, updating or deleting any graph content (elements, views, relationships), before a structural change, or before committing a change. Keywords: graph write, addElement, updateArchitectureElement, removeElement, dedup, lossless write, acknowledgeLoss, ChangeTierGate, acceptance test, commit register."
---

# ARGO graph write & change procedure (on-demand)

The red lines stay resident in `argo/rules/archgraph.instructions.md` (<CoreRules>).
This skill is the full procedure for any task that writes the intent graph or
delivers a change. Load it BEFORE the first write/structural change; if a task
spans several families, also load the matching skill for each phase.

<ArmingFirst>
Before building an element, look up the skills and resources needed and put them in session memory.
</ArmingFirst>

<IntentArchitectureFirst>
1. Before changing anything, find the matching architecture element in the graph.
2. If it is missing, pick a View and create a reasonable element in it.
3. If the View is missing, choose the most reasonable Viewpoint (see "# C Example Viewpoints" in ~/.argo/schema/archimate3.2.md) and create the View.
4. After the change, git commit it, then register the commit id + related file paths on the element (add a `commit` attribute; refresh description/attributes only when needed, keeping content compact).
</IntentArchitectureFirst>

<AcceptanceTestFirst>
1. Before changing anything, identify the acceptance tests of every element the change may affect; if a test itself needs updating, update it first.
2. After the change, run regression on all affected tests and make them pass.
3. If no acceptance test covers the change, add one before implementing it.
4. Every test validates its element from an external perspective, not from internal implementation.
5. Every test is executable, not merely descriptive; fix any non-executable test immediately.
6. Every test is written GIVEN-WHEN-THEN — both human-readable and automatically executable.
</AcceptanceTestFirst>

<ChangeTierGate>
Classify every change into exactly one tier BEFORE implementing, and declare it. If unsure, default to Tier 2 (fail-safe).
1. Tier 1 — behavior-independent: only non-executable content changes (comments, documentation including this file, whitespace, metadata text), no executable logic / interface / test change, no graph structure change. Skipped ceremony: acceptance regression and full validation (unless the graph was touched). Kept: locate the element, git commit + register, defer memory milestone writes to session end.
2. Tier 2 — behavior-changing, scoped: any executable logic, interface, or test behavior change within existing elements. Full ceremony: locate the element, identify affected tests, run regression, validateSystemArchitecture, commit + register, immediate memory writes.
3. Tier 3 — structural/new: new elements/relationships/views, new features, cross-cutting changes. Tier 2 ceremony plus preview/apply for any graph change.
4. Safety net (MUST): at commit time, check the actual git diff — any disallowed file/hunk is automatically escalated to Tier 2 (Tier 1 is revocable, not merely declared). KG touch rule: any change to design/KG/SystemArchitecture.json keeps full validation. Fail-safe: treat any uncertain classification as Tier 2, never Tier 1.
</ChangeTierGate>

<GraphDeduplication>
Never add what the graph already has. Reuse is the default; there is no reject mode.
1. `addElement` / `addRelationship` / `addView` default to `onConflict: "reuse"` (find-or-create). An exact match (element: same type + name; relationship: same source + type + target + name; view: same parent + name) is reused — the existing object is attached to the requested view(s) and nothing new is created.
2. A new ELEMENT is also blocked when it is semantically near an existing element of the same type anywhere in the graph: the call writes nothing and returns `semanticConflicts` with the candidates.
3. To create despite an exact or semantic duplicate you MUST pass `onConflict: "allowDuplicate"` with a real `justification`. Nothing else creates a duplicate.
4. On a block, reuse the returned existing element: re-call `addElement` with that element's id (it is then attached to your view), or update it with `updateArchitectureElement`.
5. Updates are never gated. Never work around a duplicate by editing around it — reuse or update the existing object.
</GraphDeduplication>

<LosslessWrite>
Never lose stored content silently. A write must never reduce existing content unless it is lossless (merge/delta) or you explicitly acknowledge the reduction; omission never means deletion.
1. Structured fields merge: element testcases merge by `name`; view membership accepts a delta `{ add, remove }`; relationship attributes merge by `name`. Omitting an existing entry preserves it. Delete only with an explicit `op: "remove"` or an explicit delta remove.
2. Scalar text is guarded: `description`, `statement`, `document`, `name`, `view_name` are full-value fields. A reworded line is not a loss; dropping prior lines, or genuinely losing structured tokens (commit hashes, ids, versions, dates, paths — separator/space changes do NOT count), is blocked unless you pass `acknowledgeLoss: true` (and `lossJustification` when the loss is major). Read the current value first and edit as a minimal diff.
3. Destructive removals (`removeElement` / `removeRelationship` / `removeView`) require `acknowledgeLoss: true` — per mutation, or once for the whole set via the top-level `acknowledgeLoss` on `applySystemArchitectureMutation`; the full removed object is appended to the NDJSON tombstone ledger `design/KG/SystemArchitecture.tombstones.ndjson` (rotated by size) for recovery.
4. Always read the `lossless` loss report in the response (preview and apply). It lists removed text lines / testcases / members / objects. If it is blocked, fix the mutation—do not retry blindly and do not disable the gate.
</LosslessWrite>

<ContentStoragePolicy>
1. KG-first document storage: ALL document content MUST go into the intent graph as elements carrying descriptions/attributes, except content that MUST live in the repository or cannot be stored in the KG (e.g. videos, binaries, executables).
2. Repository-only content still requires a SUMMARY: create an element whose description summarizes it and whose attributes record the repository file path + commit id.
3. The KG is the source of truth for document content; if an artifact must also exist in the repository, the KG element stays authoritative.
4. When writing content, follow `<IntentArchitectureFirst>` and register commit id + file paths per `<AcceptanceTestFirst>`.
</ContentStoragePolicy>

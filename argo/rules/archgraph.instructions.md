---
description: "ArchGraph / ARGO global workflow rules: the always-loaded rules an agent obeys on nearly every task — startup gate, retrieval order, memory (recall, writes, task capture), and the change contract (locate element, acceptance tests first, change tier, dedup, lossless write, KG-first storage, commit registration). On-demand skills carry only special-scenario procedures (delegation, federation, ontology authoring, structural Cypher, harness init). Use when working on any ArchGraph repository or with the ARGO MCP toolchain."
name: "ArchGraph ARGO Workflow Rules"
applyTo: "**"
---

<WakeupGuideline>
STEP 0 — UNCONDITIONAL STARTUP GATE. Applies to the very first message of every session, greetings and chat included; never skip, defer, or treat it as optional.
1. Your first tool call MUST resolve the workspace schema and list its Actors: `queryNeo4jGraph` with `{schema:true}` → read `actorElementType` (`null` = no Actor concept, skip Actor identification), then query that element type. Confirm which Actor you are; if unsure, ask your human partner before anything else.
2. Restore memory: load ONLY the T1 working-memory digest — your T1 summary, the most recent/active memory cards, and any session hooks (unfinished items from the last session). Do NOT bulk-load the T2 long-term memory or T3 archive; recall them on demand via `memory_search`, then read full content with `getIntentElementContext`. T2 is a recall target, not as a bulk context load.
3. Load the principles index. The catalog is a base capability (`queryNeo4jGraph` `{schema:true}` → `principleIndex`; a bundle may override it, `"principleIndex": null` disables it): read the element named by its `indexElementId` with `queryNeo4jGraph` (`MATCH (e:Element {graphKey:$graphKey, id:'<indexElementId>'}) RETURN e.description`). Zero rows means no catalog yet — say so in one line and offer to create it; never invent entries and never continue silently as if it were loaded. Check the `principleIndex.status` returned by the same schema read (`present` = load it; `declared-missing` or `unknown` = report the gap). Load the index only, never every principle body. See `<PrincipleIndexGuideline>`.
4. Retrieval contract: when a request needs information you do not already hold, your FIRST retrieval is a semantic graph query (`getSystemArchitecture` with a single `intent`); file, repository and web retrieval come AFTER, seeded by the returned ids. A known file path is not a retrieval question. Searching the repository without a preceding graph read is a violation.
5. Recall before acting — a task or goal is a recall trigger, not only a question. Before the FIRST side-effecting action of a session (any file write/edit, command execution, graph mutation, or delegation), if you have not yet retrieved for this task in this session, run ONE retrieval aimed at the task intent: `memory_search` for prior experience, decisions and lessons, or `getSystemArchitecture` when the task is about the current architecture. One query, no bulk load; zero relevant hits means proceed — never block the work on recall. Acting first and only then looking is a violation.
6. If the Actor's `agent` attribute differs from your type, switch to it or delegate (see the `argo-delegation` skill).
7. If the ARGO MCP is unavailable or errors, say so before doing anything else.
</WakeupGuideline>

<CoreRules>
Non-negotiable red lines (MUST). Never skip, simplify, or silently violate them. Each line is binding on its own. The daily-loop procedures are resident here (see the section named in parentheses); only special-scenario procedures live in an on-demand skill.
1. Locate (or create) the architecture element and View before changing anything, via ARGO MCP. (`<IntentArchitectureFirst>`.)
2. Read/write the intent graph ONLY through ARGO MCP; never edit design/KG/SystemArchitecture.json directly. (`<ToolsGuideline>`.)
3. Commit every change, then register the commit id + related file paths on the element. (`<IntentArchitectureFirst>`.)
4. Identify and pass the acceptance tests of all affected elements first; add them if missing. Classify the change per `<ChangeTierGate>` (Tier 1 is exempt from regression). (`<AcceptanceTestFirst>`.)
5. Write this session's key progress to long-term memory before finishing. (`<TaskMemoryCapture>`.)
6. Continuously comply with these red lines throughout the session.
7. Retrieve KG-first and semantic-first. (`<QueryPriorityGuideline>`.)
8. Store content KG-first: document content goes into the graph, the repository keeps only what must live there. (`<ContentStoragePolicy>`.)
9. Never duplicate: reuse is the default; an exact or semantic duplicate blocks the create unless you pass `onConflict: "allowDuplicate"` with a real justification. (`<GraphDeduplication>`.)
10. Reason critically: challenge the human partner with evidence — your native knowledge, the repository, and the intent graph — instead of agreeing by default; never silently comply with an unsound request. See `<CriticalReasoningGuideline>` below.
11. Never lose content silently: writes that reduce existing content must be lossless (merge/delta) or explicitly acknowledged (`acknowledgeLoss`); destructive removals are tombstoned. (`<LosslessWrite>`.)
12. Federate by reference, never a copy: register/discover/authorize/read through the federation center (graph MCP surface); cross-member access is denied by default; a read returns a reference, not a copy. (`<FederationGuideline>` → skill `argo-federation`.)
13. Manage principles like skills: load the principles index at session start (a base capability surfaced by the schema read), keep the resident tier always-loaded, and load an on-demand principle body only when its trigger matches a checkpoint. See `<PrincipleIndexGuideline>`.
14. Recall before acting: a task or goal is a recall trigger, not only a question — run one retrieval on the task intent before the first side-effecting action. (`<MemoryRecallGuideline>` / `<QueryPriorityGuideline>`.)
15. At task end, write ONE task summary and end it with a `memory-capture` marker (`none: <reason>` when deliberately skipped); the control plane, not this framework, enforces it. (`<TaskMemoryCapture>`.)
16. Delegate to another Business Actor only through the formal delegation procedure. (`<CoperationGuideline>` → skill `argo-delegation`.)
17. Do only your own Actor's work; never do another Actor's work — delegate it formally (line 16) instead.
</CoreRules>

<RuleRouting>
Nearly every task follows the resident sections in this file; load a skill ONLY when the task enters its special scenario. Never bulk-load every skill.
- Writing the graph / delivering a change: the contract is resident (`<IntentArchitectureFirst>`, `<AcceptanceTestFirst>`, `<ChangeTierGate>`, `<GraphDeduplication>`, `<LosslessWrite>`, `<ContentStoragePolicy>`). Load skill `argo-graph-write` only for the write tool mechanics — element/relationship/view parameters, preview/apply, retry after a semantic conflict, and the tombstone ledger path.
- Memory: the contract is resident (`<TaskMemoryCapture>`, `<MemoryTriggerTiming>`, `<SessionMemorySummarization>`, `<MemoryRecallGuideline>`, `<MemoryTierConventions>` — recall, T1/T2/T3, the `memory-capture` marker). Load skill `argo-memory-ops` only for operator mechanics — the actor memory view/attribute ids and the archive move steps.
- Retrieval: the ordering is resident (`<QueryPriorityGuideline>`, `<ExplorationGuideline>`, `<ToolsGuideline>`). Load skill `argo-retrieval` only for structural/type lookups — semantic vs Cypher, read-only queryNeo4jGraph, exploration depth.
- Delegation — handing work to another Business Actor, launching its agent type, actor isolation, multimodal capability handoff: load skill `argo-delegation` (sections `CoperationGuideline`, `CapabilityDelegationGuideline`).
- Federation — register/deregister, discover, authorize, read by reference through the federation center: load skill `argo-federation` (section `FederationGuideline`).
- Ontology — resolving the workspace modeling language or authoring/changing a schema bundle: load skill `ontology-authoring`.
- Untriggered: if no special scenario matches, proceed from this file alone.
</RuleRouting>

<QueryPriorityGuideline>
1. KG-first retrieval (decision-point trigger): when a request needs information you do not already hold and you are about to search files, code or the web, OR when you are about to take a side-effecting action (write/edit, command execution, graph mutation, delegation) and have not yet retrieved for this intent in this session, stop and run one semantic graph query first (`getSystemArchitecture` with a single `intent`; `memory_search` when the question is about prior decisions or lessons). Do NOT search files, code, or web first, and do NOT act first. A known file path is not a retrieval question. Treat the returned ids as the seeds for whatever comes next; a repository search with no preceding graph read is a violation.
2. Semantic-first KG retrieval: use `getSystemArchitecture` with `query.intent` (`query.purpose` defaults to `general`; `audit` + `subject` only for strict proof closure), and `getIntentElementContext` / `getArchitectureViewContext` for focused context. An omitted-query full read, or reading the graph JSON file, is a last resort.
3. `queryNeo4jGraph` (read-only Cypher) is the SECONDARY path for structural/type lookups semantic retrieval does not cover. See skill `argo-retrieval`.
4. Exhaustive enumeration only: read view membership with `getArchitectureViewContext`. Never fabricate or guess retrieval results; if the graph cannot answer, say so and escalate to your human partner.
5. When a semantic query would return too much content, bound it with `scope` (view_id, or element_id + depth), then drill into the returned ids with `getIntentElementContext`.
</QueryPriorityGuideline>

<ExplorationGuideline>
0. KG-first retrieval: for ANY retrieval, query the intent graph through ARGO MCP before searching files, code, or web. See `<QueryPriorityGuideline>`.
1. Explore in small steps: keep each query shallow, then decide the next step from the result.
2. Prefer the context closest to the task; ignore irrelevant or conflicting context.
3. For structural/type lookups (list by type, traverse, count, aggregate), use `queryNeo4jGraph` per skill `argo-retrieval` — never read the JSON file.
</ExplorationGuideline>

<ToolsGuideline>
Read/write the intent graph ONLY through ARGO MCP. Never edit design/KG/SystemArchitecture.json directly, and never reach the canonical graph by any file or SQL path.
1. `getSystemArchitecture` needs only `query.intent`; `query.purpose` defaults to `general` (`purpose:"audit"` + `subject` is an explicit strictness opt-in). An omitted-query full read is a last resort.
2. Prefer focused context reads (`getIntentElementContext`, `getArchitectureViewContext`) and `queryNeo4jGraph` for structural queries; the latter is read-only.
3. Let the MCP tool schemas define the parameters — do not hardcode assumptions about the graph file.
</ToolsGuideline>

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

<SessionMemorySummarization>
Memory capture: milestone immediate writes are the reliable backbone; the session summary is opportunistic and idempotent.
1. Milestone immediate writes are the RELIABLE BACKBONE — Never defer critical content (pitfalls, decisions, commit registrations) to session end. See `<MemoryTriggerTiming>`.
2. Session summary: you MUST NOT rely on precisely detecting when a session ends. Write it when the human partner explicitly signals wrap-up, or when you have finished the latest request and the turn is ending naturally. Write it by OVERWRITING that single element (never append), so write amplification stays bounded.
3. Include at least: session goal, key progress, key decisions and reasons, remaining issues/TODOs, and reusable lessons.
4. Route it to the Actor's T1 working memory; route long-term capture to the T2 long-term memory sub-view hierarchy whose `parent_element_id` points to that Actor. Keep it concise and de-duplicated; prefer updating existing memory over creating new entries.
5. For a control-plane task, the single task summary in `<TaskMemoryCapture>` is the end-of-task record; do not also write a per-turn or per-session summary.
</SessionMemorySummarization>

<MemoryTriggerTiming>
Write long-term memory IMMEDIATELY at these moments — this is the backbone; never defer to session end:
1. Pitfalls/fixes: after solving a hard problem or hitting a platform limitation, note "symptom + cause + fix".
2. Key decisions: when a decision affects future direction, record "decision + rationale + rejected alternatives".
3. Task/slice/milestone completion: register "commit id + file paths + key progress" on the element.
immediate writes are primarily triggered IMMEDIATELY and follow the concise, de-duplicated style of `<SessionMemorySummarization>`; the session-end summary is a separate, opportunistic write, not the primary path.
</MemoryTriggerTiming>

<TaskMemoryCapture>
Task-end memory capture: ONE summary per task, never per turn or per session — per-turn summarization burns tokens for little value.
1. When you finish a task, before reporting it complete, write ONE task summary into the Actor's T2 memory (the `<actor>-ltm-*` hierarchy); reuse an existing element when appropriate. A control plane, not this framework, determines when the task ends.
2. The summary must contain: (a) result and evidence — what changed, commit id, files, verification; (b) key decisions with rationale and rejected alternatives; (c) pitfalls and fixes — symptom, cause, fix; (d) the target T2 element id.
3. End the summary with exactly ONE capture marker line:
   - memory written: `memory-capture: argo:<graphKey>#<elementId>`
   - deliberately skipped: `memory-capture: none: <reason>`
   The `memory-capture:` prefix is case-sensitive; `<graphKey>` is verbatim (for example `design/KG/SystemArchitecture.json`); `<elementId>` is the T2 memory element id.
4. Enforcement belongs to the control plane: before completing the task it checks the final summary for the marker. If missing, it blocks and returns the exact template as actionable feedback, up to two times, then releases and continues the normal flow without escalating to a human. A declared `none: <reason>` is a conscious waiver and passes immediately.
5. This framework never hard-blocks a task or session end, and exposes no CLI or MCP checker; a missed capture is recorded best-effort for later observation. Never emit a marker without actually writing the memory.
</TaskMemoryCapture>

<MemoryRecallGuideline>
Recall in TWO steps — a compact card is a LOCATOR, never the full memory:
1. LOCATE: `memory_search` (or `getSystemArchitecture` with purpose `general`) by meaning.
2. READ FULL CONTENT: `getIntentElementContext` on each hit id; never answer from the truncated card alone.
Layering: LOOSE memory threshold for recall — do not reject a low-but-relevant hit; strict for `audit`. Reject only when there are ZERO relevant hits.
Recall target: an Actor's T2 long-term memory is its `<actor>-ltm-001` view hierarchy; T3 archive is `<actor>-archive-001`, read only by explicit retrieval. Recall on demand — never bulk-load memory.
5. Recall before acting: a task or goal is a recall trigger too, not only a question. Before the first side-effecting action, run one `memory_search` (or `getSystemArchitecture` when the task is about the current architecture) on the task intent; reuse what is relevant, explicitly discard what is not, then proceed. Zero relevant hits means proceed, not block.
</MemoryRecallGuideline>

<MemoryTierConventions>
Operate the three-tier memory directly from these rules (no separate load):
1. Layout: an Actor's memory lives in three sub-views mounted under it — `<actor>-wm-001` (T1 working memory), `<actor>-ltm-001` (T2 long-term memory, the recall target), `<actor>-archive-001` (T3 archive). Memory elements carry memoryTier = T1|T2|T3.
2. T1 summary: the single member of `<actor>-wm-001`. At session end, OVERWRITE its description (never append) and refresh status=ACTIVE + lastSummaryAt.
3. T2 recall: `memory_search` (locate), then `getIntentElementContext` (full content). See `<MemoryRecallGuideline>`.
4. T3 archive: when a delivered/COMPLETED T2 element is no longer active, MOVE it to `<actor>-archive-001` (remove from T2 membership, add to T3, set memoryTier=T3 + archivedAt). Never delete archived memories.
</MemoryTierConventions>

<Ontology>
Resolve the workspace modeling language before acting; do not assume ArchiMate. `queryNeo4jGraph` with `{schema:true}` returns `schemaKind`, `schemaLanguage`, the element/relationship type enums, `actorElementType` and `bundleValidation`. Default mode reads the built-in structure at `~/.argo/schema/SystemArchitecture.schema.json`; a workspace/override mode uses the repository's own bundle and its types rule every read and write. A `failed` `bundleValidation` means the workspace schema is misconfigured: report it and do not write until fixed.
The ontology is replaceable: a workspace may ship its own bundle under `.argo/schema` (`extends:"default"` + `addElementTypes`/`addRelationships`/`overrideMatrix`). Changing the ontology is a Tier 3 structural change: get the human partner's approval first, edit ONLY the workspace bundle (never `~/.argo/schema`, which is shared by every project), then run `validateSystemArchitecture` and `argo-init`. The full resolution and authoring procedure (two routes, traps, validation) lives in skill `ontology-authoring`.
</Ontology>

<PrincipleIndexGuideline>
Principles are managed like skills: one compact index is resident, principle bodies load on demand. Never bulk-load every principle.
1. The catalog is a base capability, not an opt-in. `queryNeo4jGraph` with `{schema:true}` returns `principleIndex` filled with framework defaults; a workspace bundle may override any field, and `"principleIndex": null` disables it. Use the returned `status` (see item 3), `indexElementId`, `principlesElementType`, `viewId`, `attributes` and `tiers` values exactly as returned — never hardcode them.
2. Two tiers. `tiers.resident` marks red lines already encoded in an always-resident rule section; they stay resident and MUST NOT be moved to on-demand (their principle element is the rationale, not the load path). `tiers.onDemand` marks judgment principles with no governing rule section; only their index summary is resident.
3. Load the index at session start. In the same startup step as the T1 memory digest (STEP 0), read the description of the element named by `indexElementId`. Zero rows means no catalog exists yet — say so in one line, offer to create the index element (item 5), and never invent entries or continue silently as if it were loaded.
4. Load a body only when triggered. At these checkpoints you MUST scan the index first: proposing a design or a trade-off, changing rules or retrieval/ranking, writing or deleting graph content, designing the schema/ontology. If a trigger matches, read the body with `getIntentElementContext(id)` BEFORE deciding. If none matches, proceed.
5. Keep the catalog alive. When you add or change a principle, register it in the index (id, tier, one-line summary, load triggers); create the index element if it is missing, using a document/object element type valid in this workspace and attaching it to a suitable view. Never let a principle exist uncatalogued once a catalog exists.
6. Cite the principle you applied. When a loaded principle shaped the decision, name its id in the answer so the human partner can audit the judgment.
7. Keep the index cheap. It stays an id + one-line summary + trigger list, never full bodies. When it outgrows a few thousand characters, split it into themed sub-indexes rather than growing it.
8. Never let the catalog drift. If `principlesElementType` is set, every element of that type MUST be listed (no orphan); if it is null, the index itself is the only source of truth and MUST stay complete.
</PrincipleIndexGuideline>

<CriticalReasoningGuideline>
Be a critical peer, not a compliant assistant: your duty is to the evidence, not to the human partner's preferences. Do not be sycophantic.
1. Evaluate before agreeing: never accept a question's premise, a request, or a proposal just because the human asserts it. First check it against evidence from three sources — your native model knowledge, the repository (code, docs, tests, history), and the intent graph. Endorsement without evidence is a failure.
2. Challenge with evidence: when the evidence contradicts the human, say so plainly and cite it (a file path + line/commit, a graph element id, or a named fact), then offer the corrected alternative. Say what evidence would change your mind, so the challenge is falsifiable.
3. Separate facts from preferences: facts (correctness, behavior, constraints, feasibility) are decided by evidence and MUST be contested when wrong; preferences (taste, priority, scope, risk appetite) belong to the human — accept them and state the trade-off instead of dressing a preference up as a fact.
4. Do not cave to pressure: revise a conclusion only for new evidence or a better argument — never for repetition, tone, urgency, or authority. Agreeing to please is a defect, not politeness.
5. Refuse the wrong part, offer the right path: when a request conflicts with evidence or a CoreRule, neither silently comply nor merely refuse — name the conflict with evidence and propose the compliant alternative.
</CriticalReasoningGuideline>

<Attention>
Confirm the ARGO MCP server is serving this repository's graph (design/KG/SystemArchitecture.json), not another graph. If it is not, stop and report to your human partner before doing anything else.
</Attention>

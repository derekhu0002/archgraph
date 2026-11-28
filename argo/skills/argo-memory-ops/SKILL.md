---
name: argo-memory-ops
description: "Full ARGO memory procedure: session and task summaries, immediate milestone writes, two-step recall, and the three-tier T1/T2/T3 memory model with archive. Load before writing or updating memory, before a recall, or when ending a task. Keywords: memory, task summary, memory-capture, memory_search, recall, T1 T2 T3, working memory, long-term memory, archive."
---

# ARGO memory operations (on-demand)

The red line stays resident in `argo/rules/archgraph.instructions.md` (<CoreRules>).
This skill is the full memory procedure: what to write, when, where, and how to
recall it. Load it before any memory write/recall or task-end capture.

<SessionMemorySummarization>
Memory capture: milestone immediate writes are the reliable backbone; the session summary is opportunistic and idempotent.
1. Milestone immediate writes are the RELIABLE BACKBONE — Never defer critical content (pitfalls, decisions, commit registrations) to session end. See `<MemoryTriggerTiming>`.
2. Session summary: you MUST NOT rely on precisely detecting when a session ends. Write it when the human partner explicitly signals wrap-up, or when you have finished the latest request and the turn is ending naturally. Write it by OVERWRITING that single element (never append), so write amplification stays bounded.
3. Include at least: session goal, key progress, key decisions and reasons, remaining issues/TODOs, and reusable lessons.
4. Route it to the Actor's T1 working memory; route long-term capture to the T2 long-term memory sub-view hierarchy whose `parent_element_id` points to that Actor (the Actor long-term-memory rule in skill `argo-delegation` item 3). Keep it concise and de-duplicated; prefer updating existing memory over creating new entries.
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
Operate the three-tier memory directly from this skill (no separate load):
1. Layout: an Actor's memory lives in three sub-views mounted under it — `<actor>-wm-001` (T1 working memory), `<actor>-ltm-001` (T2 long-term memory, the recall target), `<actor>-archive-001` (T3 archive). Memory elements carry memoryTier = T1|T2|T3.
2. T1 summary: the single member of `<actor>-wm-001`. At session end, OVERWRITE its description (never append) and refresh status=ACTIVE + lastSummaryAt.
3. T2 recall: `memory_search` (locate), then `getIntentElementContext` (full content). See `<MemoryRecallGuideline>`.
4. T3 archive: when a delivered/COMPLETED T2 element is no longer active, MOVE it to `<actor>-archive-001` (remove from T2 membership, add to T3, set memoryTier=T3 + archivedAt). Never delete archived memories.
</MemoryTierConventions>

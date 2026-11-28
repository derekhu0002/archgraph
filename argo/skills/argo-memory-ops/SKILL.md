---
name: argo-memory-ops
description: "Operator mechanics for ARGO three-tier memory: the actor working/long-term/archive view ids, the memoryTier and lastSummaryAt attribute names, and the step-by-step archive move. The memory CONTRACT (immediate trigger writes, session summary, task-end summary with the memory-capture marker, two-step recall, T1/T2/T3 layout) is RESIDENT in argo/rules/archgraph.instructions.md — load this skill only when you need the operator detail. Keywords: memory, T1 T2 T3, memoryTier, working memory view, long-term memory view, archive move, lastSummaryAt, memory-capture, recall."
---

# ARGO memory — operator mechanics (on-demand)

The memory CONTRACT is resident (`<TaskMemoryCapture>`, `<MemoryTriggerTiming>`,
`<SessionMemorySummarization>`, `<MemoryRecallGuideline>`, `<MemoryTierConventions>`).
This skill only carries the operator detail for actually performing a memory operation
against the graph. Do not restate the contract here — the resident rule wins on conflict.

<MemoryOperatorDetails>
1. Locate the views first: `<actor>-wm-001` (T1), `<actor>-ltm-001` (T2), `<actor>-archive-001` (T3). They are sub-views whose `parent_element_id` points at the Actor, so resolve them with `getArchitectureViewContext` rather than guessing ids.
2. T1 write: update the single member element in place — set `description` to the new digest, `status=ACTIVE`, `lastSummaryAt=<iso time>`; never append a second T1 element.
3. T2 write: create or update one element and attach it to `<actor>-ltm-001` via `addArchitectureElement` (`view_ids: ['<actor>-ltm-001']`) or `updateArchitectureElement`; set `memoryTier=T2` and the delivery/commit attributes the contract requires.
4. Archive move (never delete): `removeArchitectureElement` with `view_ids: ['<actor>-ltm-001']` (removes from T2 only), then `addArchitectureElement` with `view_ids: ['<actor>-archive-001']`, and set `memoryTier=T3` + `archivedAt` on the same element.
5. Recall lookup: `memory_search` returns cards with `id`, `name`, `type`, `score`, `description_length`; always follow with `getIntentElementContext` on the chosen id before answering.
6. Never emit a `memory-capture:` marker pointing at an element you did not actually write — the control plane checks the marker, not the element.
</MemoryOperatorDetails>

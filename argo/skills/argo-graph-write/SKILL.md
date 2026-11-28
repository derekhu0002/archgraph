---
name: argo-graph-write
description: "Write-tool mechanics for the ARGO intent graph: the add/update/remove tool parameters, onConflict retry after a semantic conflict, preview vs apply, validation commands, and the tombstone ledger path. The write contract itself (locate the element, acceptance tests first, change tier, dedup, lossless write, KG-first storage, commit registration) is RESIDENT in argo/rules/archgraph.instructions.md — load this skill only when you need the tool-level detail. Keywords: graph write, addElement, updateArchitectureElement, removeElement, onConflict, allowDuplicate, semanticConflicts, acknowledgeLoss, preview, apply, tombstone, validation."
---

# ARGO graph write — tool mechanics (on-demand)

The write CONTRACT is resident (`<IntentArchitectureFirst>`, `<AcceptanceTestFirst>`,
`<ChangeTierGate>`, `<GraphDeduplication>`, `<LosslessWrite>`, `<ContentStoragePolicy>`).
This skill only carries the tool-level detail that the tools themselves do not make obvious.
Do not restate the contract here — if the two ever disagree, the resident rule wins.

<WriteToolDetails>
1. `addArchitectureElement` / `addArchitectureRelationship` / `addArchitectureView` take the object plus `view_ids`; `element.id` / `relationship.id` / `view.view_id` are OPTIONAL (omit to let the server allocate one). Elements never exist outside a view, so `view_ids` is required.
2. `onConflict` accepts only `reuse` (default) and `allowDuplicate`; `allowDuplicate` requires a non-empty `justification`. A blocked create returns the candidate(s); re-call with the returned id, or use `updateArchitectureElement`.
3. `updateArchitectureElement` treats `patch.attributes` as a targeted merge: single-valued attributes upsert by `name`, multi-valued ledgers (e.g. `commit`) upsert by `name`+`value`, `{name, op:"remove"}` deletes. Untouched attributes are preserved.
4. For multi-step or dependent changes use `previewSystemArchitectureMutation` first, then `applySystemArchitectureMutation`; both run schema, graph, view and modeling-language validation.
5. Destructive removals append the removed object to the NDJSON tombstone ledger `design/KG/SystemArchitecture.tombstones.ndjson` (rotated by size) — read it if you need to recover a mistakenly removed object.
</WriteToolDetails>

<WriteValidation>
1. After a graph write run `validateSystemArchitecture`; a `failed` result blocks delivery.
2. Register the commit id and the touched file paths as a `commit` attribute on the element (see resident `<IntentArchitectureFirst>` item 4).
3. If the tool reports a `lossless` block, the mutation is rejected — fix the mutation (merge or `acknowledgeLoss`) rather than retrying the same payload.
</WriteValidation>

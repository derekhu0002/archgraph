---
name: argo-retrieval
description: "Full ARGO retrieval procedure: KG-first and semantic-first ordering, scoped semantic reads, focused context reads, and read-only Cypher (queryNeo4jGraph) for structural lookups. Load before retrieving architecture or decision context, before exploring files/code/web, or before any structural query. Keywords: retrieval, KG-first, semantic search, getSystemArchitecture, getIntentElementContext, queryNeo4jGraph, Cypher, scope, exploration."
---

# ARGO retrieval (on-demand)

The red line stays resident in `argo/rules/archgraph.instructions.md` (<CoreRules>).
This skill is the full retrieval and exploration procedure. Load it before any
retrieval or exploration so the ordering (KG-first, semantic-first) is explicit.

<QueryPriorityGuideline>
1. KG-first retrieval (decision-point trigger): when a request needs information you do not already hold and you are about to search files, code or the web, OR when you are about to take a side-effecting action (write/edit, command execution, graph mutation, delegation) and have not yet retrieved for this intent in this session, stop and run one semantic graph query first (`getSystemArchitecture` with a single `intent`; `memory_search` when the question is about prior decisions or lessons). Do NOT search files, code, or web first, and do NOT act first. A known file path is not a retrieval question. Treat the returned ids as the seeds for whatever comes next; a repository search with no preceding graph read is a violation.
2. Semantic-first KG retrieval: use `getSystemArchitecture` with `query.intent` (`query.purpose` defaults to `general`; `audit` + `subject` only for strict proof closure), and `getIntentElementContext` / `getArchitectureViewContext` for focused context. An omitted-query full read, or reading the graph JSON file, is a last resort.
3. `queryNeo4jGraph` (read-only Cypher) is the SECONDARY path for structural/type lookups semantic retrieval does not cover. See `<GraphQueryGuideline>`.
4. Exhaustive enumeration only: read view membership with `getArchitectureViewContext`. Never fabricate or guess retrieval results; if the graph cannot answer, say so and escalate to your human partner.
5. When a semantic query would return too much content, bound it with `scope` (view_id, or element_id + depth), then drill into the returned ids with `getIntentElementContext`.
</QueryPriorityGuideline>

<ExplorationGuideline>
0. KG-first retrieval: for ANY retrieval, query the intent graph through ARGO MCP before searching files, code, or web. See `<QueryPriorityGuideline>`.
1. Explore in small steps: keep each query shallow, then decide the next step from the result.
2. Prefer the context closest to the task; ignore irrelevant or conflicting context.
3. For structural/type lookups (list by type, traverse, count, aggregate), use `queryNeo4jGraph` per `<GraphQueryGuideline>` — never read the JSON file.
</ExplorationGuideline>

<ToolsGuideline>
Read/write the intent graph ONLY through ARGO MCP. Never edit design/KG/SystemArchitecture.json directly, and never reach the canonical graph by any file or SQL path.
1. `getSystemArchitecture` needs only `query.intent`; `query.purpose` defaults to `general` (`purpose:"audit"` + `subject` is an explicit strictness opt-in). An omitted-query full read is a last resort.
2. Prefer focused context reads (`getIntentElementContext`, `getArchitectureViewContext`) and `queryNeo4jGraph` for structural queries; the latter is read-only.
3. Let the MCP tool schemas define the parameters — do not hardcode assumptions about the graph file.
</ToolsGuideline>

<GraphQueryGuideline>
Use `queryNeo4jGraph` for structural/type lookups. It never mutates the canonical graph.
1. Scope every query to the current graph with the injected `$graphKey` parameter.
2. Never submit write clauses (CREATE, MERGE, DELETE, SET, REMOVE, DROP, LOAD CSV, FOREACH, IN TRANSACTIONS); they are rejected.
3. Semantic/context reads (`getSystemArchitecture`, `getIntentElementContext`, `getArchitectureViewContext`) are the PRIORITY path; Cypher is the SECONDARY path per `<QueryPriorityGuideline>`.
</GraphQueryGuideline>

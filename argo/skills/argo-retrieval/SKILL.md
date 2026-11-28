---
name: argo-retrieval
description: "Structural retrieval mechanics for the ARGO intent graph: when to use read-only Cypher (queryNeo4jGraph) instead of semantic retrieval, how to scope a query with $graphKey, and the read-only clause rules. The retrieval ORDER (KG-first, semantic-first, two-step recall, exploration depth) is RESIDENT in argo/rules/archgraph.instructions.md — load this skill only for structural/type lookups. Keywords: retrieval, semantic search, queryNeo4jGraph, Cypher, structural lookup, graphKey, scope, read-only, exploration."
---

# ARGO structural retrieval (on-demand)

The retrieval ORDER is resident (`<QueryPriorityGuideline>`, `<ExplorationGuideline>`,
`<ToolsGuideline>`). This skill only carries the structural/Cypher mechanics that a
semantic read cannot express. Do not restate the ordering contract here.

<GraphQueryGuideline>
Use `queryNeo4jGraph` for structural/type lookups. It never mutates the canonical graph.
1. Scope every query to the current graph with the injected `$graphKey` parameter.
2. Never submit write clauses (CREATE, MERGE, DELETE, SET, REMOVE, DROP, LOAD CSV, FOREACH, IN TRANSACTIONS); they are rejected.
3. Semantic/context reads (`getSystemArchitecture`, `getIntentElementContext`, `getArchitectureViewContext`) are the PRIORITY path; Cypher is the SECONDARY path.
4. The projection is documented: call `queryNeo4jGraph` with `{schema:true}` to get the node labels, relationship types, property keys and the workspace element/relationship type enums before writing a query.
5. Typical structural questions: count/list elements by `type`, list relationships by type, find elements by id prefix, or check view membership counts per view.
</GraphQueryGuideline>

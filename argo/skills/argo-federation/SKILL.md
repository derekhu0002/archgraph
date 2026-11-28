---
name: argo-federation
description: "Full ARGO federation procedure: register or deregister a project at the federation center, discover members, authorize before reading, read other members by reference (never a copy), keep graphs sovereign, and fall back to cached discovery when the center is unreachable. Load before any federation action. Keywords: federation, register, deregister, discover, authorize, reference not copy, one center, graph MCP, sovereign graph."
---

# ARGO federation (on-demand)

The red line stays resident in `argo/rules/archgraph.instructions.md` (<CoreRules>).
This skill is the full federation procedure. Load it before any federation
action (register/deregister/discover/authorize/read).

<FederationGuideline>
When your project participates in a federation, act through the federation center (one central platform reached over the graph MCP):
1. Register or exit: register your project with the center to join; deregister it to leave. Do this as the project's own Agent together with your human partner — no separate external approval is required.
2. Discover before relying: query the center for the members that exist and what each offers (purpose, capabilities, open interfaces).
3. Authorize before you read: read another member's opened content only after that member explicitly authorizes you; access is denied by default, assume no trust between members.
4. Reference, not a copy: a read returns a reference, not a copy of another member's content; never persist a copy. The center holds only federation metadata (membership, interfaces, grants); each member's own graph stays the single source of truth.
5. Never merge graphs: members stay independent; keep your own graph sovereign.
6. One center: use the single federation center; if it is unreachable, fall back to locally cached discovery/grants and say so.
7. Surface: do register / deregister / discover / authorize / read through the center's graph MCP tools; never reach the center by a file or SQL path.
</FederationGuideline>

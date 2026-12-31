# ArchGraph

**Architecture Driven Development (ADD) for teams building software with AI agents.**

**English** · [简体中文](README.zh-CN.md)　|　[Website](https://archgraph.org/?lang=en) · [Install](#install) · [Studio guide](https://archgraph.org/docs/studio.html?lang=en) · [Custom ontology](https://archgraph.org/docs/ontology.html?lang=en) · [Framework](https://archgraph.org/docs/capabilities.html?lang=en)

In ArchGraph Studio, assign work directly from an architecture diagram. Select **Order Service**, specify a retry rule, ask Codex or OpenCode to implement it, then return to the component to review the test results and delivery history.

[![ArchGraph Studio showing Order Service, its dependencies, properties and notes](docs/studio-images/windows.png)](https://archgraph.org/docs/studio.html?lang=en#windows)

## Install

**ArchGraph Studio 0.31.0** · Use **Node.js ≥ 24.10** for full functionality, including SQL search. The base ARGO toolchain declares **Node.js ≥ 18**. For AI tasks, install and authenticate Codex or OpenCode locally. Development tasks require a Git repository root with an initial commit.

```bash
npm install -g archgraph-argo
argo-deploy
```

`argo-deploy` registers the `argo` MCP server (Model Context Protocol) and installs skills and rules for GitHub Copilot, Cursor, OpenCode, DeepSeek Harness, OpenClaw and Codex. Complete the settings in `~/.argo/.env` and restart your host. Configure Neo4j and an OpenAI-compatible embedding endpoint for semantic retrieval.

### First use in a new workspace

Run this command from the project root. During initialization, QEA projection generates the MDG technology XML from the project ontology. Studio uses it for diagram types, Toolbox items and relationship rules. For a custom ontology, prepare a compatible starter graph first.

```bash
argo-init
```

Alternatively, choose a new directory in Studio and confirm initialization. Studio runs `argo-init` for you. Pick one of these two paths.

**Existing QEA file?** Opening it does not generate the MDG. Check the XML in `.argo/ea/` and confirm the matching technology is enabled in **File → MDG Technology Management**. If it is missing, [check or restore the MDG](https://archgraph.org/docs/getting-started.html?lang=en#mdg). Back up your model before rerunning `argo-init`, which performs a full QEA projection.

### Open Studio

```bash
archgraph-argo modeler --choose
```

Select an existing `.qea` in the local browser window, or initialize a new workspace with the default ontology. From an existing project directory, `archgraph-argo modeler` opens the detected model. Use `--qea <file>` to select one explicitly.

## Learn Studio by doing

[The Studio manual](https://archgraph.org/docs/studio.html?lang=en) follows an order processing model through 16 lessons with 20 screenshots. Start at the beginning or jump to a task.

| Goal | Tutorials |
| --- | --- |
| Set up a workspace | [Open a project](https://archgraph.org/docs/studio.html?lang=en#open) · [Dock windows](https://archgraph.org/docs/studio.html?lang=en#windows) · [Packages and diagrams](https://archgraph.org/docs/studio.html?lang=en#browser) |
| Draw the architecture | [Use the Toolbox](https://archgraph.org/docs/studio.html?lang=en#toolbox) · [Navigate the canvas](https://archgraph.org/docs/studio.html?lang=en#diagram) · [Connect elements](https://archgraph.org/docs/studio.html?lang=en#connector) · [Edit attributes](https://archgraph.org/docs/studio.html?lang=en#properties) |
| Organize a busy diagram | [Nested layout](https://archgraph.org/docs/studio.html?lang=en#layout) · [Route all connectors](https://archgraph.org/docs/studio.html?lang=en#routing) |
| Explore the model | [SQL search](https://archgraph.org/docs/studio.html?lang=en#search) · [Trace dependencies](https://archgraph.org/docs/studio.html?lang=en#history) · [Compare with a baseline](https://archgraph.org/docs/studio.html?lang=en#audit) |
| Deliver a change | [Specify a test](https://archgraph.org/docs/studio.html?lang=en#model) · [Delegate](https://archgraph.org/docs/studio.html?lang=en#delegate) · [Verify independently](https://archgraph.org/docs/studio.html?lang=en#verify) · [Agent history](https://archgraph.org/docs/studio.html?lang=en#trace) |

Need a domain-specific vocabulary? [Extend the default ontology](https://archgraph.org/docs/ontology.html?lang=en#extend), then follow the [Team Graph walkthrough](https://archgraph.org/docs/case-team-graph.html?lang=en) to define types and test relationship direction.

## How to use

A customer submits an order. The server saves it, but the response times out. **Can the client safely retry?** In ArchGraph Studio, you can define the answer on the **Order Service**, delegate the implementation from that element and return to it to inspect the evidence.

| Step | What happens in Studio |
| --- | --- |
| **1 · Model** | Open the `.qea` working model. Select **Order Service** and record the idempotency rule as an acceptance test. |
| **2 · Delegate** | Right-click the service and choose **Dispatch development task**. Ask Codex or OpenCode to implement the rule and its executable test. Studio creates a Git worktree from `HEAD` and keeps the architecture connection bound to the original project. |
| **3 · Verify** | Choose **Independent verification** to start a fresh review session. Have the reviewer reproduce the timeout and check the stored order count. Inspect the diff and evidence before choosing **Confirm acceptance**. |
| **4 · Trace** | Open **Agent history** on the service to see linked tasks, agents and verification history. Record the delivery commit on the architecture element. |

> **GIVEN** the service saved order `O-42` for key `K-17` but the client received no response<br>
> **WHEN** the client retries the same order with `K-17`<br>
> **THEN** return `O-42` and leave exactly one order in storage.

After `argo-init`, ask your coding agent to locate the element, load its Skills and Rules, and run the test before and after changing the code. The intent graph is the single source of truth for the agreed design. Accepting the task records your decision. Integrate the worktree changes through your normal Git workflow.

### Ask about earlier work

Try asking *“Who verified order retries, and which failure did they reproduce?”* With your approval for each read, a Studio agent can list linked sessions (`studio_get_element_history`), search by text, agent or date (`studio_search_history`), then read selected user and assistant messages (`studio_get_session`). These tools cover the current project's Studio history. Links come from selected or recorded changed objects. A mention in chat alone does not create a link.

## Quick start

[Build your own graph](#build-your-own-graph) with the default ontology or your own vocabulary. Semantic retrieval requires Neo4j and an embedding endpoint. Direct context reads, graph edits and local Enterprise Architect modeling work without them. Structural queries in **Cypher** (Neo4j's graph query language) require Neo4j.

## What is this?

ArchGraph is a **knowledge-graph framework** with an **ontology you define**. People and agents use **one MCP interface** to read and update one architecture graph, the single source of truth for design intent. This versioned **intent graph** connects decisions, responsibilities, tests and commits. Writes reuse existing objects and flag near-duplicates for review.

**ArchGraph Studio** is the local modeling and task interface. Its Enterprise Architect (EA) compatible `.qea` file holds the working model. Review semantic changes before promoting them to the canonical graph. **ARGO** is the toolchain that initializes the workspace, connects agents and validates the graph.

![ArchGraph core model showing agent memory and product design](docs/diagrams/core-model.svg)

## Why ArchGraph

A new agent can start with the Order Service, discover its contract and inspect the decisions that shaped it. Teams can change the vocabulary while keeping one MCP interface. ArchGraph treats the ontology as a **first-class, validated, runtime-resolved schema bundle**. [Compare approaches and operating costs](https://archgraph.org/docs/capabilities.html?lang=en#compare).

## Build your own graph

Choose one route after [installation](#install). Both establish an intent graph as the single source of truth.

### Route A · Default ontology

1. Ask your coding agent to run `argo-init` in the project root. It creates and validates `design/KG/SystemArchitecture.json` with a root view named `SystemArchitecture`.
2. Resolve that existing view's real `view_id` using `getArchitectureViewContext` or `queryNeo4jGraph`. Reuse it when adding the Order Service. Creating a second root with the same name causes an ID conflict.
3. Ask your coding agent to call `previewSystemArchitectureMutation` and inspect the result before `applySystemArchitectureMutation`. Attach elements and relationships to the existing view.
4. Call `validateSystemArchitecture` and check the active types with `queryNeo4jGraph` and `{"schema":true}`.

### Route B · Your own ontology

1. Approve this Tier 3 schema change first. Ask the agent to consult the `ontologyAuthoring` contract from `queryNeo4jGraph` with `{"schema":true}` and the `ontology-authoring` skill. Edit only the workspace's `.argo/schema/`. Leave `~/.argo/schema/` unchanged.
2. A bundle extending the default needs only `schema-bundle.config.json`. A **standalone** bundle needs a full `SystemArchitecture.schema.json` with `$defs` enums `archimateElementType` and `archimateRelationshipType`. Its **required** `schema-bundle.config.json` must declare `actorElementType` as an element type or `null` if the language has no actors. Missing this declaration fails closed and blocks validation and writes. Optional `schema-bundle.rules.json` adds endpoint constraints.
3. Supply your own initial `design/KG/SystemArchitecture.json` with a root view and valid types. With a custom schema and no initial graph, `argo-init` stops with `NO_DEFAULT_GRAPH`. Run `argo-init` to validate the supplied graph.
4. Preview, apply and validate as in Route A using **your** root view. [Follow the illustrated Team Graph walkthrough](https://archgraph.org/docs/case-team-graph.html?lang=en).

![Team Graph example showing an agent, a team and service dependencies](docs/diagrams/team-graph-elements-relations.svg)

## Bring your own ontology

An ontology defines the kinds of elements and relationships your team can model. A schema bundle in `.argo/schema/` drives validation, agent guidance and EA projection. Use `extends: "default"` to inherit **ArchiMate 3.2 + ARGO extensions**. ArchiMate is an enterprise-architecture modeling language. This repository adds a UML 2 state-machine profile through its own bundle.

[Team Graph example](https://archgraph.org/docs/case-team-graph.html?lang=en) · [Prebuilt bundles](custom-schema/README.md) · [Ontology authoring](docs/ontology-authoring.md)

## Ontology validation (optional)

<details>
<summary>Configure OWL and SHACL validation</summary>


The optional validator checks the changed subgraph on write and the whole graph at initialization. It detects

- **logical contradictions** (OWL inconsistency — e.g. an element that is two disjoint types, or a single-valued slot with two values), and
- **constraint violations** (SHACL, compiled from your endpoint matrix).

Validation is off by default. Enabling it makes an unavailable engine a blocking error. Advisory validators may set `onError: "warn"` per entry.

**Enable it.**

```bash
argo-deploy -EnableOntologyValidation
```

That writes two keys into `~/.argo/.env` (the same file the deployer configures) — you don't hand-edit them:

```
ARGO_ONTOLOGY_PYTHON=python
ARGO_VALIDATION_EXTENSIONS=[{"name":"ontology","timings":["write","init"],"command":["node","<argo>/scripts/ontology-projection/cli.js","--workspace","{workspaceRoot}","--graph","{graphPath}","--mode","{mode}"]}]
```

Then **restart your editor / host** so the MCP server reloads `~/.argo/.env`. Turn it off by clearing the `ARGO_VALIDATION_EXTENSIONS` line (or deploying without the flag) and restarting.

**Dependencies.** The engine is **pySHACL** + **owlready2/HermiT**. The deployer installs the Python packages (`pyshacl`, `owlready2`) for you; **Python 3 and a JRE** are prerequisites — if either is missing the deploy **stops with an alert** (it never installs a system runtime), so install them and re-run `argo-deploy`. Pass `-SkipOntologyEngine` to skip the engine step entirely.

**Verify.**

```bash
Get-Content "$env:USERPROFILE\.argo\.env" | Select-String ARGO_VALIDATION_EXTENSIONS   # ~/.argo/.env on macOS/Linux
python -c "import pyshacl, owlready2; print('ok')"
```

The extension point is **open-closed**: any external validator that speaks the small contract (argv tokens `{workspaceRoot}` / `{graphPath}` / `{mode}`; reads the post-mutation document and touched ids from the environment; prints `{errors, warnings}`) is added as **one entry** in `ARGO_VALIDATION_EXTENSIONS` — no framework change. Spec: [`argo/scripts/ontology-projection/EXTENSION_PROTOCOL.md`](argo/scripts/ontology-projection/EXTENSION_PROTOCOL.md).

</details>

## Capabilities

- [Tiered memory](https://archgraph.org/docs/capabilities.html?lang=en#memory) and [retrieval](https://archgraph.org/docs/capabilities.html?lang=en#retrieval) combine startup context, on-demand recall, an archive, semantic search and exact structural queries.
- [Ontology](https://archgraph.org/docs/ontology.html?lang=en) and [quality checks](https://archgraph.org/docs/capabilities.html?lang=en#quality) support typed writes, deduplication, acceptance tests and commit traceability.
- [EA interoperability](https://archgraph.org/docs/capabilities.html?lang=en#interop) and [host integration](https://archgraph.org/docs/capabilities.html?lang=en#harness) connect modeling tools and coding agents.

## Supported Harnesses

| Harness | MCP | Skills | Rules | Agents |
|---------|:---:|:------:|:-----:|:------:|
| GitHub Copilot    | ✓ | ✓ | ✓ | ✓ |
| Cursor            | ✓ | ✓ | ✓ | ✓ |
| OpenCode          | ✓ | ✓ | ✓ | ✓ |
| DeepSeek Harness  | ✓ | ✓ | ✓ | ✓ |
| OpenClaw          | ✓ | ✓ | ✓ | — |
| Codex             | ✓ | ✓ | ✓ | — |

The Agents column covers host-specific agent definitions. Studio can still run Codex tasks.

## Cross-project read/write

Studio history reads stay within the active project. The table below applies to the ARGO tools in each host.

Passing `workspaceRoot` lets a supported host read a peer project's graph on the same machine. This channel is **read-only**. A foreign write returns `WORKSPACE_WRITE_DENIED`.

Some hosts pin the workspace for each call.

| Harness | Local read (`workspaceRoot`) | Local write |
|---------|:----------------------------:|:-----------:|
| OpenCode         | ✓ | blocked (`WORKSPACE_WRITE_DENIED`) |
| Codex            | ✓ | blocked (`WORKSPACE_WRITE_DENIED`) |
| DeepSeek Harness | ✗ | ✗ |
| GitHub Copilot   | ✓ | blocked (`WORKSPACE_WRITE_DENIED`) |
| Cursor           | ✓ | blocked (`WORKSPACE_WRITE_DENIED`) |
| OpenClaw         | not applicable | not applicable |

DeepSeek Harness **cannot** do local cross-project reads because its bridge pins the session workspace.

## Docs

- [Start](https://archgraph.org/docs/getting-started.html?lang=en) · [Studio](https://archgraph.org/docs/studio.html?lang=en) · [Ontology](https://archgraph.org/docs/ontology.html?lang=en) · [Framework](https://archgraph.org/docs/capabilities.html?lang=en)
- [Schema bundles / ontology decoupling](docs/schema-bundle-decoupling.md) · [Self-hosted embeddings](docs/self-hosted-embedding-deployment.md) · [MCP acceptance](docs/mcp-acceptance.md)
- [Source code](https://github.com/derekhu0002/archgraph)

## Contact

- X · [@DereckHu86738](https://x.com/DereckHu86738)
- Gmail · [dereck.hu@gmail.com](mailto:dereck.hu@gmail.com)

## License

[Apache License 2.0](LICENSE)

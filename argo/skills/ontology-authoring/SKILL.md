---
name: ontology-authoring
description: "在消费项目里发现并正确修改本体（schema bundle）：把自定义元素/关系类型、端点规则、actor 契约、可选属性契约与 OWL/RDFS 公理放到 <workspace>/.argo/schema/。路线A 用 extends:'default' + addElementTypes/addRelationships/overrideMatrix 做增量（config-only，不 fork 默认包）；路线B 是 standalone 整包替换（必须声明 actorElementType，且必须自建 design/KG/SystemArchitecture.json）。修改本体是 Tier 3 结构性变更：先经人类伙伴确认，只改仓内 bundle、绝不改 ~/.argo/schema，改后用 validateSystemArchitecture + argo-init 验收。Use when the user wants to define or customize an ontology/modeling schema, add element or relationship types, change endpoint rules, or asks how to customize the architecture schema. Keywords: 自定义本体, 定义本体, 修改本体, schema bundle, 自定义 schema, 新增元素类型, 新增关系类型, 端点规则, custom ontology, define schema, modeling language, extends default, actorElementType."
argument-hint: "modeling language / new element or relationship types"
---

# ONTOLOGY AUTHORING（本体 / schema bundle 的发现与修改）

一个仓库的建模语言由 `<workspace>/.argo/schema/` 下的 **schema bundle** 定义。框架不硬编码任何语言，所以**改本体 = 改这份 bundle**，不需要改框架代码。

## 0. 先发现，再动手（MUST）

运行 `queryNeo4jGraph` 且 `{schema:true}`，读取并逐项确认：

- `schemaKind`：`default`（内置默认包）/ `workspace`（仓内 bundle）/ `override`（`ARGO_SCHEMA_DIR`）。
- `schemaLanguage`、`archimateElementTypes` / `archimateRelationshipTypes`、`actorElementType`、`guidePath`。
- `bundleValidation.status`：**`failed` 时立即停止，不得写入**，按 `errors` 修。
- `ontologyAuthoring`：框架给出的自描述契约（`workspaceBundleDir`、`extendsDefault`、`files`、`standaloneRequires`、`requiresOwnGraph`、`changeTier`、`requiresHumanApproval`、`neverEdit`、`validateWith`）。

**MUST NOT** 在没读 `schema:true` 之前假设当前类型名或直接新建元素。

## 1. 选路线（决策表）

| 需求 | 路线 |
|---|---|
| 只**新增**元素/关系类型、给端点加规则、加属性契约 | **A：`extends:"default"` 增量**（推荐） |
| **替换整套**词汇（与默认类型不兼容、或要独立语言） | **B：standalone 整包** |
| 只是加逻辑约束（互斥/函数性/传递/domain-range） | B 之上再加 `ontology-axioms.json`（可选） |

## 2. bundle 的分层文件

| 层 | 文件 | 作用 |
|---|---|---|
| 类型 | `SystemArchitecture.schema.json` | 图的 JSON Schema；词汇就是 `$defs` 里两个枚举 |
| 关系结构 | `schema-bundle.rules.json` | `elementTypeMetadata`、`relationshipCategoryByType`、`relationshipTargetMatrix` |
| 公理（可选） | `ontology-axioms.json` | `disjointClasses` / `functionalProperties` / `transitiveProperties` / `objectPropertyDomain` / `objectPropertyRange` … |
| 描述符 | `schema-bundle.config.json` | `language`、`extends`、`actorElementType`、`invariants`、`deliveryDependencies`、`attributesByElementType` |
| 人类指南（可选） | `GUIDE.md` | 给人读的说明 |

端点矩阵形状：`{ "<RelType>": { "<SourceType>": ["<AllowedTargetType>", ...] } }`；未声明的 source 类型不受约束。

## 3. 路线 A：`extends:"default"` 增量（首选）

在 `.argo/schema/schema-bundle.config.json` 里声明增量即可，**config-only（只需 schema-bundle.config.json）**，不要复制默认 schema 文件：

```json
{
  "extends": "default",
  "id": "team-a-profile",
  "language": "TeamA Ontology",
  "addElementTypes": {
    "Team Node": { "layer": "Org", "aspect": "Active" },
    "Service Node": { "layer": "App", "aspect": "Active" }
  },
  "addRelationships": { "Depends On": "Dependency" },
  "overrideMatrix": { "Depends On": { "Team Node": ["Service Node"] } }
}
```

- 生效后的类型宇宙 = 默认 ∪ add；`default` 是保留中性名，也可用相对路径指向另一个 bundle 目录。
- 只需要改元数据/端点时，`schema-bundle.rules.json` 或 `overrideMatrix` 就够了。
- `actorElementType` 可继承（不写即沿用 base）；想换就显式声明。
- **增量是安全方向**：既有图里的 base 类型仍然有效。

## 4. 路线 B：standalone 整包替换

1. 以 `~/.argo/schema/SystemArchitecture.schema.json` 为模板，改两个枚举：`$defs.archimateElementType`（元素类型）与 `$defs.archimateRelationshipType`（关系类型）；或用自己的键并在 config 里用 `elementTypeEnumPath` / `relationshipTypeEnumPath` 指向。
2. `schema-bundle.config.json` 里 **MUST** 声明 `actorElementType`：取你的某个元素类型；确实没有 actor 概念就写 `null`。缺了或写错会 `bundleValidation.status=failed`，所有写入被阻断。
3. `schema-bundle.rules.json` 可选；不给则端点检查较宽松。给了就按矩阵拒绝非法端点。
4. **必须自建图**：任何仓内 bundle（包括只是 `extends:"default"` 的 Profile）都不会自动获得打包图——`argo-init` 只在纯 `default` 模式拷贝模板图，否则以 `NO_DEFAULT_GRAPH` 失败即阻断。起步可以手工把 `~/.argo/defaults/design/KG/SystemArchitecture.json` 复制到 `<workspace>/design/KG/`（仅在类型与 base 兼容时成立），再改；不兼容就手写自己的元素、关系与根视图。
5. **替换/删除类型会让既有元素立即校验失败**：先列出用到的旧类型，向人类伙伴说明迁移方案，再改。

## 5. 可选层

- **属性契约**（`schema-bundle.config.json` 的 `attributesByElementType`）：某类型 `required` / `unique` 属性，以及 `enumByAttr` 受控词汇。写入与校验都会执行。
- **公理**（`ontology-axioms.json`）：需要本体引擎（`argo-deploy -EnableOntologyValidation`）才检查，默认关闭；配置了引擎但引擎不可用会 fail-close。

## 6. 护栏（MUST / MUST NOT）

- **Tier 3 结构性变更**：改本体前 **MUST** 先向人类伙伴说明「影响哪些既有元素/视图、为什么必须改、能否用增量」，取得确认后再动手。
- **MUST NOT** 修改 `~/.argo/schema`：那是全机所有项目共享的部署产物，改它会污染别的仓库。只改 `<workspace>/.argo/schema`。
- **MUST NOT** 依赖 `ARGO_SCHEMA_DIR` 做事（host-only 覆盖，会盖掉所有工作区）。
- **MUST NOT** 为了加两个类型就 fork 整个默认包；优先 `extends` 增量（可维护、升级不丢）。
- **MUST NOT** 用「删掉旧类型」来绕过校验失败；要么保留，要么先迁移图元素。
- **MUST NOT** 静默重写用户已有内容；bundle 改动用最小 diff。

## 7. 改完的验收流程（MUST 全部执行）

1. `queryNeo4jGraph {schema:true}`：确认 `schemaKind=workspace`、`bundleValidation.status=passed`、新类型出现在枚举、`actorElementType` 正确。
2. `validateSystemArchitecture`：必须 `passed`；失败按错误逐条修（不要跳过）。
3. `argo-init`（CLI）：核验报告里的 schema kind/language、`ontology`（类型数/端点矩阵/约束/公理）、`ontologyValidation`、Neo4j 投影库名 == 仓库名，以及失败项。
4. 回归：跑该项目的测试；本仓为 `npm test`。
5. `git` 提交 bundle（以及必要的图改动），并在意图图元素上登记 commit 与文件路径（若该仓使用 ARGO 图谱）。

## 8. 常见失败 → 修复

| 现象 | 原因 / 修复 |
|---|---|
| `schema bundle ... defines no element types` | 枚举键不对：改 `$defs` 的键名，或用 `elementTypeEnumPath` 指向你的枚举。 |
| `actorElementType ... is not one of its element types` | 写成自己的某个类型，或 `null`。 |
| `bundleValidation.status: failed` | **停止写入**；按 `errors` 修完再重试。 |
| `NO_DEFAULT_GRAPH` | 你的 bundle 不是纯 default：自己提供 `design/KG/SystemArchitecture.json`。 |
| `unsupported <language> element type` | 图里还有旧类型；保留该类型，或先迁移元素再替换。 |
| `schema bundle extends '...' could not be resolved` | 用保留名 `default`，或相对 bundle 目录的路径。 |

MCP 每次工具调用都会重新解析 bundle，改完下一次调用即生效；只有客户端缓存了工具列表时才需要重启客户端。

## 9. 建模语言解析契约（原名：常驻规则 `<Ontology>` 的细节）

> 以下是原常驻规则 `<Ontology>` 的完整解析契约，已下沉到本 skill 按需加载；常驻规则只保留成立红线与触发路由。

Resolve the workspace modeling language before acting; do not assume ArchiMate. `queryNeo4jGraph` with `{schema:true}` returns `schemaKind`, `schemaLanguage`, the element/relationship type enums, `actorElementType`, `bundleValidation` and `guidePath`.
1. `schemaKind` `default`: the built-in ArchiMate 3.2 modeling language (with ARGO extensions). Reference files under ~/.argo: structure `~/.argo/schema/SystemArchitecture.schema.json`; types `~/.argo/schema/archimate3.2.md`.
2. `schemaKind` `workspace`/`override`: the repository's own schema bundle. Its element/relationship types, endpoint rules, root-view name, per-view element limit and guide govern every read and write — never assume ArchiMate types here.
3. `actorElementType` is the element type whose members are Actors (default `Business Actor`; `null` = no actor concept → skip Actor identification). Host override: ARGO_ACTOR_ELEMENT_TYPE.
4. If `bundleValidation.status` is `failed`, the workspace schema is misconfigured: report it to the human partner and do not write until it is fixed.
5. The ontology is replaceable, and `queryNeo4jGraph` `{schema:true}` returns an `ontologyAuthoring` contract saying so in every mode. A workspace may ship its own bundle under `<workspace>/.argo/schema/` (`extends:"default"` + `addElementTypes`/`addRelationships`/`overrideMatrix` for an additive profile). Changing the ontology is a Tier 3 structural change: get the human partner's approval first, edit ONLY the workspace bundle (never `~/.argo/schema`, which is shared by every project), then run `validateSystemArchitecture` and `argo-init`. A custom schema must also author its own graph.

# ArchGraph

**架构驱动开发（Architecture Driven Development，ADD）**

[English](README.md) · **简体中文**　|　[官网](https://archgraph.org/?lang=zh-CN) · [安装](#安装) · [Studio 手册](https://archgraph.org/docs/studio.html?lang=zh-CN) · [自定义本体](https://archgraph.org/docs/ontology.html?lang=zh-CN) · [框架原理](https://archgraph.org/docs/capabilities.html?lang=zh-CN)

在 ArchGraph Studio 中，你可以直接从架构图向 Agent 派发任务。选中「订单服务」，写下重试规则，让 Codex 或 OpenCode 实现，再从同一个组件查看测试结果和交付记录。

[![ArchGraph Studio 工作区中的订单服务、依赖关系、特性与注释](docs/studio-images/windows.png)](https://archgraph.org/docs/studio.html?lang=zh-CN#windows)

## 安装

**ArchGraph Studio 0.31.0** · 使用 **Node.js ≥ 24.10** 可获得包括 SQL 搜索在内的完整功能。基础 ARGO 工具链声明的最低版本为 **Node.js ≥ 18**。要使用 AI 助手，请在本机安装并登录 Codex 或 OpenCode。派发开发任务时，工作区必须是已有提交的 Git 仓库根目录。

```bash
npm install -g archgraph-argo
argo-deploy
```

`argo-deploy` 注册 `argo` 模型上下文协议（Model Context Protocol，MCP）服务端，为 GitHub Copilot、Cursor、OpenCode、DeepSeek Harness、OpenClaw 和 Codex 安装技能和规则。按提示配置 `~/.argo/.env` 后重启宿主。语义检索需要 Neo4j 和兼容 OpenAI 接口的 embedding 服务。

### 首次使用新工作区

在项目根目录执行以下命令。初始化时，QEA 投影步骤会根据项目本体生成 MDG 技术文件，供 Studio 加载图类型、工具箱和关系规则。自定义本体需要先准备兼容的初始图谱。

```bash
argo-init
```

也可以在 Studio 中选择新目录并确认初始化，Studio 会代为执行 `argo-init`。两种方式任选一种。

**已有 QEA 文件？** 直接打开不会生成 MDG。请检查 `.argo/ea/` 下的 XML 是否匹配，并在「文件 → MDG 技术管理」中确认已启用。缺失时请先[检查或恢复 MDG](https://archgraph.org/docs/getting-started.html?lang=zh-CN#mdg)。重新运行 `argo-init` 会执行 QEA 全量投影，操作前先备份已有模型。

### 打开 Studio

```bash
archgraph-argo modeler --choose
```

在本机浏览器中选择已有的 `.qea`，也可用默认本体初始化新工作区。在已有项目目录执行 `archgraph-argo modeler` 可打开检测到的模型。要指定文件，请使用 `--qea <file>`。

## 跟着示例学习 Studio

[Studio 图文手册](https://archgraph.org/docs/studio.html?lang=zh-CN)用 16 课、20 张实机截图讲解订单处理模型。可以按顺序练习，也可以直接跳到当前任务。

| 想完成的操作 | 对应教程 |
| --- | --- |
| 准备工作区 | [打开项目](https://archgraph.org/docs/studio.html?lang=zh-CN#open) · [停靠与固定窗口](https://archgraph.org/docs/studio.html?lang=zh-CN#windows) · [创建包和图](https://archgraph.org/docs/studio.html?lang=zh-CN#browser) |
| 绘制架构图 | [使用工具箱](https://archgraph.org/docs/studio.html?lang=zh-CN#toolbox) · [画布操作](https://archgraph.org/docs/studio.html?lang=zh-CN#diagram) · [连接元素](https://archgraph.org/docs/studio.html?lang=zh-CN#connector) · [编辑属性](https://archgraph.org/docs/studio.html?lang=zh-CN#properties) |
| 整理复杂图 | [嵌套布局](https://archgraph.org/docs/studio.html?lang=zh-CN#layout) · [全图自动布线](https://archgraph.org/docs/studio.html?lang=zh-CN#routing) |
| 查询与审计 | [SQL 查询](https://archgraph.org/docs/studio.html?lang=zh-CN#search) · [追溯依赖](https://archgraph.org/docs/studio.html?lang=zh-CN#history) · [基线与审计](https://archgraph.org/docs/studio.html?lang=zh-CN#audit) |
| 交付开发任务 | [编写测试用例](https://archgraph.org/docs/studio.html?lang=zh-CN#model) · [委派开发](https://archgraph.org/docs/studio.html?lang=zh-CN#delegate) · [独立验收](https://archgraph.org/docs/studio.html?lang=zh-CN#verify) · [Agent 履历](https://archgraph.org/docs/studio.html?lang=zh-CN#trace) |

需要自己的建模语言？先看[如何扩展默认本体](https://archgraph.org/docs/ontology.html?lang=zh-CN#extend)，再用 [Team Graph 案例](https://archgraph.org/docs/case-team-graph.html?lang=zh-CN)练习定义类型和验证关系方向。

## 如何使用

用户下单，服务端已保存订单，客户端却超时了。**重试会不会生成第二笔订单？** 在 ArchGraph Studio 里，你可以把这条约束写在「订单服务」上，从该元素委派开发，再回到同一个元素查看验收证据。

| 步骤 | 在 Studio 中怎么做 |
| --- | --- |
| **1 · 建模** | 打开 `.qea` 工作模型，选中「订单服务」，把幂等要求写成验收用例。 |
| **2 · 委派** | 右键选择 **派发开发任务…**，让 Codex 或 OpenCode 实现幂等逻辑并编写可执行测试。Studio 从 `HEAD` 创建独立的 Git worktree，架构数据仍取自主项目。 |
| **3 · 独立验收** | 点击 **独立验收**，让新会话复现超时，检查数据库中的订单数量。你审阅代码差异和验收证据后，再点 **确认验收**。 |
| **4 · 追溯** | 右键打开 **Agent 履历**，查看这项任务由谁实现、谁验收。把交付的提交号登记到架构元素上。 |

> **GIVEN** 订单服务已为幂等键 `K-17` 保存订单 `O-42`，但客户端没有收到响应。<br>
> **WHEN** 客户端用同一个 `K-17` 重试相同的下单请求。<br>
> **THEN** 返回原订单 `O-42`，数据库中只有一笔订单。

用 `argo-init` 初始化后，让编码 Agent 先定位元素、加载相应的 Skills 与 Rules，再在修改前后分别运行测试。意图图谱是已确认设计的唯一事实来源。确认验收会记录你的决定，代码仍按团队的 Git 流程合入。

### 向 Agent 询问过去的工作

试着问：“之前是谁验收了订单重试？当时复现了哪种故障？” 每次读取都需你确认。Studio 中的 Agent 可以按元素查履历摘要（`studio_get_element_history`），按关键词、Agent 或日期搜索（`studio_search_history`），再按需查看指定会话中的用户与助手消息（`studio_get_session`）。

这些工具只查当前项目的 Studio 历史。关联依据是选中的模型对象和工具记录的变更对象。仅在聊天中提到某个元素，不会自动建立关联。

## 快速开始

在[构建你自己的图谱](#构建你自己的图谱)中选择默认本体或自定义本体。无需 Neo4j 和 embedding 服务即可直接读取上下文、编辑图谱和使用 Enterprise Architect 本地建模。Cypher 是 Neo4j 的图查询语言，使用它查询图结构需要 Neo4j。

## 这是什么？

ArchGraph 是一个支持自定义本体的知识图谱框架。人和 Agent 通过统一的 MCP 接口读写同一张**意图图谱**。这张有版本记录的图谱将设计决策、职责、测试和提交关联起来。写入时优先复用已有对象，发现近似重复项则提示核对。

**ArchGraph Studio** 是本地建模与任务管理界面。它直接使用兼容 Enterprise Architect（EA）的 `.qea` 工作模型。先审阅语义变更，再将确认的内容纳入正式图谱。**ARGO** 是初始化工作区、连接 Agent 和校验图谱的工具链。

![ArchGraph 核心模型，包含 Agent 记忆与产品设计](docs/diagrams/zh/core-model.svg)

## 为什么选择 ArchGraph

新接手的 Agent 可以从订单服务查到接口约束，了解约束背后的决策。团队可以替换建模语言，继续使用同一套 MCP 接口。框架在运行时解析和校验每个项目的本体配置包。[查看方案对比与使用成本](https://archgraph.org/docs/capabilities.html?lang=zh-CN#compare)。

## 构建你自己的图谱

[安装](#安装)后选择一条路线，建立作为设计依据的意图图谱。

### 路线 A · 默认本体

1. 让编码 Agent 在项目根目录运行 `argo-init`。它会创建并校验 `design/KG/SystemArchitecture.json`，其中已有名为 `SystemArchitecture` 的根视图。
2. 用 `getArchitectureViewContext` 或 `queryNeo4jGraph` 查出根视图实际的 `view_id`。添加订单服务时复用该视图，避免新建同名视图导致 ID 冲突。
3. 让 Agent 调用 `previewSystemArchitectureMutation` 预览变更，核对后用 `applySystemArchitectureMutation` 将元素和关系挂到已有根视图。
4. 调用 `validateSystemArchitecture`，再用 `queryNeo4jGraph` 和 `{"schema":true}` 核对生效的类型。

### 路线 B · 自定义本体

1. 先确认这项 Tier 3 结构性变更。让 Agent 查看 `queryNeo4jGraph` 在 `{"schema":true}` 下返回的 `ontologyAuthoring` 契约，并使用 `ontology-authoring` 技能。只编辑工作区的 `.argo/schema/`，保留共享的 `~/.argo/schema/`。
2. 继承默认本体时，只需 `schema-bundle.config.json`。独立本体需要完整的 `SystemArchitecture.schema.json`，在 `$defs` 中定义 `archimateElementType` 和 `archimateRelationshipType` 两个枚举。**必须**在 `schema-bundle.config.json` 中声明 `actorElementType`，值取某个元素类型，没有 Actor 概念时填 `null`。缺少声明会阻断校验和写入。可选的 `schema-bundle.rules.json` 用于补充端点约束。
3. 按自定义类型准备初始的 `design/KG/SystemArchitecture.json` 及根视图。缺少起始图时，`argo-init` 会返回 `NO_DEFAULT_GRAPH`。备好图后运行 `argo-init` 校验。
4. 参照路线 A 的预览、写入和验证步骤，使用**你定义的根视图**。[阅读 Team Graph 图文案例](https://archgraph.org/docs/case-team-graph.html?lang=zh-CN)。

![Team Graph 示例，展示 Agent、团队与服务依赖](docs/diagrams/zh/team-graph-elements-relations.svg)

## 自带本体

本体规定团队可建模的元素类型和关系类型。`.argo/schema/` 中的配置包决定校验规则、Agent 指引和 EA 投影。使用 `extends: "default"` 可继承 **ArchiMate 3.2 + ARGO 扩展**。ArchiMate 是一种企业架构建模语言。本仓库通过配置包扩展了 UML 2 状态机。

[Team Graph 示例](https://archgraph.org/docs/case-team-graph.html?lang=zh-CN) · [预置本体目录](custom-schema/README.md) · [本体编写参考](docs/ontology-authoring.md)

## 本体校验（可选）

<details>
<summary>配置 OWL 和 SHACL 校验</summary>

启用校验后，写入时检查本次变更的子图，初始化时检查整张图。它可以发现 OWL 逻辑矛盾，例如同一元素同时属于两个互斥类型，也可以检查由端点矩阵编译出的 SHACL 约束。

默认关闭。启用后，引擎不可用时会阻断操作。咨询类校验器可单独设置 `onError: "warn"`。

**启用它。**

```bash
argo-deploy -EnableOntologyValidation
```

这会把两个键写进 `~/.argo/.env`（也就是部署器配置的同一个文件）—— 你不用手动编辑：

```
ARGO_ONTOLOGY_PYTHON=python
ARGO_VALIDATION_EXTENSIONS=[{"name":"ontology","timings":["write","init"],"command":["node","<argo>/scripts/ontology-projection/cli.js","--workspace","{workspaceRoot}","--graph","{graphPath}","--mode","{mode}"]}]
```

然后**重启你的编辑器 / 宿主**，让 MCP 服务端重新加载 `~/.argo/.env`。要关闭它，清空 `ARGO_VALIDATION_EXTENSIONS` 这一行（或部署时不带该标志）并重启即可。

**依赖。** 引擎是 **pySHACL** + **owlready2/HermiT**。部署器会替你安装这些 Python 包（`pyshacl`、`owlready2`）；**Python 3 与一个 JRE** 是前置条件 —— 若缺任一，部署会**带告警停止**（它绝不会擅自安装系统运行时），请先装上再重跑 `argo-deploy`。传 `-SkipOntologyEngine` 可完全跳过引擎步骤。

**验证。**

```bash
Get-Content "$env:USERPROFILE\.argo\.env" | Select-String ARGO_VALIDATION_EXTENSIONS   # macOS/Linux 上是 ~/.argo/.env
python -c "import pyshacl, owlready2; print('ok')"
```

外部校验器只需遵守接口约定（argv 令牌 `{workspaceRoot}` / `{graphPath}` / `{mode}`；从环境读取变更后的文档与被触碰的 id；打印 `{errors, warnings}`），即可加入 `ARGO_VALIDATION_EXTENSIONS` —— 无需改动框架。规范：[`argo/scripts/ontology-projection/EXTENSION_PROTOCOL.md`](argo/scripts/ontology-projection/EXTENSION_PROTOCOL.md)。

</details>

## 能力总览

- [分层记忆](https://archgraph.org/docs/capabilities.html?lang=zh-CN#memory)与[检索](https://archgraph.org/docs/capabilities.html?lang=zh-CN#retrieval)支持启动时加载工作记忆、按需召回、归档、语义搜索和精确结构查询。
- [本体](https://archgraph.org/docs/ontology.html?lang=zh-CN)与[质量检查](https://archgraph.org/docs/capabilities.html?lang=zh-CN#quality)支持按类型写入、去重、验收测试和提交追溯。
- [EA 互操作](https://archgraph.org/docs/capabilities.html?lang=zh-CN#interop)与[宿主集成](https://archgraph.org/docs/capabilities.html?lang=zh-CN#harness)连接建模工具和编码 Agent。

## 支持的宿主

| 宿主 | MCP | Skills | Rules | Agents |
|---------|:---:|:------:|:-----:|:------:|
| GitHub Copilot    | ✓ | ✓ | ✓ | ✓ |
| Cursor            | ✓ | ✓ | ✓ | ✓ |
| OpenCode          | ✓ | ✓ | ✓ | ✓ |
| DeepSeek Harness  | ✓ | ✓ | ✓ | ✓ |
| OpenClaw          | ✓ | ✓ | ✓ | — |
| Codex             | ✓ | ✓ | ✓ | — |

Agents 列表示宿主专用的 Agent 定义。Studio 仍可使用 Codex 执行任务。

## 跨项目读写

Studio 会话查询始终限于当前项目。下表说明各宿主中 ARGO 工具的本地项目访问边界。

调用时传入 `workspaceRoot`，读取同机上一个对等项目的图谱。本地通道只读。跨项目写入会返回 `WORKSPACE_WRITE_DENIED`。

本地通道是否可用取决于宿主，因为宿主可能桥接 MCP 服务端并按调用固定工作区：

| 宿主 | 本地读（`workspaceRoot`） | 本地写 |
|---------|:----------------------------:|:-----------:|
| OpenCode         | ✓ | blocked（`WORKSPACE_WRITE_DENIED`） |
| Codex            | ✓ | blocked（`WORKSPACE_WRITE_DENIED`） |
| DeepSeek Harness | ✗ | ✗ |
| GitHub Copilot   | ✓ | blocked（`WORKSPACE_WRITE_DENIED`） |
| Cursor           | ✓ | blocked（`WORKSPACE_WRITE_DENIED`） |
| OpenClaw         | 不涉及 | 不涉及 |

DeepSeek Harness 的桥接固定了会话工作区，无法在本机跨项目读取。

## 文档

- [入门](https://archgraph.org/docs/getting-started.html?lang=zh-CN) · [Studio](https://archgraph.org/docs/studio.html?lang=zh-CN) · [本体](https://archgraph.org/docs/ontology.html?lang=zh-CN) · [框架](https://archgraph.org/docs/capabilities.html?lang=zh-CN)
- [Schema bundles / 本体解耦](docs/schema-bundle-decoupling.md) · [自建 embedding 部署](docs/self-hosted-embedding-deployment.md) · [MCP 验收](docs/mcp-acceptance.md)
- [源代码](https://github.com/derekhu0002/archgraph)

## 联系方式

- X · [@DereckHu86738](https://x.com/DereckHu86738)
- Gmail · [dereck.hu@gmail.com](mailto:dereck.hu@gmail.com)

## 许可证

[Apache License 2.0](LICENSE)

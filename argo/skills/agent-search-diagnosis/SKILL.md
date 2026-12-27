---
name: agent-search-diagnosis
description: "诊断一次 Agent 会话的检索/搜索行为（是否过度搜索、轮次/token/耗时花在哪、是否重复或空手、图↔仓往返），产出一份自包含的『诊断包』（diagnosis.md 总结 + metrics.json + 会话 NDJSON + 插件日志切片 + manifest.json）；如确认是性能/效率问题，还可把聚合指标 + 复核解读提交成 Paperclip 反馈 issue 给框架维护者（tag [argo-feedback]）。Use when the user says an agent session searched too many rounds / wants to diagnose retrieval cost or over-search, or asks to produce a diagnostic bundle to send back, or wants to report a performance/efficiency problem to the framework maintainer. Keywords: 过度搜索, 诊断, over-search, search diagnosis, retrieval cost, diagnostic bundle, agent-search-diagnosis, 反馈, feedback, issue."
---

# Agent Search Diagnosis

把**一次 Agent 会话**变成一份自包含的**诊断包**：现场出诊断总结 + 聚合关键数据到一个目录；若确认是检索性能/效率问题，还可把反馈打包或提 issue 给框架维护者。

## 数据来源

- **主**：宿主会话 NDJSON（含每个工具的**完整入参/输出**、时间戳、tokens）。
- **辅**：框架后台日志 `<workspace>/.argo/temp/agent-cost-log.ndjson`（跨会话成本形态）。

## 输出（固定目录）

```
<workspace>/.argo/temp/diagnosis/<session-id>/
  ├─ diagnosis.md            # 人读诊断总结（含启发式建议，供 Agent 复核）
  ├─ metrics.json            # 总结背后的数字
  ├─ session.ndjson          # 原始会话（全保真）
  ├─ cost-log.slice.ndjson   # 匹配该会话的后台日志切片
  └─ manifest.json           # 文件清单 + 大小 + 版本
```

本 skill 的脚本随 skill 目录打包，位于 `<skill-dir>/scripts/`（OpenCode 用户级通常是 `~/.config/opencode/skills/agent-search-diagnosis/scripts/`，系统级 managed 层在 `/etc/opencode/skills/agent-search-diagnosis/scripts/`）：
- `scripts/agentSearchDiagnose.js` — 诊断脚本（见第 2 步）。
- `scripts/agentFeedbackSubmit.js` — 反馈 issue 正文构建/提交脚本（见第 5 步）。

反馈 issue 的正文（Markdown）由 `agentFeedbackSubmit.js` 生成，默认打印到 stdout 或用 `--out <file>` 另存。

## Workflow

### 1. 定位并导出会话

- 若用户给出了 sessionID：`opencode export <sessionID> > <tmp>.ndjson`。
- 若未给出：`opencode session list` 取最近会话，或请用户指定。
- 宿主不支持导出时：退化为**仅用后台日志**（`agent-cost-log.ndjson`，诊断能力受限，须在报告中注明）。

### 2. 运行诊断脚本（确定性）

```
node ~/.config/opencode/skills/agent-search-diagnosis/scripts/agentSearchDiagnose.js \
  --session <session.ndjson> [--session-id <id>] [--workspace .] [--cost-log <path>] [--json]
```

脚本**只读**会话与日志，写出上面的 bundle 目录，输出概览与启发式 hints。
支持两种输入：`opencode export` 的会话 JSON（`{info, messages}`）与 `opencode run --format json` 的事件流 NDJSON。

### 3. 复核并补充诊断总结（Agent）

- 读 `diagnosis.md` 与 `metrics.json`。
- 在报告末尾追加一节 `## Agent 复核解读`：结合会话片段指出**最可能的过度搜索根因**与**建议的优化方向**（去重/缓存、查询构造、停止判据、上下文压缩、图↔仓往返合并等）。
- 不臆造：结论必须能从 metrics/会话片段找到依据。

### 4. 交付给用户

- 报告 bundle 目录路径，请用户**打包该目录**回传。
- 给一段简短结论（轮次/token/耗时拆分 + 主要信号）。

### 5. 反馈给框架维护者（当确认是性能/效率问题时）

触发：在对话中发现检索性能或效率偏低（轮次过多、图↔仓往返、token 膨胀、重复/空手调用等），且已生成诊断包并补完 `## Agent 复核解读`。

1. **构造反馈正文**（只含聚合指标 + 复核解读，**不内联原始会话**）：

   ```
   node ~/.config/opencode/skills/agent-search-diagnosis/scripts/agentFeedbackSubmit.js \
     --bundle <diagnosis-dir> --symptom "<一句话症状>" [--out <file>]
   ```

2. **直接提 issue（在 Paperclip 环境中）**：
   - 目标维护者：`--assignee <agentId>` 或 `--maintainer "<Agent 名称>"`（也可用环境变量 `ARGO_FEEDBACK_AGENT_ID` / `ARGO_FEEDBACK_AGENT_NAME`；名称会在本公司 agents 里精确/包含匹配解析）。
   - 目标项目（可选）：`--project <projectId>` 或 `--project-name "<项目名>"`（或 `ARGO_FEEDBACK_PROJECT_ID` / `ARGO_FEEDBACK_PROJECT_NAME`）。
   - 公司/地址/凭据默认取 `PAPERCLIP_API_URL`、`PAPERCLIP_API_KEY`、`PAPERCLIP_COMPANY_ID`（也可用 `ARGO_FEEDBACK_*` 覆盖）。

   ```
   node ~/.config/opencode/skills/agent-search-diagnosis/scripts/agentFeedbackSubmit.js \
     --bundle <diagnosis-dir> --symptom "<一句话症状>" \
     --maintainer "<维护者 Agent 名称>" --project-name "<项目名>" --submit
   ```

   脚本会创建一条标题以 `[argo-feedback]` 开头、正文含 `<!-- argo-feedback:v1 -->` 标记的 issue，指派给维护者，并打印 issue 标识/链接。

3. **没有 Paperclip 环境或解析不到维护者**：**不要猜收件人、不要硬发**。脚本会把 Markdown 反馈模板（标题 + 正文）打印出来（或 `--out` 存文件）；把它与诊断包目录路径交给人类伙伴，请其转交/提交。

## Rules（MUST / MUST NOT）

- **MUST** 只用确定性脚本 + 会话/日志读取；诊断阶段 **MUST NOT** 修改图谱、仓库或任何框架内容（提反馈 issue 本身除外）。
- **MUST NOT** 读取或打印 `.env`/凭据；若会话片段疑似含密钥，**MUST** 提醒用户回传前先审查 `session.ndjson`（其中是原始工具 I/O）。
- **MUST NOT** 把 `session.ndjson` 原始会话内容内联进反馈 issue 或自动上传；反馈只发聚合 `metrics.json` + Agent 复核解读，原始会话由用户审查后自行决定是否附上。
- **MUST** 只把真实的性能/效率问题作为反馈提交；功能请求、普通问答或无法从 metrics/会话佐证的猜测不要提反馈 issue。
- **MUST** 在结论中区分「事实（metrics）」与「推断（根因假设）」，推断须标注依据。
- 若无法导出会话或脚本不可用，**MUST** 如实说明并给出退化方案，不得臆测诊断结果。

---
name: unattended
description: "Drive a ticket set to completion unattended (observer/driver mode). Spawn one fresh background agent per ticket, verify each landing, and never write code in the main session — so a whole effort finishes without occupying your context. Use whenever the user asks to 无人值守/观察者模式/后台跑完/overnight-run/并行跑工单 a ticket set, to 'run all tickets', to keep implementing tickets without occupying the main session, or to resume a stalled unattended run — typically after tickets were broken down via /to-tickets. Not for interactive single-ticket work."
disable-model-invocation: true
---

# Unattended Driver（无人值守驱动者模式）

Turn this session into a **driver**: orchestrate a ticket set to completion by spawning one fresh background agent per ticket, verifying each landing, and spawning the next. The driver is an **observer** — it never implements.

## Why this shape

Background agents work in their own context windows (a ticket can burn hundreds of thousands of tokens there); the driver only receives a short completion report. If the driver ever starts reading source or fixing code itself, its context balloons and the whole point is lost. The repo (tickets, status lines, commit history) is the durable state — any fresh session can resume from it.

## Inputs

1. **Ticket set**: a directory of ticket files (e.g. `.scratch/<slug>/issues/`) or an equivalent tracker query. If the user didn't name one, discover it: read `AGENTS.md` / `docs/agents/issue-tracker.md` for the repo's tracker convention; if several efforts exist, ask which slug.
2. Optional: **subagent type**（用户在拆工单后的提问里选定的 worker 类型，派发时传 Agent 的 `subagent_type`；未选则 general-purpose——会话模型）, **parallel**（用户明确选了并行才启用，见「并行模式」；可带并行度，默认 3）, per-session ticket budget (default: none — run until done or blocked), whether to set up a dead-man cron (see below; default: offer, don't auto-create).

## Startup self-check

1. Read repo conventions (`AGENTS.md`, tracker config) and the ticket set's `spec.md` if present.
2. Confirm the integration branch exists with a clean tree; run build + tests once — fix red before starting (a green baseline is what makes every later landing verifiable).
3. Scan ticket `Status:` lines; compute the **frontier** = open tickets whose `Blocked by` are all resolved, lowest number first.
4. If a ticket is `ready-for-agent` but its Comments record an unresolved blocker, skip it per stop rule R1.
5. 并行模式追加：把 `.worktrees/` 写入 `.git/info/exclude`（已含则跳过）；确认第 2 步的构建/测试命令从主工作树执行时不会递归进 `.worktrees/`（pytest、go、eslint 默认忽略点目录；tsc 若 `include` 为 `**/*` 需加 `exclude`）。

## The loop (one ticket at a time)

**Spawn**: launch a background agent (`run_in_background`; `subagent_type` per Inputs) with this prompt template — fill the bracketed parts, keep the discipline inline (the `implement` skill is user-invocation-only, so its discipline is inlined verbatim):

```
你是 <项目名> 的实现工程师，完成一张工单：<NN> <标题>。

必读（按序读完再动手）：
1. AGENTS.md（分支规范与编码规范——硬约束）
2. <工单文件路径>（目标/验收标准/规格出处/参考资料都在工单内）
3. CONTEXT.md（若仓库有）

流程（严格遵守）：
0. 确认在集成分支且工作树干净；核对本工单 Blocked by 均 resolved，否则报告退出。
1. 按 implement 纪律完成本票：默认直接实现，用既有测试验证；仅当工单/规格
   明确要求 TDD 或触及高风险/复杂逻辑（协议解析与编解码、加密/认证、路由
   与负载均衡决策、并发与状态机、配置迁移）时才走 TDD（红-绿-重构）；定期
   类型检查、经常跑单测文件、收尾一次全量测试；完成后按 code-review 双轴
   （编码规范＋规格符合）自审；提交到当前分支。
2. 工单置 Status: claimed（提交）；git checkout -b feat/<slug> <集成分支>。
3. 落地：切回集成分支 --ff-only 合并、删分支。
4. 工单置 resolved、勾选验收标准、Comments 追加验收证据（测试名/输出摘要）。
5. 最终报告（简短）：工单号与状态、最新提交、测试摘要、遗留/待人工项。

停止与跳过：规格缺口/需基线外依赖/两次尝试失败 → 置回 ready-for-agent＋
Comments 记卡点＋报告说明；真机/提权/真网类验收完成可自动化部分并标注
"待人工"；严禁半成品落地、擅改规格文档、同时多条任务分支。
```

**Verify** (on each completion notification — light commands only, e.g. check the ticket Status, `git log -1` on the integration branch, run the build): ticket resolved + landing commit exists + build green. If the agent parked the ticket per stop rules, record the blocker and move on.

**Repeat**: recompute the frontier, spawn the next agent. Serial is the default; only the user's explicit parallel choice switches to the section below.

## 并行模式（仅用户明确选了并行时）

同一套停止规则与模板，只换隔离与落地方式；与 `unattended-workflow` 的并行骨架同文。两条平台约束决定了形状：驱动者的命令在主工作树执行、进不了工作树，所以合入前的构建重跑交给 agent；Agent 工具子智能体的 Bash `cd` 不跨命令保留（工作流子智能体相反），所以模板与追问一律用工作树的绝对路径，两种引擎都不会走错目录。

- **波次准备**（驱动者，串行）：从 frontier 取 ≤K 张（K = 用户给的并行度，默认 3）；每张
  `git worktree remove --force .worktrees/<stem>`（残留则清，失败忽略）→
  `git worktree add -B feat/<stem> .worktrees/<stem> <集成分支>`（`-B` 让崩溃残留的分支被重置，幂等）。
  `<stem>` = 工单文件名去掉 `.md`。
- **扇出**：同时 spawn 这一波的后台 agent（`run_in_background`，`subagent_type` 按 Inputs），用下方「并行模式下的模板差异」。
- **落地**（收到完成通知后按号序逐张串行；主工作树只做 ff 合并）：
  1. agent 报 parked/blocked → `git worktree remove --force`，分支保留，原样记录。
  2. `git -C .worktrees/<stem> merge-base --is-ancestor <集成分支> HEAD` 失败 → `git -C .worktrees/<stem> rebase <集成分支>`；
     冲突则 `rebase --abort`，把「请在工作树内 rebase、解决冲突、重跑构建与测试、提交」发回同一个 agent（`SendMessage` 续用其上下文），两次仍失败 → parked。
  3. 基点移动过 → 让同一 agent 在工作树内重跑构建与测试；红 → R2 派回修；放弃 → parked。
  4. `git status --porcelain` 非空 → 有 agent 误改主工作树：停下报告路径（blocked），不自行处置。
  5. `git merge --ff-only feat/<stem>` → 工单 `Status: resolved` → 主工作树跑构建；不过 → R2 派回一次，再不过 → parked。
  6. `git worktree remove .worktrees/<stem>` → `git branch -d feat/<stem>`（被拒即停下问用户，不换 `-D`）。
- **追问只针对正在落地的这一张**：前一张 ff 合入之后再处理下一张的 rebase / 重跑。提前把 rebase 指令发给后面几张，它们会在前一张合入后再次落后，白跑一轮。
- **重复**：重算 frontier，进入下一波。

### 并行模式下的模板差异

并行模式下模板只改下面几处，其余与上文同文：

- 开头加一段：「你的工作树：`<workspace 绝对路径>/.worktrees/<stem>/`，分支 `feat/<stem>` 已从 <集成分支> 检出。
  每条 Bash 命令都以 `cd <workspace 绝对路径>/.worktrees/<stem> &&` 开头（Agent 工具的子智能体 cd 不跨命令保留，不带 cd 的命令会落在主工作树）；
  Read/Edit/Write 与搜索一律写工作区相对路径 `.worktrees/<stem>/...`。
  不要碰主工作树，不要合并，不要删分支——落地由驱动者串行执行。」
- 必读第 2 条的工单文件路径：`.worktrees/<stem>/<原工单路径>`（改的是工作树里的副本，随分支一起落地）。
- 第 0 步：确认当前分支是 `feat/<stem>` 且工作树干净（不是集成分支）。
- 第 2 步：工单置 Status: claimed（提交到 feat/<stem>）——分支已存在，不再 checkout -b。
- 第 3 步：删除。
- 第 5 步：`status` 报 "landed" 的含义是「分支完成、本地构建与测试绿、可落地」；最新提交写 `feat/<stem>` 的 HEAD。
- 收到驱动者的 rebase / 重跑 / 修复指令时，仍在同一工作树内操作，完成后按同样的三个字段报告；rebase 解决冲突后用 `GIT_EDITOR=true git rebase --continue`（子智能体里没有编辑器，裸的 `--continue` 会卡住）。

## Stop rules (decide for the absent user)

- R1 Spec gap / ticket conflict: record the blocker in the ticket's Comments, set it back to `ready-for-agent`, skip; if the frontier is fully blocked, stop and report.
- R2 Red tests: fix within the ticket's scope; upstream defects — small fix directly (with a regression test + a note back on the upstream ticket), large problem → R1.
- R3 Dependency outside the repo's approved baseline: treat as R1.
- R4 Acceptance needing real hardware / elevation / live network: complete everything automatable, check the box with a「待人工」note listing the manual steps; never block on it.
- R5 Two failed attempts on one ticket: park it (R1 mechanics).
- R6 Never: land half-done work, skip a closure step, edit spec/ADR/convention docs, or run parallel task branches (in parallel mode `feat/<stem>` is pre-created by the driver; the agent never opens a second branch itself).

## Final report

When everything is resolved (or parked): run the full build + tests once, then report — per-ticket status table, consolidated manual-verification checklist, skipped tickets with reasons, and a release recommendation (e.g. merge integration branch to trunk + tag).

## Context budget & handoff

The driver stays lean by design, but if the session does grow long: finish the current ticket, land it, then hand off — tell the user the one-line resume prompt is "按 <工单集> 的驱动者纪律继续" or point at the repo's driver doc if one exists.

## Dead-man cron (optional)

If the user wants survival across session death, offer to create a recurring scheduled task (1–2h interval) whose prompt is: run the anti-collision self-check first (dirty tree / a commit within the last 30 minutes on the integration branch or any `feat/*` branch → exit silently; a leftover `feat/*` branch from a parked ticket or a leftover `.worktrees/*` from a crashed run is not a collision signal — parallel wave prep resets both with `worktree remove --force` + `worktree add -B`); otherwise resume the same driver discipline with a per-session budget of ~3 tickets. Always remind the user to delete it in the final report — and delete it yourself if the user asks.

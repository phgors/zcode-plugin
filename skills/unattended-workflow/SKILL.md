---
name: unattended-workflow
description: "Drive a ticket set to completion unattended using the dynamic-workflow engine: one driver workflow runs in the background, one fresh subagent per ticket (serial by default; optional parallel waves with one git worktree per ticket), deterministic verification per landing, a live ticket board, a confirmation gate before anything runs, and model selection via subagent_model. Same ticket discipline as the unattended skill, workflow-driven. Use whenever the user asks to 无人值守/后台跑完/overnight-run a ticket set AND names the engine or a model (用XX模型无人值守跑工单/换便宜模型跑/工作流引擎无人值守/要实时看板/要运行前确认把关/工作流并行跑工单), or to resume a stalled workflow-driver run — typically after tickets were broken down via /to-tickets. For the classic background-agent driver (no model named, no workflow requested), use the unattended skill instead. Not for interactive single-ticket work."
disable-model-invocation: true
---

# Unattended Workflow Driver（工作流驱动的无人值守模式）

Orchestrate a ticket set to completion with ONE dynamic-workflow script: the main session writes the script and stays lean; the run executes in the background, handing each ticket to a fresh subagent context, verifying each landing with deterministic checks, and reporting onto a live board. The main session never implements — same observer discipline as `unattended`, different engine.

## 与 unattended 技能的分工

| | unattended（默认） | 本技能 |
|---|---|---|
| 引擎 | 主会话逐张 spawn 后台子智能体 | 一个 `CreateWorkflow` 运行 |
| 指定模型 | 经 Agent 的 `subagent_type` 选子智能体类型 | 支持 `subagent_model`（取所选类型定义文件的 `model`） |
| 并行 | 用户明确选了并行时允许，驱动者手动建 worktree 隔离 | 用户明确选了并行时按波次扇出，每张独立 worktree，落地串行 |
| 运行前把关 | 无 | 确认页（阶段图 + 命令清单） |
| 实时进度 | 每张完成一条通知 | `artifact.board` 看板逐张更新 |
| 出错恢复 | 一句话续跑（repo 即状态） | 修订脚本 `AmendWorkflow`，已完成工单缓存零成本复用 |

用户点名了模型，或明说要工作流引擎/看板/运行前确认 → 本技能；否则 → `unattended`；用户选了并行 → 两者皆可，按其余偏好定。看板与确认页是附带好处，不单独作为切换理由向用户推销。

## 前置：加载编写契约

Load the `dynamic-workflows` skill via the Skill tool BEFORE anything else — `CreateWorkflow` refuses to run without it, and its full authoring contract applies: phases required, typed results, `world.run` gates, artifact rules, amend-never-rebuild.

## Inputs

1. **Ticket set**: a directory of ticket files (e.g. `.scratch/<slug>/issues/`) or an equivalent tracker query. If the user didn't name one, discover it: read `AGENTS.md` / `docs/agents/issue-tracker.md` for the repo's tracker convention; if several efforts exist, ask which slug.
2. Optional: **model**（用户点名的模型或子智能体类型：模型原样传 `CreateWorkflow` 的 `subagent_model`；类型则读其定义文件 `~/.zcode/agents/<name>.md` frontmatter 的 `model` 字段传入——工作流子智能体是专用运行时，不认 `subagent_type`。只在用户要求时传；解析不了用 `ListModels`）。
3. Optional: **parallel**（用户在拆工单后的提问里选了并行才启用，见「并行骨架」；可带并行度，默认 3。并发由脚本的波次大小控制，不传 `max_concurrency`，除非用户点名了上限）。
4. Optional: per-run ticket budget (default: all — run until done or blocked), dead-man cron (default: offer, don't auto-create).

## Startup self-check（主会话里做，写脚本之前）

1. Read repo conventions (`AGENTS.md`, tracker config) and the ticket set's `spec.md` if present.
2. Confirm the integration branch exists with a clean tree; run build + tests once — fix red BEFORE starting (a green baseline is what makes every later landing verifiable). This run doubles as the gate survey: write down the repo's real build/test commands; they go into the script as `world.run` **string literals**.
3. Scan ticket `Status:` lines; compute the **frontier** = open tickets whose `Blocked by` are all resolved, lowest number first.
4. If a ticket is `ready-for-agent` but its Comments record an unresolved blocker, skip it per stop rule R1.
5. 并行模式追加：把 `.worktrees/` 写入 `.git/info/exclude`（已含则跳过），主工作树保持干净；确认第 2 步记下的构建/测试命令从主工作树执行时不会递归进 `.worktrees/`（pytest、go、eslint 默认忽略点目录；tsc 若 `include` 为 `**/*` 需加 `exclude`，否则主工作树的类型检查会把各工作树的副本一并编译）；`git worktree list` 有残留 `.worktrees/*` 时，有在场运行则交给它续跑，无在场运行则报告并询问后再清（`git worktree remove --force`，分支用 `-d`，被拒即停）。

## The driver script（骨架）

Repo-specific parts in `<>`；`world.run` 的命令名必须是编译期字面量（来自自检第 2 步的实地调查）：

```ts
interface Ticket {
  /** 工单号，如 "07"。 */
  id: string;
  /** 一句话标题。 */
  title: string;
  /** 工单文件的工作区相对路径。 */
  path: string;
}
interface TicketOutcome {
  /** 工单号。 */
  id: string;
  /** "landed" 已合并进集成分支 | "parked" 按停止规则搁置 | "blocked" 等用户决断。 */
  status: "landed" | "parked" | "blocked";
  /** 落地提交的短哈希；未落地为空串。 */
  commit: string;
  /** 验收摘要（落地时），或搁置/阻塞的原因与证据。 */
  note: string;
}

artifact.board("tickets", {
  title: "工单进度看板",
  key: "id",
  status: "status",
  columns: ["landed", "parked", "blocked"],
  detail: [{ field: "commit", label: "提交" }, { field: "note", label: "备注" }],
});

async function nextTicket(): Promise<Ticket | null> {
  // files.glob("<工单目录>/*.md") -> files.read 逐张解析 Status / Blocked by
  // 返回 frontier 上号数最小、可立即开工的工单；frontier 为空返回 null
}

const ROUND_CAP = <工单总数 + 少量余量；用户给了预算就用预算>;  // 禁止无上限循环
const retried = new Set<string>();   // R5：每张工单最多两次尝试
for (let round = 0; round < ROUND_CAP; round++) {
  phase("取 frontier 最靠前的工单，交给一位全新的实现工程师");
  const t = await nextTicket();
  if (t === null) break;
  const impl = agent(`实现工程师-${t.id}`, { system: <实现工程师 persona> });
  let outcome = await impl.ask<TicketOutcome>(<下方工单提示词模板，填好本票信息>);
  if (outcome.status !== "landed" && !retried.has(t.id)) {          // R5 的第一次重试
    retried.add(t.id);
    outcome = await impl.ask<TicketOutcome>(
      `上一次尝试未落地（${outcome.note}）。这是第二次也是最后一次机会，卡点若属规格缺口按停止规则搁置。`,
    );
  }
  report({ ...outcome, title: t.title }, "tickets");

  phase("用确定性检查核验这一张的落地");
  const ticketText = await files.read(t.path);
  const build = await world.run(<仓库真实构建命令字面量>, <args>);
  const verified = ticketText.includes("Status: resolved") && outcome.commit !== "" && build.exitCode === 0;
  if (outcome.status === "landed" && !verified) {
    // R2：小问题派回同一位 impl 修（第三次 ask，上下文还在）；
    // 大问题把工单置回 ready-for-agent、outcome 改 parked 并在 note 记卡点
  }
}

phase("收尾：全量构建与测试各真跑一次，产出最终报告");
const full = await world.run(<仓库真实全量测试命令字面量>, <args>, { timeoutMs: 1_800_000 });
await artifact.markdown("report", <逐票状态表 + 待人工清单 + 跳过原因 + 发布建议>, {
  title: "无人值守最终报告",
  primary: true,
});
return <WorkflowReport：conclusion（共 N 张、落地/搁置/待人工各多少、全量测试是否绿）、
        findings（逐票：where=工单号、what=状态与摘要、evidence=提交与测试输出、
        status=verified|unconfirmed、severity）、verified（跑过的命令）、notCovered（待人工项及原因）>;
```

Engine rules（工作流契约，不可协商）：默认串行——每轮一个 `await`；用户选了并行才按下方并行骨架扇出，扇出回调里只做 `ask`（`phase()`/`hole()` 不得进回调），落地（rebase → ff 合并 → 构建）始终在主流程串行；`ROUND_CAP` 必须有；每轮从活的工单文件重算 frontier；phase 名与一切用户可见文字用用户的语言、说工作不说机制；**不轮询**——完成通知自带 return 与全部已报工单。

## 并行骨架（用户选了并行时，替换上面骨架的主循环）

接口、看板与收尾不变，仅看板 `columns` 改为 `["running", "landed", "parked", "blocked"]`。两条平台约束决定了形状：`world.run` 固定在主工作树执行、进不了工作树，所以合入前的构建重跑交给工程师；工作流子智能体的 Bash `cd` 会跨命令保留（与 Agent 工具的子智能体相反），相对路径从第二条命令起就会失效，所以模板与追问一律用工作树的绝对路径。

```ts
// 替换串行骨架里从 `const ROUND_CAP` 到主循环结束的部分
const K = <并行度：用户给了数就用，默认 3>;
const INTEGRATION = <集成分支名>;
const WS = <工作区绝对路径>;   // 追问里一律用它拼工作树绝对路径
const stem = (t: Ticket) => t.path.split("/").pop()!.replace(/\.md$/, "");   // 工单文件名去掉 .md
const wt = (t: Ticket) => `.worktrees/${stem(t)}`;
const br = (t: Ticket) => `feat/${stem(t)}`;

async function takeFrontier(k: number): Promise<Ticket[]> {
  // 同 nextTicket() 的解析，返回 frontier 上号数最小的至多 k 张
}

const ROUND_CAP = <Math.ceil(工单总数 / K) + 少量余量；用户给了预算就用预算>;  // 禁止无上限循环
const retried = new Set<string>();   // R5：每张工单最多两次尝试
let halt = false;                    // 主工作树被误改 → 停下交人

async function land(t: Ticket, impl: Agent, outcome: TicketOutcome): Promise<TicketOutcome> {
  const parked = (note: string): TicketOutcome => ({ id: t.id, status: "parked", commit: "", note });
  const dropWorktree = () => world.run("git", ["worktree", "remove", "--force", wt(t)], { output: "discard" });
  if (outcome.status !== "landed") {            // 工程师已按停止规则搁置/阻塞：清工作树，分支保留
    await dropWorktree();
    return outcome;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    // 1) 基点落后于集成分支（同一波里前一张落地后必然落后）→ rebase；冲突交回工程师
    const behind = await world.run("git", ["-C", wt(t), "merge-base", "--is-ancestor", INTEGRATION, "HEAD"], { output: "discard" });
    let rebased = false;
    if (behind.exitCode !== 0) {
      const rb = await world.run("git", ["-C", wt(t), "rebase", INTEGRATION], { output: "discard" });
      if (rb.exitCode !== 0) {
        await world.run("git", ["-C", wt(t), "rebase", "--abort"], { output: "discard" });
        outcome = await impl.ask<TicketOutcome>(
          `集成分支已有其他工单落地，你的分支 rebase 冲突。在工作树 ${WS}/${wt(t)}/ 内执行 git rebase ${INTEGRATION}，解决冲突后用 GIT_EDITOR=true git rebase --continue，重跑构建与测试、提交，再报告。`,
        );
        if (outcome.status !== "landed") { await dropWorktree(); return outcome; }
        continue;                               // 回到 1) 复核；第二次仍冲突则循环结束后搁置
      }
      rebased = true;
    }
    // 2) 基点移动过 → 工程师在新基点上重跑构建与测试（world.run 进不了工作树）
    if (rebased) {
      outcome = await impl.ask<TicketOutcome>(
        `你的分支已被 rebase 到最新集成分支。在工作树 ${WS}/${wt(t)}/ 内重跑构建与测试；红则修复并提交；然后报告。`,
      );
      if (outcome.status !== "landed") { await dropWorktree(); return outcome; }
    }
    // 3) 主工作树必须干净——非空说明工程师误改了主工作树，停下交人
    const st = await world.run("git", ["status", "--porcelain"]);
    if (st.stdout.trim() !== "") {
      halt = true;
      return { id: t.id, status: "blocked", commit: "", note: `主工作树被误改：${st.stdout.trim()}` };
    }
    // 4) ff 合并 + 确定性核验（同串行骨架）
    const mg = await world.run("git", ["merge", "--ff-only", br(t)], { output: "discard" });
    const ticketText = await files.read(t.path);
    const build = await world.run(<仓库真实构建命令字面量>, <args>, { output: { tail: 20 } });
    const resolved = ticketText.includes("Status: resolved");
    if (mg.exitCode !== 0 || !resolved || build.exitCode !== 0) {
      outcome = await impl.ask<TicketOutcome>(   // R2：派回同一位修一次
        `落地核验未过（合并=${mg.exitCode}，工单 resolved=${resolved}，构建=${build.exitCode}：${build.stdout}${build.stderr}）。在工作树 ${WS}/${wt(t)}/ 修复并提交，重跑测试后报告。`,
      );
      const mg2 = await world.run("git", ["merge", "--ff-only", br(t)], { output: "discard" });
      const build2 = await world.run(<仓库真实构建命令字面量>, <args>, { output: "discard" });
      if (outcome.status !== "landed" || mg2.exitCode !== 0 || build2.exitCode !== 0) { await dropWorktree(); return parked("落地核验两次未过"); }
    }
    // 5) 清理并上报
    await world.run("git", ["worktree", "remove", wt(t)], { output: "discard" });
    await world.run("git", ["branch", "-d", br(t)], { output: "discard" });   // 被拒（未合并）即停下问用户，不换 -D
    const head = await world.run("git", ["rev-parse", "--short", "HEAD"]);
    return { ...outcome, commit: head.stdout.trim() };
  }
  await dropWorktree();
  return parked("rebase 冲突两次未解决");
}

for (let round = 0; round < ROUND_CAP && !halt; round++) {
  phase("从可开工的工单里取一波，各建独立工作树");
  const wave = await takeFrontier(K);
  if (wave.length === 0) break;
  for (const t of wave) {
    await world.run("git", ["worktree", "remove", "--force", wt(t)], { output: "discard" });   // 残留则清，失败忽略
    await world.run("git", ["worktree", "add", "-B", br(t), wt(t), INTEGRATION], { output: "discard" });   // -B：残留分支被重置，幂等
    report({ id: t.id, title: t.title, status: "running", commit: "", note: "" }, "tickets");
  }

  phase("并行实现这一波工单");
  const results = await Promise.all(wave.map(async (t) => {
    const impl = agent(`实现工程师-${t.id}`, { system: <实现工程师 persona> });
    try {
      let outcome = await impl.ask<TicketOutcome>(<工单提示词模板·并行差异版，填好本票与工作树路径>);
      if (outcome.status !== "landed" && !retried.has(t.id)) {          // R5 的第一次重试
        retried.add(t.id);
        outcome = await impl.ask<TicketOutcome>(
          `上一次尝试未落地（${outcome.note}）。这是第二次也是最后一次机会，卡点若属规格缺口按停止规则搁置。`,
        );
      }
      return { t, impl, outcome };
    } catch (e) {                                                        // 一张失败只损失这一张
      const failed: TicketOutcome = { id: t.id, status: "parked", commit: "", note: `派发失败：${String(e)}` };
      return { t, impl, outcome: failed };
    }
  }));

  phase("逐张合入集成分支并核验");
  for (const { t, impl, outcome } of results) {
    report({ ...(await land(t, impl, outcome)), title: t.title }, "tickets");
    if (halt) break;   // 主工作树被误改：收尾交人，不再落地
  }
}
```

## 子智能体：实现工程师（ask 模板，与 unattended 同文）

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

persona 除角色外必带诚实条款："如果一项检查不可能通过，或你的指令互相矛盾，升级提问并如实说明，不要绕过去。" 子智能体的返回值就是 `TicketOutcome`——把模板第 5 步的"最终报告"对齐到这三个字段。

### 并行模式下的模板差异（与 unattended 同文）

并行模式下模板只改下面几处，其余与上文同文：

- 开头加一段：「你的工作树：`<workspace 绝对路径>/.worktrees/<stem>/`，分支 `feat/<stem>` 已从 <集成分支> 检出。
  每条 Bash 命令都以 `cd <workspace 绝对路径>/.worktrees/<stem> &&` 开头（这里 cd 会跨命令保留，相对路径从第二条命令起失效）；
  Read/Edit/Write 与搜索一律写工作区相对路径 `.worktrees/<stem>/...`。
  不要碰主工作树，不要合并，不要删分支——落地由驱动者串行执行。」
- 必读第 2 条的工单文件路径：`.worktrees/<stem>/<原工单路径>`（改的是工作树里的副本，随分支一起落地）。
- 第 0 步：确认当前分支是 `feat/<stem>` 且工作树干净（不是集成分支）。
- 第 2 步：工单置 Status: claimed（提交到 feat/<stem>）——分支已存在，不再 checkout -b。
- 第 3 步：删除。
- 第 5 步：`status` 报 "landed" 的含义是「分支完成、本地构建与测试绿、可落地」；最新提交写 `feat/<stem>` 的 HEAD。
- 收到驱动者的 rebase / 重跑 / 修复指令时，仍在同一工作树内操作，完成后按同样的三个字段报告；rebase 解决冲突后用 `GIT_EDITOR=true git rebase --continue`（子智能体里没有编辑器，裸的 `--continue` 会卡住）。

## 停止规则（替不在场的用户做决定）

- R1 Spec gap / ticket conflict: record the blocker in the ticket's Comments, set it back to `ready-for-agent`, skip (→ `parked` + note)；frontier 全堵时收尾报告并标 `blocked`。
- R2 Red tests: fix within the ticket's scope; upstream defects — small fix directly (regression test + note back on the upstream ticket), large problem → R1.
- R3 Dependency outside the repo's approved baseline: treat as R1.
- R4 Acceptance needing real hardware / elevation / live network: complete everything automatable, check the box with a「待人工」note; never block on it（进 `notCovered`）。
- R5 Two failed attempts on one ticket: park it（骨架里的 `retried` 集合 + 第二次 ask 已实现）。
- R6 Never: land half-done work, skip a closure step, edit spec/ADR/convention docs, or run parallel task branches（并行模式下 `feat/<stem>` 由驱动者预先建好，工程师不自己开第二条分支）。

子智能体升级提问（`dwfq-...` 通知）→ 用 `ResolveWorkflowQuestion` 回答，按 R1–R6 判 parked/blocked；通知丢了用 `GetWorkflowRun` 的 `pendingQuestions` 兜底。

## 运行中与出错

- 提交后拿 run ID，**不轮询**；完成通知携带 return + 全部已报工单。
- **errored（脚本自身失败）**：编辑通知点名的 scriptPath，`AmendWorkflow(run_id, path)` 重交——已完成工单零成本缓存复用。绝不 `CreateWorkflow` 从头再来。
- **stopped**：`ResumeWorkflowRun` 原样续跑；stop-reason 是 `provider` 类（登录过期/模型不在套餐/配额）先和用户解决再续。
- **跑偏**：趁还在跑就 `AmendWorkflow`——一次调用完成停旧、导缓存、起新；不用 TaskStop、不用等结算。

## Final report

脚本收尾阶段全量 build + test 各真跑一次（`world.run`）；`artifact.markdown` 发布逐票状态表、待人工核验清单、跳过原因、发布建议（`primary: true`），运行结束卡片仍在；return 用 WorkflowReport 四字段。主会话收到通知后向用户转述结论并指向报告卡片。

## Context budget & handoff

主会话天然精简——脚本提交后就没它的事了。交接一句话："按 <工单集> 的工作流驱动纪律继续"：在场运行 stopped → `ResumeWorkflowRun`；errored → `AmendWorkflow` 其 scriptPath；无在场运行 → 按本技能重开（工单状态在 repo 里，重开不丢进度）。

## Dead-man cron（optional）

If the user wants survival across session death, offer a recurring scheduled task (1–2h interval) whose prompt is: run the anti-collision self-check first (dirty tree / a commit within the last 30 minutes on the integration branch or any `feat/*` branch → exit silently; a leftover `feat/*` branch from a parked ticket or a leftover `.worktrees/*` from a crashed run is not a collision signal — parallel wave prep resets both with `worktree remove --force` + `worktree add -B`); otherwise `ListWorkflowRuns` — a stopped run gets `ResumeWorkflowRun`, an errored one gets `AmendWorkflow` on its script file, no run in place starts fresh per this skill with a per-session budget of ~3 tickets. Always remind the user to delete it in the final report — and delete it yourself if the user asks.

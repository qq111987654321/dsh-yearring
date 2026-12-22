# 年轮（Yearring）

**到 68% 先焚烧工作/游戏内容，再把旧话滚到 40%；《前情详情卡》是 28% 的滑动窗口。**

一个 DeepSeek Harness（DSH）插件。它面对的不是“纯聊天”，而是游戏、工具调用、看图文混在一起的真实上下文：

1. 上下文到约 **68%**，先把工作/游戏段（工具调用、思考、游戏动作、看图文）交给主模型写成很短的工作摘要；
2. 烧完重新量；如果仍在 **40%** 以上，就把最旧的旧话滚成一张新的《前情详情卡》；
3. 卡的容量按**原文覆盖量**算，约为触发点与目标点之差，默认 **28%**。卡满了以后，新滚入多少就淘汰卡里最旧的多少；卡本身仍控制在 5~6KB 文字。

## 它具体怎么做

### 1. 先烧，不是先滚

- 触发点是上下文约 68%。
- 由主模型亲自把工作段压成短摘要，工具是 `yearring_burn_work`。它看的段落包括：工具调用、工具结果、思考、游戏操作、看图文等。
- 烧完的短摘要就是普通聊天消息，后面会和旧话一起参与滚动。
- 用户自己的话、纯聊天不在这些工作段里；但**旧话进入滚卡范围后可以一起重写**，包括用户说过的话。
- 当前正在用的那组工具调用和结果不会被烧，避免下一手工具链接不上；当前这一轮正在回答，也不会被滚进卡。

### 2. 烧完再量，再滚到 40%

- 烧完先重新测 token。
- 已经 ≤40%：不滚卡，旧卡保持原样。
- 还 >40%：从最旧的旧话开始滚，直到水位回到 40% 左右。
- 只保留当前这一轮（最后一条真实用户消息及其之后的内容）不被滚进卡；**不保留最近三条**。
- 新卡只记“这次实际滚掉的那一段”，不把更早的旧卡整张抄进来。

### 3. 卡的 28% 滑动窗口

- 旧卡当前覆盖多少、卡容量多少、这次新滚入多少，都由插件算好并写进提醒。
- 旧卡满了以后，**进多少就顶掉旧卡里最旧的多少**；旧卡没满时先填。
- 新的详情卡会按主模型提示重写，覆盖范围保持在容量以内；卡里的 `source.sections` 带了一个 `coverage` 记账，重启后还认得。
- 默认容量是触发点与目标点的差：`0.68 - 0.40 = 0.28`（按上下文窗口的原文 token 算）。
- 如果一条消息的边界导致这次实际滚入量略超容量，插件的记录会以容量为上限，提醒里也会写清要保留/退掉的比例；卡的文字上限仍是 5~6KB。

### 引擎不碰的东西

- 卡是普通 `user/message` 快照，不注册自定义会话事件；插件卸掉后，已有会话仍然能打开。
- 当前这一轮和当前在用的工具调用/结果不烧不滚。
- 旧卡和旧工作摘要都只是普通消息，可以被下一轮重新滚动。

## 配置

在 `cordis.patch.yml` 的 `config` 里，可选：

- `triggerRatio`：默认 `0.68`
- `targetRatio`：默认 `0.40`
- `capacityRatio`：默认 `triggerRatio - targetRatio`（即约 `0.28`）

## 安装

```sh
dsh plugin --profile <profile> add dsh-yearring
```

或者直接从 GitHub：

```sh
dsh plugin --profile <profile> add github:qq111987654321/dsh-yearring
```

## 工具

- `yearring_burn_work(run_id, summaries)`：只在收到“先焚烧”内部提醒时调用；`summaries` 是 JSON 数组字符串，覆盖提醒里的每一个工作段。
- `yearring_commit_card(roll_id, card)`：只在收到“滚卡”内部提醒时调用；提交新的《前情详情卡》。

## 版本

- **0.2.0**：68% 触发；主模型先焚烧工作/游戏段，再量；目标 40%；卡容量 28% 的滑动窗口；移除“保留最近三条”。
- **0.1.1**：卡片只记本次新滚入的 15%，旧卡整张丢弃；保留最近三条原用户对话；主模型自己写卡。
- **0.1.0**：第一版滚轮。

## 兼容性

在 DSH `0.2.2-rc.5` 上验证。`engines.dsh` 声明为 `>=0.2.2-rc.5 <0.3.0`。

## 和 Emberwick 的区别

- **年轮**：先烧工具/游戏内容，再滚动旧话；偏“让旧东西变短、变轻”，卡是 28% 的滑动窗口。
- **余烬（Emberwick）**：整段旧会话重写成一张摘要卡；偏“记得多一点”。

两者会动同一段旧历史，通常只装一个。

## 许可

MIT.

---

## English

**Yearring** handles mixed real sessions (chat + tools + games), not just pure chat.

At about **68% context**, the main model first burns tool/game/reasoning content into short work summaries (`yearring_burn_work`). The plugin re-measures; if context is still above **40%**, it rolls the oldest dialogue into a fresh detail card (`yearring_commit_card`) until the water level is around 40%. The current turn and the in-use tool call/result group are protected; the "last three turns" rule is gone.

The card is a **28% sliding window** measured in source tokens (the trigger-to-target gap, by default). When it is full, each new rolled-in amount evicts the same amount of the oldest card coverage. Card length stays around 5-6KB. Configuration: `triggerRatio` (0.68), `targetRatio` (0.40), `capacityRatio` (0.28 default).

Install: `dsh plugin --profile <profile> add dsh-yearring`, or `github:qq111987654321/dsh-yearring`.

# 年轮（Yearring）

**到 65% 上下文，把最旧的 15% 滚成一张新卡，然后忘掉上一张。**

一个 DeepSeek Harness (`dsh`) 插件：上下文到约 65% 时，插件先给主模型一条内部提醒；主模型自己把最旧的约 15% 对话——连同上一张《前情详情卡》——写成一张新的《前情详情卡》，再通过工具交回插件。插件用这张新卡替换旧卡和这段旧对话。

- **65% 左右触发**，用 `ctx.tokenMeter.measure()` 与 `contextWindow` 判断，不凭屏幕上的百分比猜。
- 每次只滚最旧的约 15%（按上下文窗口算）；最近三条真实用户对话原样保留。
- **写卡的是主模型自己**，不是小模型。插件只负责提醒、接收和替换。
- **每轮只留这次新滚入的 15%**；上一张卡整张丢掉，不合并。更早的旧事离开当前上下文（原文仍在 session log 里，可凭门牌回查）。
- 卡是普通 `user/message` 快照，不注册自定义会话事件；插件卸掉后，已有会话仍然能打开。
- 卡里留有发生过什么、重要的原话和口气、双方感受、未收的线头、翻原文的门牌。

> 和 **余烬 Emberwick**（`dsh-emberwick`）会抢同一段旧历史，不要同时开启；想要整段旧会话重写成一张保留旧摘要的卡，用 Emberwick。

## 配置

在 `cordis.patch.yml` 里可以设：

- `triggerRatio`：默认 `0.65`；
- `rollRatio`：默认 `0.15`。

## 安装

```sh
dsh plugin --profile <profile> add dsh-yearring
```

或者：

```sh
dsh plugin --profile <profile> add github:qq111987654321/dsh-yearring
```

## 版本

- **0.1.1**：卡片只记本次新滚入的 15%，旧卡整张丢弃；保留最近三条原用户对话；主模型自己写卡。
- **0.1.0**：第一版滚轮。

## 兼容性

在 DSH `0.2.2-rc.5` 上验证。`engines.dsh` 声明为 `>=0.2.2-rc.5 <0.3.0`。

## 许可

MIT.

---

## English

**Yearring** rolls the oldest ~15% of context into a fresh summary card at around 65% context.

The plugin asks the main model to write a new “story so far” card from the oldest ~15% of the conversation (plus the previous card, if any), then replaces that span. Only the newest 15% summary is kept — the previous card is discarded on the next cycle, so old detail really leaves the active context. The latest three original user turns are preserved. The raw session log remains available for recovery. Works at 65% context with configurable `triggerRatio` and `rollRatio`.

Do not run alongside Emberwick (`dsh-emberwick`): both rewrite the same old history. Use Yearring for “forgetful rolling”; use Emberwick for a single cumulative old-history rewrite.

Tested on DSH 0.2.2-rc.5. MIT.

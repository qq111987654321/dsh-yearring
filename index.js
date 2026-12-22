/**
 * 年轮（Yearring）v0.2 —— 先焚烧工作/游戏内容，再滚旧话。
 *
 * 上下文到约 68%：
 *   1. 把工作/游戏段（工具调用、思考、截图/视频、游戏动作）交给主模型写成短摘要；
 *      用户说的话、纯聊天和当前那一轮不动。
 *   2. 烧完重新量；若仍高于 40%，把最旧的一段旧对话滚成新的《前情详情卡》，
 *      直到水位回到 40% 左右。
 *   3. 卡的容量（按它背后替掉的原文量算）约为触发点与目标点的差，默认 28%。
 *      卡未满时先填；满了以后，新滚入多少就淘汰卡里最旧的多少。
 *
 * 不保留“最近三条”保护。只保两个因果边界：
 *   - 当前这一轮（最后一条真实用户消息及其之后）不滚进卡；
 *   - 当前还在被模型消费的工具调用/结果组不烧。
 * 烧出来的短摘要和卡都是普通 user/message 快照，不注册自定义会话事件。
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'yearring'
export const inject = ['tools', 'tokenMeter']

function candidateHostModuleFiles(pkg) {
  const files = []
  const install = process.env.DSH_INSTALL_DIR
  if (install) {
    files.push(join(dirname(install), pkg, 'lib', 'index.js'))
    files.push(join(dirname(dirname(install)), pkg, 'lib', 'index.js'))
  }
  if (process.resourcesPath) {
    files.push(join(process.resourcesPath, 'app.asar', 'node_modules', '@deepseek-ai', pkg, 'lib', 'index.js'))
    files.push(join(process.resourcesPath, 'app', 'node_modules', '@deepseek-ai', pkg, 'lib', 'index.js'))
  }
  return [...new Set(files)]
}

async function loadHostModule(pkg) {
  for (const file of candidateHostModuleFiles(pkg)) {
    if (!existsSync(file)) continue
    try {
      return await import(pathToFileURL(file).href)
    } catch (error) {
      console.error(`[yearring] 加载宿主模块失败 ${pkg}`, file, error)
    }
  }
  return null
}

const hostTools = await loadHostModule('dsh-tools')
const defineTool = hostTools?.defineTool

const DEFAULT_TRIGGER_RATIO = 0.68
const DEFAULT_TARGET_RATIO = 0.40
const LEGACY_CARD_COVERAGE_RATIO = 0.15

const CARD_PREFIX = '【前情详情卡】'
const WORK_PREFIX = '【工作痕迹已烧，保留摘要】'
const CARD_SECTION = 'rolling-card'
const WORK_SECTION = 'work-summary'
const COVERAGE_SECTION = 'coverage'

function isSubagent(agent) {
  const header = agent?.session?.header
  return header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0
}

function messageText(message) {
  if (!message) return ''
  const blocks = Array.isArray(message.content) ? message.content : []
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim())
    } else if (block?.type === 'reasoning') {
      const text = block.text ?? block.thinking
      if (typeof text === 'string' && text.trim()) parts.push(text.trim())
    } else if (block?.type === 'tool-call' && block.name) {
      parts.push(`[工具 ${block.name}]`)
    }
  }
  return parts.join(' ')
}

function textOfEvent(session, ev) {
  if (!ev) return ''
  try {
    return messageText(session.deriveEventMessage(ev))
  } catch {
    return ev.type || ''
  }
}

function previewOfEvent(session, ev, max = 84) {
  const flat = textOfEvent(session, ev).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function previewOf(session, seq) {
  const ev = session.eventAt(seq)
  return previewOfEvent(session, ev || { type: '未知消息' })
}

function hasToolCall(ev) {
  const blocks = ev?.data?.message?.content
  return Array.isArray(blocks) && blocks.some(block => block?.type === 'tool-call')
}

function isRealUser(ev) {
  return ev?.type === 'user/message' && ev.data?.source?.kind === 'user'
}

function sourceSections(ev) {
  const sections = ev?.data?.source?.sections
  return Array.isArray(sections) ? sections : []
}

function isRollingCard(ev) {
  if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'plugin:yearring') return false
  const sections = sourceSections(ev)
  if (sections.some(section => section?.name === CARD_SECTION)) return true
  if (sections.some(section => section?.name === WORK_SECTION)) return false
  // 旧版 0.1.x 的卡可能没有带 section 名；用可见标题兜底。
  return messageText({ content: ev.data?.content }).startsWith(CARD_PREFIX)
}

function readCoverageTokens(ev, contextWindow, capacityTokens) {
  const section = sourceSections(ev).find(item => item?.name === COVERAGE_SECTION)
  const raw = String(section?.text ?? '').trim()
  const parsed = Number(raw)
  if (Number.isFinite(parsed) && parsed >= 0) return parsed
  return Math.min(capacityTokens, contextWindow * LEGACY_CARD_COVERAGE_RATIO)
}

/** 真正的用户消息划出回合；紧挨在前面的注入也算这个回合的开头。 */
function collectTurns(session, nodes) {
  const turns = []
  for (let i = 0; i < nodes.length; i += 1) {
    const ev = session.eventAt(nodes[i].seq)
    if (!isRealUser(ev)) continue
    let turnStart = i
    while (turnStart > 0) {
      const prev = session.eventAt(nodes[turnStart - 1].seq)
      if (prev?.type === 'user/message' && prev.data?.source?.kind !== 'user') turnStart -= 1
      else break
    }
    turns.push({ turnStart, userIndex: i })
  }
  return turns
}

/**
 * 当前回合里最新那串工具调用：从它开始到末尾整组保留，不能烧/拆散。
 * 这样当前这一手还接得上；更早的已完成工作段可以烧。
 */
function findActiveGroupStart(session, nodes, latestUserIndex) {
  if (latestUserIndex < 0) return -1
  for (let i = nodes.length - 1; i > latestUserIndex; i -= 1) {
    const ev = session.eventAt(nodes[i].seq)
    if (ev?.type === 'assistant/message' && hasToolCall(ev)) return i
  }
  return -1
}

function makeTokenSum(nodes, startIndex, endIndex) {
  let sum = 0
  for (let i = startIndex; i <= endIndex; i += 1) sum += Math.max(0, Number(nodes[i].tokens) || 0)
  return sum
}

/**
 * 找所有可烧的工作段（连续 assistant/tool/result 段）。
 * 旧规则只看“带工具调用的工作回合”；当前还要把当前回合中已完成的工作段也压掉，
 * 但不碰当前还在用的最后那组工具调用/结果。
 * 用户消息、纯聊天、系统消息、旧卡和旧工作摘要都不会被烧。
 */
function findBurnRuns(session, measurement) {
  const nodes = measurement?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return []

  const turns = collectTurns(session, nodes)
  const latestUserIndex = turns.length ? turns[turns.length - 1].userIndex : -1
  const activeStart = findActiveGroupStart(session, nodes, latestUserIndex)

  const workTurns = new Set()
  for (let i = 0; i < nodes.length; i += 1) {
    const ev = session.eventAt(nodes[i].seq)
    if (ev?.type === 'assistant/message' && hasToolCall(ev)) {
      const turn = ev.data?.turn
      if (turn !== undefined) workTurns.add(turn)
    }
  }

  const runs = []
  let current = []
  const close = () => {
    if (current.length === 0) return
    const startIndex = current[0].index
    const endIndex = current[current.length - 1].index
    const tokens = makeTokenSum(nodes, startIndex, endIndex)
    const first = session.eventAt(nodes[startIndex].seq)
    const last = session.eventAt(nodes[endIndex].seq)
    runs.push({
      id: `w${runs.length + 1}`,
      startIndex,
      endIndex,
      startSeq: nodes[startIndex].seq,
      endSeq: nodes[endIndex].seq,
      tokens,
      count: current.length,
      startPreview: previewOfEvent(session, first, 56),
      endPreview: previewOfEvent(session, last, 56),
    })
    current = []
  }

  for (let i = 0; i < nodes.length; i += 1) {
    const ev = session.eventAt(nodes[i].seq)
    const active = activeStart >= 0 && i >= activeStart
    let burnable = false
    if (!active) {
      if (ev?.type === 'assistant/message') {
        burnable = workTurns.has(ev.data?.turn)
      } else if (ev?.type === 'tool/result') {
        burnable = true
      }
    }
    if (burnable) current.push({ index: i, seq: nodes[i].seq })
    else close()
  }
  close()

  // Ignore token-free placeholder runs so a tool call that left no tokens doesn't create noise.
  return runs.filter(run => run.tokens > 0)
}

/**
 * 焚烧之后再选要滚掉的旧前缀。
 * 只保护当前这一轮（最后一条真实用户消息及其之后）；更旧的内容都可被滚。
 * 旧卡如果存在，会随这一段一起被新卡替换；这次新滚入的是旧卡之后的那部分。
 */
function chooseCardPlan(session, measurement, contextWindow, targetRatio, capacityRatio) {
  const nodes = measurement?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return null

  let startIndex = 0
  while (startIndex < nodes.length) {
    const ev = session.eventAt(nodes[startIndex].seq)
    if (ev?.type !== 'system/message') break
    startIndex += 1
  }
  if (startIndex >= nodes.length) return null

  const turns = collectTurns(session, nodes)
  if (turns.length === 0) return null
  const latestTurnStart = turns[turns.length - 1].turnStart
  const limitIndex = latestTurnStart - 1
  if (limitIndex < startIndex) return null

  const totalTokens = Number(measurement.totalTokens) || makeTokenSum(nodes, 0, nodes.length - 1)
  const targetTokens = contextWindow * targetRatio
  if (totalTokens <= targetTokens + 1) return null

  const firstEv = session.eventAt(nodes[startIndex].seq)
  const oldCard = isRollingCard(firstEv) ? firstEv : null
  const rawStartIndex = oldCard ? startIndex + 1 : startIndex
  if (rawStartIndex > limitIndex) return null

  const capacityTokens = contextWindow * capacityRatio
  const oldCoverage = oldCard ? readCoverageTokens(firstEv, contextWindow, capacityTokens) : 0
  const oldCardTokens = oldCard ? Math.max(0, Number(nodes[startIndex].tokens) || 0) : 0

  // 卡片替换旧卡本身时新旧卡大小大致相当；真正要腾出来的是 excess 的原文量。
  // 但新卡最多只能覆盖 capacity 的原文；超出的部分不能偷偷丢在卡外。
  const excess = totalTokens - targetTokens
  const neededRaw = Math.max(1, Math.min(excess, Math.max(0, capacityTokens)))

  let selectedTokens = 0
  let endIndex = rawStartIndex
  for (; endIndex <= limitIndex; endIndex += 1) {
    selectedTokens += Math.max(0, Number(nodes[endIndex].tokens) || 0)
    if (selectedTokens >= neededRaw) break
  }
  if (endIndex > limitIndex) endIndex = limitIndex

  // 安全边界：不要停在一条真实用户消息上（会留下没有回答的上半句）；
  // 不要只删掉带工具调用的 assistant 却把它的 tool/result 留在后面。
  for (let guard = 0; guard < 8 && endIndex >= rawStartIndex; guard += 1) {
    const ev = session.eventAt(nodes[endIndex].seq)
    if (isRealUser(ev)) {
      endIndex -= 1
      continue
    }
    if (ev?.type === 'assistant/message' && hasToolCall(ev)) {
      let next = endIndex + 1
      while (next < nodes.length && session.eventAt(nodes[next].seq)?.type === 'tool/result') next += 1
      if (next > endIndex + 1) {
        if (next - 1 <= limitIndex) endIndex = next - 1
        else {
          endIndex -= 1
          continue
        }
      } else if (endIndex + 1 < nodes.length && session.eventAt(nodes[endIndex + 1].seq)?.type === 'tool/result') {
        endIndex -= 1
        continue
      }
    }
    break
  }
  if (endIndex < rawStartIndex) return null

  selectedTokens = makeTokenSum(nodes, rawStartIndex, endIndex)
  if (selectedTokens <= 0) return null

  const coveragePotential = oldCoverage + selectedTokens
  const evict = Math.max(0, coveragePotential - capacityTokens)
  const retainOld = Math.max(0, oldCoverage - evict)
  const newCoverage = Math.min(capacityTokens, coveragePotential)

  return {
    startSeq: nodes[startIndex].seq,
    endSeq: nodes[endIndex].seq,
    startIndex,
    endIndex,
    rawStartIndex,
    selectedTokens,
    selectedCount: endIndex - startIndex + 1,
    preview: previewOf(session, nodes[endIndex].seq),
    oldCard: Boolean(oldCard),
    oldCardTokens,
    oldCoverage,
    capacityTokens,
    newCoverage,
    retainOld,
    evict,
    totalTokens,
    contextWindow,
    targetTokens,
    targetRatio,
    capacityRatio,
  }
}

function percent(tokens, window, digits = 1) {
  const value = window > 0 ? (tokens / window) * 100 : 0
  return digits === 0 ? Math.round(value) : Number(value.toFixed(digits))
}

function buildBurnReminder({ runId, ratio, runs }) {
  const lines = [
    '【年轮·内部提醒 · 先焚烧，不是用户的新要求】',
    `上下文到了约 ${Math.round(ratio * 100)}%。请先做一次工作焚烧，再回答最后一条用户消息：`,
    '1. 下面这些工作/游戏段（工具调用、思考、游戏动作、看图文）都压成很短的摘要，保住下半局/下一步还用得上的东西——局面、手册要点、关键结论、犯过的错。不要照抄大段原文。用户自己的话和纯聊天不在这些段里。',
  ]
  for (const run of runs) {
    lines.push(`   - ${run.id}（约 ${run.tokens} tok，${run.count} 条；开头〈${run.startPreview}〉；结尾〈${run.endPreview}〉）`)
  }
  lines.push(
    '2. 写好后调用工具 yearring_burn_work：',
    `   run_id="${runId}"，summaries 参数是一段 JSON 字符串，格式为 [{"run":"w1","summary":"..."},...]。`,
    '   提醒里的所有 wN 都要有对应摘要，不能漏。',
    '3. 工具成功后，如果接下来还有滚卡提醒就继续照做；否则再回答最后一条用户消息。',
    '（只处理一次；看到 yearring_burn_work 成功后就忽略这条提醒。若收到多条，只认最新一条。）',
  )
  return lines.join('\n')
}

function buildCardReminder({ rollId, ratio, plan }) {
  const pct = (tokens, digits = 1) => percent(tokens, plan.contextWindow, digits)
  const targetPct = Math.round(plan.targetRatio * 100)
  const capPct = pct(plan.capacityTokens, 1)
  const oldPct = pct(plan.oldCoverage, 1)
  const newRawPct = pct(plan.selectedTokens, 1)
  const newCoveragePct = pct(plan.newCoverage, 1)
  const retainOldPct = pct(plan.retainOld, 1)
  const evictPct = pct(plan.evict, 1)
  const lines = [
    '【年轮·内部提醒 · 滚卡，不是用户的新要求】',
    `焚烧后上下文约 ${Math.round(ratio * 100)}%。离目标 ${targetPct}% 还高，请先滚卡，再回答最后一条用户消息：`,
    '1. 现有《前情详情卡》：',
  ]
  if (plan.oldCard) {
    lines.push(`   - 旧卡现在覆盖约 ${oldPct}% 的原文，卡容量是 ${capPct}%。`)
    lines.push(`   - 这轮新滚入约 ${newRawPct}%。按“进多少顶多少”：旧卡要保留较新的约 ${retainOldPct}%，丢掉最旧的约 ${evictPct}%；新卡总覆盖约 ${newCoveragePct}%。`)
    lines.push('   - 旧卡不能整张照抄，但也不能把它较新的部分丢了；退掉最旧的那一截后，把新滚入的部分加进去。')
  } else {
    lines.push(`   - 没有旧卡。这轮是新滚入约 ${newRawPct}%，新卡覆盖约 ${newCoveragePct}%（卡容量 ${capPct}%）。`)
  }
  lines.push(
    '2. 只把旧《前情详情卡》（如果有）和紧随其后的旧对话，一直写到下面这条旧消息为止，写进新卡。',
    `   本次新滚入的最后一条旧消息是：〈${plan.preview}〉`,
    '   这条之后的**当前这一轮**（最后一条用户消息及其后的内容）不要写进卡里。',
    '3. 卡的长度仍控制在约 5~6KB。写清发生过什么、重要的原话和口气、双方感受、未收的线头、游戏/操作状态、翻原文的门牌。',
    `4. 写好后调用工具 yearring_commit_card：roll_id="${rollId}"，card="你写的新卡全文"。`,
    '   工具成功后，再回答最后一条用户消息。',
    '（只处理一次；看到 yearring_commit_card 成功后就忽略这条提醒。若收到多条，只认最新一条。）',
  )
  return lines.join('\n')
}

function parseSummaries(input) {
  let raw = input
  if (typeof raw === 'string') {
    const text = raw.trim().replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```$/, '')
    raw = JSON.parse(text)
  }
  if (raw && !Array.isArray(raw) && Array.isArray(raw.summaries)) raw = raw.summaries
  const map = new Map()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item) continue
      const id = String(item.run ?? item.run_id ?? item.id ?? item.name ?? '').trim()
      const summary = String(item.summary ?? item.text ?? '').trim()
      if (id && summary) map.set(id, summary)
    }
  } else if (raw && typeof raw === 'object') {
    for (const [id, value] of Object.entries(raw)) {
      const summary = typeof value === 'string' ? value.trim() : String(value?.summary ?? value?.text ?? '').trim()
      if (id && summary) map.set(id, summary)
    }
  }
  if (map.size === 0) throw new Error('年轮：summaries 不是有效的 JSON 摘要数组或对象。')
  return map
}

export function apply(ctx, config = {}) {
  if (typeof defineTool !== 'function') {
    console.error('[yearring] 找不到宿主 defineTool，不启用')
    return
  }

  const triggerRatio = Number.isFinite(config.triggerRatio) && config.triggerRatio > 0 && config.triggerRatio < 1
    ? config.triggerRatio
    : DEFAULT_TRIGGER_RATIO
  const targetRatio = Number.isFinite(config.targetRatio) && config.targetRatio > 0 && config.targetRatio < triggerRatio
    ? config.targetRatio
    : DEFAULT_TARGET_RATIO
  const capacityRatio = Number.isFinite(config.capacityRatio) && config.capacityRatio > 0 && config.capacityRatio <= triggerRatio
    ? config.capacityRatio
    : Math.max(0.01, triggerRatio - targetRatio)

  const pendingBySession = new Map()
  const pendingByRun = new Map()
  const postBurnBySession = new Set()
  const armedBySession = new Map()

  const forget = (entry) => {
    if (!entry) return
    pendingByRun.delete(entry.runId)
    if (pendingBySession.get(entry.sessionId) === entry) pendingBySession.delete(entry.sessionId)
  }

  const burnWork = defineTool({
    name: 'yearring_burn_work',
    description: '仅在收到【年轮·内部提醒 · 先焚烧】时调用：把提醒里的工作/游戏段压成短摘要，交回年轮替换。平时不要调用。',
    parameters: {
      run_id: { type: 'string', required: true, description: '年轮焚烧提醒里的 run_id' },
      summaries: { type: 'string', required: true, description: 'JSON 字符串：数组，每项 {"run":"w1","summary":"..."}；必须覆盖提醒里的所有 wN。' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const runId = String(args?.run_id ?? '')
      const entry = pendingByRun.get(runId)
      if (!entry || entry.kind !== 'burn') throw new Error('年轮：没有这个待处理的焚烧 run_id（可能已经烧过，或插件重启过）。')
      const summaries = parseSummaries(args?.summaries)

      const session = entry.session
      const nodes = [...session.surface.nodes]
      const missing = entry.runs.filter(run => !summaries.has(run.id))
      if (missing.length > 0) {
        throw new Error(`年轮：还缺这些工作段的摘要：${missing.map(run => run.id).join('、')}。请补全后重新调用。`)
      }

      // 先验证全部段都还在，再从后往前替换，避免中途留下半截状态。
      const plans = []
      for (const run of entry.runs) {
        const startIndex = nodes.indexOf(run.startSeq)
        const endIndex = nodes.indexOf(run.endSeq)
        if (startIndex < 0 || endIndex < 0 || startIndex > endIndex) {
          forget(entry)
          throw new Error('年轮：要烧的工作段已经不在了（可能被别的压缩动过）。等下一次提醒。')
        }
        plans.push({ run, startIndex, endIndex })
      }

      let removedCount = 0
      for (const { run, startIndex, endIndex } of plans.sort((a, b) => b.startIndex - a.startIndex)) {
        const currentNodes = [...session.surface.nodes]
        const currentStart = currentNodes.indexOf(run.startSeq)
        const currentEnd = currentNodes.indexOf(run.endSeq)
        if (currentStart < 0 || currentEnd < 0 || currentStart > currentEnd) {
          forget(entry)
          throw new Error('年轮：工作段在焚烧过程中消失了。')
        }
        const removed = currentNodes.slice(currentStart, currentEnd + 1)
        const summary = summaries.get(run.id)
        const body = `${WORK_PREFIX}\n${summary}`
        session.append('compaction/prune', {
          shadowedRange: { start: run.startSeq, end: run.endSeq },
          shadowedSeqs: removed,
          shadowedTokenCount: 0,
        })
        session.append('user/message', {
          role: 'user',
          id: randomUUID(),
          content: [{ type: 'text', text: body }],
          source: {
            kind: 'plugin:yearring',
            form: 'snapshot',
            sections: [{ name: WORK_SECTION, text: body }],
          },
        }, {
          surfaceOp: { op: 'replace', startSeq: run.startSeq, endSeq: run.endSeq },
          sourceEventSeqs: removed,
        })
        removedCount += removed.length
      }

      forget(entry)
      postBurnBySession.add(session.id)
      console.error(`[yearring] 焚烧了 ${plans.length} 段工作内容，共替换 ${removedCount} 条消息`)
      return `年轮：已把 ${plans.length} 段工作/游戏内容压成短摘要（共 ${removedCount} 条旧消息）。如果还需要滚卡，接下来会收到新的提醒；否则回答最后一条用户消息。`
    },
  })

  const commitCard = defineTool({
    name: 'yearring_commit_card',
    description: '仅在收到【年轮·内部提醒 · 滚卡】时调用：把主模型写好的《前情详情卡》交回年轮，替换旧卡和这段旧对话。平时不要调用。',
    parameters: {
      roll_id: { type: 'string', required: true, description: '年轮滚卡提醒里的 roll_id' },
      card: { type: 'string', required: true, description: '新的《前情详情卡》全文，由主模型自己写' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const rollId = String(args?.roll_id ?? '')
      const card = String(args?.card ?? '').trim()
      const entry = pendingByRun.get(rollId)
      if (!entry || entry.kind !== 'card') throw new Error('年轮：没有这个待处理的滚卡 roll_id（可能已经滚过，或插件重启过）。')
      if (!card) throw new Error('年轮：前情详情卡不能为空。')
      const session = entry.session
      const nodes = [...session.surface.nodes]
      const startIndex = nodes.indexOf(entry.startSeq)
      const endIndex = nodes.indexOf(entry.endSeq)
      if (startIndex < 0 || endIndex < 0 || startIndex > endIndex) {
        forget(entry)
        throw new Error('年轮：那段旧对话已经不在了（可能被别的压缩动过）。等下一次提醒。')
      }
      const removed = nodes.slice(startIndex, endIndex + 1)
      const cardBody = `${CARD_PREFIX}\n${card}`
      session.append('compaction/prune', {
        shadowedRange: { start: entry.startSeq, end: entry.endSeq },
        shadowedSeqs: removed,
        shadowedTokenCount: 0,
      })
      session.append('user/message', {
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text: cardBody }],
        source: {
          kind: 'plugin:yearring',
          form: 'snapshot',
          sections: [
            { name: CARD_SECTION, text: cardBody },
            { name: COVERAGE_SECTION, text: String(Math.round(entry.newCoverage)) },
          ],
        },
      }, {
        surfaceOp: { op: 'replace', startSeq: entry.startSeq, endSeq: entry.endSeq },
        sourceEventSeqs: removed,
      })
      forget(entry)
      console.error(`[yearring] 滚了 ${removed.length} 条旧消息，新卡覆盖约 ${percent(entry.newCoverage, entry.contextWindow, 1)}%（${Math.round(entry.newCoverage)} tok）`)
      return `年轮：已把 ${removed.length} 条旧消息替换成新的【前情详情卡】。请继续回答最后一条用户消息。`
    },
  })

  ctx.tools.register(burnWork)
  ctx.tools.register(commitCard)

  const appendNotice = (session, text, summary) => {
    session.append('user/message', {
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text }],
      source: {
        kind: 'plugin:yearring',
        form: 'notice',
        summary,
      },
    }, { surfaceOp: 'append' })
  }

  const startCard = (session, measurement, contextWindow, ratio) => {
    const plan = chooseCardPlan(session, measurement, contextWindow, targetRatio, capacityRatio)
    if (!plan) return false
    const rollId = randomUUID()
    const reminder = buildCardReminder({ rollId, ratio, plan })
    appendNotice(session, reminder, `年轮内部提醒：滚卡到 ${Math.round(targetRatio * 100)}%`)
    const entry = {
      kind: 'card',
      runId: rollId,
      session,
      sessionId: session.id,
      startSeq: plan.startSeq,
      endSeq: plan.endSeq,
      selectedTokens: plan.selectedTokens,
      selectedCount: plan.selectedCount,
      oldCoverage: plan.oldCoverage,
      capacityTokens: plan.capacityTokens,
      newCoverage: plan.newCoverage,
      contextWindow,
      startIndex: plan.startIndex,
      endIndex: plan.endIndex,
    }
    pendingBySession.set(session.id, entry)
    pendingByRun.set(rollId, entry)
    console.error(`[yearring] 到 ${Math.round(ratio * 100)}% 后滚卡：${plan.selectedCount} 条，旧卡覆盖 ${Math.round(plan.oldCoverage)} -> 新覆盖 ${Math.round(plan.newCoverage)} tok，边界「${plan.preview.slice(0, 36)}」`)
    return true
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const agent = payload?.agent
      if (!agent || isSubagent(agent)) return next()
      const session = agent.session
      if (!session?.surface) return next()

      const entry = pendingBySession.get(session.id)
      if (entry) {
        const nodes = new Set(session.surface.nodes)
        if (entry.kind === 'card') {
          if (!nodes.has(entry.startSeq) || !nodes.has(entry.endSeq)) {
            forget(entry)
            console.error('[yearring] 待滚卡的旧段已经不在了，清掉状态')
          }
        } else if (entry.kind === 'burn') {
          const missing = entry.runs.some(run => !nodes.has(run.startSeq) || !nodes.has(run.endSeq))
          if (missing) {
            forget(entry)
            console.error('[yearring] 待焚烧的工作段已经不在了，清掉状态')
          }
        }
        return next()
      }

      const contextPressure = ctx.tokenMeter?.contextPressure?.(session)
      const contextWindow = Number(contextPressure?.contextWindow)
      if (!Number.isFinite(contextWindow) || contextWindow <= 0) return next()

      let measurement
      try {
        measurement = ctx.tokenMeter.measure(session)
      } catch (error) {
        console.error('[yearring] measure 失败', error)
        return next()
      }
      const totalTokens = Number(measurement?.totalTokens) || 0
      const ratio = totalTokens / contextWindow
      if (ratio < triggerRatio) armedBySession.set(session.id, true)

      if (postBurnBySession.has(session.id)) {
        postBurnBySession.delete(session.id)
        if (ratio < triggerRatio) armedBySession.set(session.id, true)
        if (ratio > targetRatio) {
          startCard(session, measurement, contextWindow, ratio)
        }
        return next()
      }

      if (ratio < triggerRatio) return next()
      if (armedBySession.get(session.id) === false) return next()

      // 这个触发点开始处理；先关掉“已就绪”，避免无法降水位时每一轮都重复触发。
      armedBySession.set(session.id, false)

      const runs = findBurnRuns(session, measurement)
      if (runs.length > 0) {
        const runId = randomUUID()
        const reminder = buildBurnReminder({ runId, ratio, runs })
        appendNotice(session, reminder, `年轮内部提醒：上下文约 ${Math.round(ratio * 100)}%，先焚烧工作/游戏段`)
        const entry = {
          kind: 'burn',
          runId,
          session,
          sessionId: session.id,
          runs,
        }
        pendingBySession.set(session.id, entry)
        pendingByRun.set(runId, entry)
        console.error(`[yearring] 到 ${Math.round(ratio * 100)}%，等主模型焚烧：${runs.length} 段，${runs.reduce((sum, run) => sum + run.tokens, 0)} tok`)
        return next()
      }

      // 没有工作段可烧：直接走老流程，滚旧话到目标。
      if (ratio > targetRatio) {
        startCard(session, measurement, contextWindow, ratio)
      }
      return next()
    } catch (error) {
      console.error('[yearring] failed', error)
    }
    return next()
  })
}

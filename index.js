/**
 * 年轮（Yearring）——滚轮插件原型。
 *
 * 到 65% 上下文时，不马上压，只给主模型一条内部提醒：
 * “把最旧的 15% 旧对话（连同已有《前情详情卡》）写成一张新的详情卡”。
 * 主模型自己写完，通过 yearring_commit_card 工具交回来；
 * 插件用它替换旧对话。这样卡里的语气、感受、线索都是主模型写的，不是小模型。
 *
 * 说明：目前用普通 user/message 快照替换，不注册任何自定义会话事件。
 * 插件卸掉后，会话里留下的仍然是普通消息，不会打不开。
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

const DEFAULT_TRIGGER_RATIO = 0.65
const DEFAULT_ROLL_RATIO = 0.15
const MIN_ROLL_RATIO = 0.05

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

function previewOf(session, seq) {
  const ev = session.eventAt(seq)
  if (!ev) return '（未知消息）'
  let message = null
  try {
    message = session.deriveEventMessage(ev)
  } catch {
    message = null
  }
  const text = messageText(message) || ev.type
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 84 ? `${flat.slice(0, 84)}…` : flat
}

/**
 * 找最旧的一段：跳过开头系统消息，直到最旧 15% 左右，但绝不碰最后一条真实用户消息及其之后。
 * @returns {{ startSeq:number, endSeq:number, selectedTokens:number, selectedCount:number, preview:string } | null}
 */
function chooseRollRange(session, measurement, contextWindow, rollRatio) {
  const nodes = measurement?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return null

  let startIndex = 0
  while (startIndex < nodes.length) {
    const ev = session.eventAt(nodes[startIndex].seq)
    if (ev?.type !== 'system/message') break
    startIndex += 1
  }
  if (startIndex >= nodes.length) return null

  // 真正的用户消息划出一个个回合；紧挨在用户消息前面的注入（记忆、运行时上下文等）
  // 也算这个回合的开头，这样滚轮切在回合与回合之间，不会切掉当前回合的注入。
  const turns = []
  for (let i = 0; i < nodes.length; i += 1) {
    const ev = session.eventAt(nodes[i].seq)
    if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
    let turnStart = i
    while (turnStart > 0) {
      const prev = session.eventAt(nodes[turnStart - 1].seq)
      if (prev?.type === 'user/message' && prev.data?.source?.kind !== 'user') turnStart -= 1
      else break
    }
    turns.push({ turnStart, userIndex: i })
  }
  if (turns.length === 0) return null

  const keepTurns = Math.min(3, turns.length)
  const keepTurnsStart = turns[turns.length - keepTurns].turnStart
  const limitIndex = keepTurnsStart - 1
  if (limitIndex < startIndex) return null

  // 上一张滚轮卡只留它自己；这一次只记录之后新滚进来的那 15%，
  // 旧卡整张被换掉，不把旧卡内容抄进新卡（否则就不是遗忘）。
  const firstEv = session.eventAt(nodes[startIndex]?.seq)
  const isOldCard = firstEv?.type === 'user/message'
    && firstEv.data?.source?.kind === 'plugin:yearring'
    && firstEv.data?.source?.form === 'snapshot'
  const chunkStartIndex = isOldCard ? startIndex + 1 : startIndex
  if (chunkStartIndex > limitIndex) return null

  const targetTokens = contextWindow * rollRatio
  const sumThrough = (endIndex) => {
    let sum = 0
    for (let i = chunkStartIndex; i <= endIndex; i += 1) sum += Math.max(0, Number(nodes[i].tokens) || 0)
    return sum
  }

  let selectedTokens = 0
  let endIndex = chunkStartIndex
  for (; endIndex <= limitIndex; endIndex += 1) {
    selectedTokens += Math.max(0, Number(nodes[endIndex].tokens) || 0)
    if (selectedTokens >= targetTokens) break
  }
  if (endIndex > limitIndex) endIndex = limitIndex

  const hasToolCall = (ev) => {
    const blocks = ev?.data?.message?.content
    return Array.isArray(blocks) && blocks.some(block => block?.type === 'tool-call')
  }

  // 别把一条用户消息单独切在滚入段末尾（那是没有回答的上半句）；
  // 也别只删掉带工具调用的 assistant 消息而把它的 tool/result 留到后面。
  for (let guard = 0; guard < 8 && endIndex >= startIndex; guard += 1) {
    const ev = session.eventAt(nodes[endIndex].seq)
    if (ev?.type === 'user/message' && ev.data?.source?.kind === 'user') {
      endIndex -= 1
      continue
    }
    if (ev?.type === 'assistant/message' && hasToolCall(ev)) {
      let next = endIndex + 1
      while (next <= nodes.length - 1 && session.eventAt(nodes[next].seq)?.type === 'tool/result') next += 1
      if (next > endIndex + 1) {
        if (next - 1 <= limitIndex) endIndex = next - 1
        else {
          endIndex -= 1
          continue
        }
      } else if (session.eventAt(nodes[next]?.seq)?.type === 'tool/result') {
        endIndex -= 1
        continue
      }
    }
    break
  }
  if (endIndex < startIndex) return null
  selectedTokens = sumThrough(endIndex)
  if (selectedTokens < Math.min(targetTokens, contextWindow * Math.min(MIN_ROLL_RATIO, rollRatio))) return null

  const startSeq = nodes[startIndex].seq
  const endSeq = nodes[endIndex].seq
  return {
    startSeq,
    endSeq,
    selectedTokens,
    selectedCount: endIndex - startIndex + 1,
    preview: previewOf(session, endSeq),
    keepTurns,
  }
}

function buildReminder({ rollId, ratio, range }) {
  const percent = Math.round(ratio * 100)
  return [
    '【年轮·内部提醒，不是用户的新要求】',
    `上下文到了约 ${percent}%。请先做一次滚轮，再回答最后一条用户消息：`,
    '1. 只把本次新滚入的那段旧对话（紧接在旧《前情详情卡》之后；没有旧卡就从开头），一直写到下面这条旧消息为止，重写成一张新的《前情详情卡》。',
    '   **不要把旧《前情详情卡》里的内容抄进新卡**：旧卡会被整张丢掉，新卡只记这一回滚进来的那 15%。',
    `   本次滚入的最后一条旧消息是：〈${range.preview}〉`,
    '   这条之后的最近对话不要写进卡里。',
    '2. 卡的长度由你定，约 5~6KB 就好。写清发生过什么、重要的原话和口气、双方感受、未收的线头、翻原文的门牌。',
    `3. 写好后调用工具 yearring_commit_card，参数 roll_id="${rollId}"，card="你写的新卡全文"。`,
    '   工具成功后，再回答最后一条用户消息。',
    '（只处理一次；看到 yearring_commit_card 成功后就忽略这条提醒。若收到多条，只认最新一条。）',
  ].join('\n')
}

export function apply(ctx, config = {}) {
  if (typeof defineTool !== 'function') {
    console.error('[yearring] 找不到宿主 defineTool，不启用')
    return
  }

  const triggerRatio = Number.isFinite(config.triggerRatio) && config.triggerRatio > 0 && config.triggerRatio < 1
    ? config.triggerRatio
    : DEFAULT_TRIGGER_RATIO
  const rollRatio = Number.isFinite(config.rollRatio) && config.rollRatio > 0 && config.rollRatio < 0.5
    ? config.rollRatio
    : DEFAULT_ROLL_RATIO

  const pendingBySession = new Map()
  const pendingByRoll = new Map()

  const forget = (entry) => {
    if (!entry) return
    pendingByRoll.delete(entry.rollId)
    if (pendingBySession.get(entry.sessionId) === entry) pendingBySession.delete(entry.sessionId)
  }

  const commitCard = defineTool({
    name: 'yearring_commit_card',
    description: '仅在收到【年轮·内部提醒】时调用：把主模型写好的《前情详情卡》交回年轮，替换最旧的一段旧对话。平时不要调用。',
    parameters: {
      roll_id: { type: 'string', required: true, description: '年轮内部提醒里的 roll_id' },
      card: { type: 'string', required: true, description: '新的《前情详情卡》全文，由主模型自己写' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const rollId = String(args?.roll_id ?? '')
      const card = String(args?.card ?? '').trim()
      const entry = pendingByRoll.get(rollId)
      if (!entry) throw new Error('年轮：没有这个待处理的 roll_id（可能已经滚过，或插件重启过）。请使用最新提醒里的编号。')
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
      if (removed.length === 0) {
        forget(entry)
        throw new Error('年轮：没有可替换的旧消息。')
      }
      const cardBody = `【前情详情卡】\n${card}`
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
          sections: [{ name: 'rolling-card', text: cardBody }],
        },
      }, {
        surfaceOp: { op: 'replace', startSeq: entry.startSeq, endSeq: entry.endSeq },
        sourceEventSeqs: removed,
      })
      forget(entry)
      console.error(`[yearring] 滚了 ${removed.length} 条旧消息，接入新前情卡（${card.length} 字）`)
      return `年轮：已把 ${removed.length} 条旧消息替换成新的【前情详情卡】。请继续回答最后一条用户消息。`
    },
  })

  ctx.tools.register(commitCard)

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const agent = payload?.agent
      if (!agent || isSubagent(agent)) return next()
      const session = agent.session
      if (!session?.surface) return next()

      const entry = pendingBySession.get(session.id)
      if (entry) {
        const nodes = new Set(session.surface.nodes)
        if (!nodes.has(entry.startSeq) || !nodes.has(entry.endSeq)) {
          forget(entry)
          console.error('[yearring] 待处理的旧段已经不在了，清掉状态')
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
      if (ratio < triggerRatio) return next()

      const range = chooseRollRange(session, measurement, contextWindow, rollRatio)
      if (!range) return next()

      const rollId = randomUUID()
      const reminder = buildReminder({ rollId, ratio, range })
      session.append('user/message', {
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text: reminder }],
        source: {
          kind: 'plugin:yearring',
          form: 'notice',
          summary: `年轮内部提醒：上下文约 ${Math.round(ratio * 100)}%，请先滚最旧的 15%`,
        },
      }, { surfaceOp: 'append' })

      const newEntry = {
        rollId,
        session,
        sessionId: session.id,
        startSeq: range.startSeq,
        endSeq: range.endSeq,
        selectedTokens: range.selectedTokens,
        selectedCount: range.selectedCount,
        preview: range.preview,
      }
      pendingBySession.set(session.id, newEntry)
      pendingByRoll.set(rollId, newEntry)
      console.error(`[yearring] 到 ${Math.round(ratio * 100)}%，等主模型写卡：${range.selectedCount} 条旧消息，约 ${range.selectedTokens} tok，边界「${range.preview.slice(0, 36)}」`)
    } catch (error) {
      console.error('[yearring] failed', error)
    }
    return next()
  })
}

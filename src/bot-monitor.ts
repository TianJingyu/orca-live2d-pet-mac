import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  DONE_HOLD_MS,
  STATE_PRIORITY,
  StateMapper,
  type BotBubbleMessage,
  type BotInfo,
  type PetState
} from './types'

interface RawBotRow {
  id?: string
  name?: string
  agent?: string
  specialty?: string
  paused?: boolean
  server?: unknown
}

interface RawBotChatRow {
  id?: string
  title?: string
  home?: boolean
  closed?: boolean
  lastActivityAt?: number
  lastAsked?: string | null
  lastSaid?: string | null
  lastTurn?: {
    state?: string
    at?: number
    outcome?: string
  } | null
}

interface RawAgentRow {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  mainAgentState?: string
  worktreeId?: string
  workspace?: string
  title?: string
  lastAssistantMessage?: string
  updatedAt?: number
}

interface RawBotWorkItem {
  id?: string
  title?: string
  agent?: string
  state?: string
  dispatchId?: string
  workspace?: string
  startedAt?: number
}

export interface RawBotNeedsYouItem {
  uid?: string
  number?: number
  title?: string
  status?: string
  chat?: { id?: string; kind?: string; title?: string } | null
  question?:
    | string
    | {
        eventId?: string
        asked?: { at?: number } | null
        text?: string
        gist?: string
        decisions?: Array<{
          question?: string
          replies?: Array<{ label?: string; recommended?: boolean }>
        }>
      }
    | null
  doneMeans?: string
  lastEventId?: string
  snoozedUntil?: number | string | null
  lastActivityAt?: number
  updatedAt?: number
  closedAt?: number | string | null
}

export interface NeedsYouSummary {
  count: number
  key: string
  title: string
  question: string
  prompt: string
  updatedAt: number
  chatId: string
}

export interface BotRefreshOptions {
  workspacePermissionIds?: ReadonlySet<string>
  pinnedBotName?: string
}

export type CliRunner = (args: string[]) => Promise<string>

const DEFAULT_REPLY_TTL_MS = 30_000
const DEFAULT_MAX_REPLY_CHARS = 1500
const ACTIVE_BOT_WORKER_STATES: ReadonlySet<string> = new Set([
  'working',
  'running',
  'in_progress',
  'starting',
  'active',
  'waiting',
  'blocked'
])

function parseTimestampMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim()) {
    const asNum = Number(val)
    if (Number.isFinite(asNum)) return asNum
    const parsed = Date.parse(val)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function getNeedsYouItemTimestamp(item: RawBotNeedsYouItem): number {
  const askedAt =
    item.question && typeof item.question === 'object'
      ? parseTimestampMs(item.question.asked?.at)
      : 0
  return Math.max(
    parseTimestampMs(item.updatedAt),
    parseTimestampMs(item.lastActivityAt),
    askedAt
  )
}

function extractNeedsYouQuestionText(item: RawBotNeedsYouItem): string {
  const q = item.question
  if (typeof q === 'string') {
    return cleanBotReplyForBubble(q, 1350)
  }
  if (q && typeof q === 'object') {
    const fromText = cleanBotReplyForBubble(q.text, 1350)
    if (fromText) return fromText

    if (Array.isArray(q.decisions) && q.decisions.length > 0) {
      const parts: string[] = []
      for (const decision of q.decisions) {
        if (!decision || typeof decision !== 'object') continue
        if (typeof decision.question === 'string' && decision.question.trim()) {
          parts.push(decision.question.trim())
        }
        if (Array.isArray(decision.replies)) {
          for (const reply of decision.replies) {
            if (!reply || typeof reply !== 'object') continue
            const label = typeof reply.label === 'string' ? reply.label.trim() : ''
            if (!label) continue
            parts.push(`• ${label}${reply.recommended ? '（推荐）' : ''}`)
          }
        }
      }
      const fromDecisions = cleanBotReplyForBubble(parts.join('\n'), 1350)
      if (fromDecisions) return fromDecisions
    }

    const fromGist = cleanBotReplyForBubble(q.gist, 1350)
    if (fromGist) return fromGist
  }
  return cleanBotReplyForBubble(item.doneMeans, 1350)
}

/**
 * Filters out closed, non-needs-you, and currently snoozed items, then builds a
 * human-readable summary for the newest active confirmation request (never exposing
 * raw item UIDs or hashes in user-visible text).
 */
export function summarizeNeedsYouItems(
  items: RawBotNeedsYouItem[] | null | undefined,
  now = Date.now()
): NeedsYouSummary {
  const empty: NeedsYouSummary = {
    count: 0,
    key: '',
    title: '',
    question: '',
    prompt: '',
    updatedAt: 0,
    chatId: ''
  }
  if (!Array.isArray(items) || items.length === 0) return empty

  const active = items.filter((item) => {
    if (!item || typeof item !== 'object') return false
    if (item.closedAt != null && item.closedAt !== '') return false
    if (typeof item.status === 'string' && item.status.trim()) {
      if (!/^needs[_-]you$/i.test(item.status.trim())) return false
    }
    const snoozeMs = parseTimestampMs(item.snoozedUntil)
    if (snoozeMs > now) return false
    return true
  })

  if (active.length === 0) return empty

  active.sort((a, b) => {
    const dt = getNeedsYouItemTimestamp(b) - getNeedsYouItemTimestamp(a)
    if (dt !== 0) return dt
    const na = typeof a.number === 'number' && Number.isFinite(a.number) ? a.number : 0
    const nb = typeof b.number === 'number' && Number.isFinite(b.number) ? b.number : 0
    return nb - na
  })

  const latest = active[0]
  const latestTs = getNeedsYouItemTimestamp(latest)
  const itemIdPart =
    (typeof latest.uid === 'string' ? latest.uid.trim() : '') ||
    (typeof latest.number === 'number' && Number.isFinite(latest.number)
      ? `num-${latest.number}`
      : 'item')
  const qEventId =
    latest.question && typeof latest.question === 'object' && typeof latest.question.eventId === 'string'
      ? latest.question.eventId.trim()
      : ''
  const lastEventId = typeof latest.lastEventId === 'string' ? latest.lastEventId.trim() : ''
  const eventPart = lastEventId || qEventId || String(latestTs)
  const key = `${itemIdPart}:${eventPart}`

  const cleanTitle = cleanBotReplyForBubble(latest.title, 140).replace(/\n+/g, ' ').trim()
  const title =
    typeof latest.number === 'number' && Number.isFinite(latest.number)
      ? `【#${latest.number}】${cleanTitle || '待确认事项'}`
      : cleanTitle || '待确认事项'

  const question = extractNeedsYouQuestionText(latest)
  const countTag = active.length > 1 ? `（共 ${active.length} 项待确认）` : ''
  const heading = `${title}${countTag}`
  const combined =
    question && question !== title
      ? `${heading}\n\n${question}`
      : `${heading}\n\n请前往 Orca 查看并做出选择。`
  const prompt =
    combined.length > DEFAULT_MAX_REPLY_CHARS
      ? `${combined.slice(0, DEFAULT_MAX_REPLY_CHARS - 1).trimEnd()}…`
      : combined

  const chatId =
    latest.chat && typeof latest.chat === 'object' && typeof latest.chat.id === 'string'
      ? latest.chat.id.trim()
      : ''

  return {
    count: active.length,
    key,
    title,
    question,
    prompt,
    updatedAt: latestTs || now,
    chatId
  }
}

export function countActiveBotWorkers(items: RawBotWorkItem[] | null | undefined): number {
  if (!Array.isArray(items) || items.length === 0) return 0
  let count = 0
  for (const item of items) {
    const s = (item?.state || '').trim().toLowerCase()
    if (ACTIVE_BOT_WORKER_STATES.has(s)) {
      count += 1
    }
  }
  return count
}

export function resolveOrcaCliPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') {
    const appCli = '/Applications/Orca.app/Contents/Resources/bin/orca'
    if (existsSync(appCli)) return appCli
  }
  return 'orca'
}

function defaultRunCli(args: string[]): Promise<string> {
  const cli = resolveOrcaCliPath()
  return new Promise((resolvePromise, reject) => {
    execFile(
      cli,
      args,
      {
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8'
      },
      (err, stdout) => {
        if (err) {
          reject(err)
          return
        }
        resolvePromise(stdout)
      }
    )
  })
}

/**
 * Detects silent agent control tokens (`NO_REPLY`, `HEARTBEAT_OK`) or blank payloads so
 * they never pop up as speech bubbles or overwrite a Bot's last real message.
 */
export function isSilentBotReply(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== 'string') return true
  const plain = raw
    .trim()
    .replace(/^[`*_~>\s]+|[`*_~\s]+$/g, '')
    .trim()
  if (!plain) return true
  return /^NO_REPLY(?:\b|$)/i.test(plain) || /^HEARTBEAT_OK(?:\b|$)/i.test(plain)
}

/**
 * Strips markdown syntax, Orca visual directives, links, and code ticks while preserving
 * clear paragraph and list newlines so longer Bot replies read cleanly inside the enlarged
 * scrollable Live2D speech bubble. Returns empty string for silent control replies.
 */
export function cleanBotReplyForBubble(
  raw: string | null | undefined,
  maxChars = DEFAULT_MAX_REPLY_CHARS
): string {
  if (isSilentBotReply(raw)) return ''
  let text = String(raw)
    .replace(/\r\n?/g, '\n')
    // Strip fenced & inline Orca visual directives
    .replace(/:::orca-visual[\s\S]*?:::/gi, '')
    .replace(/::orca-visual\{[^}\n]*\}/gi, '')
    // Replace fenced code blocks with a concise placeholder
    .replace(/```[\s\S]*?```/g, '[代码片段]')
    // Convert markdown images `![alt](url)` -> `alt` and links `[label](url)` -> `label`
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    // Strip inline code backticks & emphasis markers without crossing newlines
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[ \t])\*([^*\n]+)\*(?=[ \t]|$)/g, '$1$2')

  const lines = text.split('\n').map((line) =>
    line
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s{0,3}>\s?/, '')
      .replace(/^\s*[-*•]\s+/, '• ')
      .replace(/[ \t]+/g, ' ')
      .trim()
  )
  text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()

  if (isSilentBotReply(text)) return ''
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
  }
  return text
}

function pickHomeChat(chats: RawBotChatRow[]): RawBotChatRow | null {
  if (!Array.isArray(chats) || chats.length === 0) return null
  const activeHome = chats.find((c) => c.home === true && !c.closed)
  if (activeHome) return activeHome
  const anyHome = chats.find((c) => c.home === true)
  if (anyHome) return anyHome
  const titledHome = chats
    .filter((c) => (c.title || '').trim() === 'Home' && !c.closed)
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  return titledHome[0] ?? null
}

function pickBestAgentForBot(
  botName: string,
  agents: RawAgentRow[],
  preferredSessionId = ''
): RawAgentRow | null {
  if (preferredSessionId) {
    const exact = agents.find((a) => a.orcaSessionId === preferredSessionId)
    if (exact) return exact
  }
  const candidates = agents.filter(
    (a) => (a.workspace || '').trim() === botName.trim() || (a.title || '').trim() === botName.trim()
  )
  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    const aChatFolder = a.kind === 'chat' && (a.worktreeId || '').startsWith('folder:') ? 0 : 1
    const bChatFolder = b.kind === 'chat' && (b.worktreeId || '').startsWith('folder:') ? 0 : 1
    if (aChatFolder !== bChatFolder) return aChatFolder - bChatFolder
    const aChat = a.kind === 'chat' ? 0 : 1
    const bChat = b.kind === 'chat' ? 0 : 1
    if (aChat !== bChat) return aChat - bChat
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
  return candidates[0] ?? null
}

function mapPolledBotState(
  rawAgentState: string | undefined,
  homeTurnState: string | undefined,
  fallback: PetState
): PetState {
  const turn = (homeTurnState || '').toLowerCase()
  const agent = (rawAgentState || '').toLowerCase()

  if (turn === 'waiting' || turn === 'blocked' || turn === 'permission' || turn === 'needs_user' || turn === 'needs_input') {
    return 'waiting'
  }
  if (agent === 'waiting' || agent === 'blocked' || agent === 'permission') {
    return 'waiting'
  }
  if (turn === 'working' || turn === 'running' || turn === 'thinking' || turn === 'in_progress') {
    return 'thinking'
  }
  if (agent === 'working' || agent === 'running' || agent === 'thinking') {
    return 'thinking'
  }
  // In Orca CLI snapshots, settled Bots stay `done` indefinitely. Map settled turns to `idle`
  // so the pet stays quiet between turns (live `agent.status.changed` still holds brief `done`).
  if (turn === 'settled' || agent === 'done' || agent === 'idle') {
    return 'idle'
  }
  if (rawAgentState) {
    const mapped = StateMapper.fromAgentState(rawAgentState)
    return mapped === 'done' ? 'idle' : mapped
  }
  return fallback === 'done' || fallback === 'working' ? 'idle' : fallback
}

/**
 * Discovers local Orca Bots via documented `orca bot list --json`, `orca agent list --json`,
 * `orca bot chats --bot <name> --json`, `orca bot work list --bot <name> --json`, and
 * `orca bot item list --bot <name> --status needs-you --json` CLI commands.
 * Anchors the followed Bot to its authoritative `home: true` chat, tracks active `needs-you`
 * items and running sub-workers (`waiting > error > thinking > working > done > idle`), filters
 * silent control tokens, suppresses historical replies on startup/reload, and emits unread bubbles once.
 */
export class BotMonitor {
  private readonly runCli: CliRunner
  private readonly log: (message: string) => void
  private readonly now: () => number
  private readonly replyTtlMs: number
  private bots: BotInfo[] = []
  private inflight: Promise<BotInfo[]> | null = null
  private inflightPinnedBot = ''
  private initializedBots = new Set<string>()
  private unreadReplyByBot = new Map<string, { message: BotBubbleMessage; expiresAt: number }>()
  private workerDoneUntilByBot = new Map<string, number>()
  private needsYouMetaByBot = new Map<string, { prompt: string; updatedAt: number; chatId: string }>()

  constructor(
    options: {
      runCli?: CliRunner
      logger?: (message: string) => void
      now?: () => number
      replyTtlMs?: number
    } = {}
  ) {
    this.runCli = options.runCli ?? defaultRunCli
    this.log = options.logger ?? (() => {})
    this.now = options.now ?? Date.now
    this.replyTtlMs = options.replyTtlMs ?? DEFAULT_REPLY_TTL_MS
  }

  getBots(): BotInfo[] {
    return this.bots.map((b) => ({ ...b }))
  }

  findByName(name: string): BotInfo | undefined {
    const key = name.trim()
    if (!key) return undefined
    return this.bots.find((b) => b.name === key)
  }

  findByWorkspaceId(wsId: string): BotInfo | undefined {
    if (!wsId) return undefined
    return this.bots.find((b) => b.workspaceId === wsId)
  }

  private async fetchJson<T>(args: string[]): Promise<T | null> {
    try {
      const stdout = await this.runCli(args)
      if (!stdout || !stdout.trim()) return null
      return JSON.parse(stdout) as T
    } catch (err) {
      this.log(`bot-monitor cli failed (${args.join(' ')}): ${String(err)}`)
      return null
    }
  }

  private normalizeRefreshOptions(
    options?: BotRefreshOptions | ReadonlySet<string>
  ): { workspacePermissionIds?: ReadonlySet<string>; pinnedBotName: string } {
    if (!options) return { pinnedBotName: '' }
    if (typeof (options as ReadonlySet<string>).has === 'function') {
      return {
        workspacePermissionIds: options as ReadonlySet<string>,
        pinnedBotName: ''
      }
    }
    const opts = options as BotRefreshOptions
    return {
      workspacePermissionIds: opts.workspacePermissionIds,
      pinnedBotName: (opts.pinnedBotName || '').trim()
    }
  }

  async refresh(options?: BotRefreshOptions | ReadonlySet<string>): Promise<BotInfo[]> {
    const { workspacePermissionIds, pinnedBotName } = this.normalizeRefreshOptions(options)

    if (this.inflight) {
      if (pinnedBotName && pinnedBotName !== this.inflightPinnedBot) {
        await this.inflight
        return this.refresh(options)
      }
      return this.inflight
    }

    this.inflightPinnedBot = pinnedBotName
    const task = (async () => {
      const currentNow = this.now()
      // Prune expired unread replies first.
      for (const [name, entry] of this.unreadReplyByBot.entries()) {
        if (entry.expiresAt <= currentNow) {
          this.unreadReplyByBot.delete(name)
        }
      }

      const [botRes, agentRes, chatsRes, workRes, needsYouRes] = await Promise.all([
        this.fetchJson<{ ok?: boolean; result?: { bots?: RawBotRow[] } }>(['bot', 'list', '--json']),
        this.fetchJson<{ ok?: boolean; result?: { agents?: RawAgentRow[] } }>(['agent', 'list', '--json']),
        pinnedBotName
          ? this.fetchJson<{ ok?: boolean; result?: { chats?: RawBotChatRow[] } }>([
              'bot',
              'chats',
              '--bot',
              pinnedBotName,
              '--json'
            ])
          : Promise.resolve(null),
        pinnedBotName
          ? this.fetchJson<{ ok?: boolean; result?: { items?: RawBotWorkItem[] } }>([
              'bot',
              'work',
              'list',
              '--bot',
              pinnedBotName,
              '--json'
            ])
          : Promise.resolve(null),
        pinnedBotName
          ? this.fetchJson<{ ok?: boolean; result?: { items?: RawBotNeedsYouItem[] } }>([
              'bot',
              'item',
              'list',
              '--bot',
              pinnedBotName,
              '--status',
              'needs-you',
              '--json'
            ])
          : Promise.resolve(null)
      ])

      const rawBots = Array.isArray(botRes?.result?.bots) ? botRes!.result!.bots! : null
      const rawAgents = Array.isArray(agentRes?.result?.agents) ? agentRes!.result!.agents! : []
      if (!rawBots) {
        return this.getBots()
      }

      const pinnedHomeChat =
        pinnedBotName && Array.isArray(chatsRes?.result?.chats)
          ? pickHomeChat(chatsRes!.result!.chats!)
          : null
      const hasPinnedWorkSnapshot = Boolean(
        pinnedBotName && Array.isArray(workRes?.result?.items)
      )
      const pinnedActiveWorkers = hasPinnedWorkSnapshot
        ? countActiveBotWorkers(workRes!.result!.items!)
        : null
      const hasPinnedNeedsYouSnapshot = Boolean(
        pinnedBotName && Array.isArray(needsYouRes?.result?.items)
      )
      const pinnedNeedsYou = hasPinnedNeedsYouSnapshot
        ? summarizeNeedsYouItems(needsYouRes!.result!.items!, currentNow)
        : null

      const prevByName = new Map(this.bots.map((b) => [b.name, b]))
      const next: BotInfo[] = []

      for (const row of rawBots) {
        const name = (row.name || '').trim()
        if (!name) continue
        // Skip remote-only bots on other paired machines without a local workspace.
        if (row.server) continue

        const isPinned = Boolean(pinnedBotName && name === pinnedBotName)
        const homeChat = isPinned ? pinnedHomeChat : null
        const matched = pickBestAgentForBot(name, rawAgents, homeChat?.id || '')
        const prev = prevByName.get(name)

        const rawState = matched?.mainAgentState || matched?.state
        const homeMappedState = mapPolledBotState(
          rawState,
          homeChat?.lastTurn?.state,
          prev?.state ?? 'idle'
        )
        const worktreeId = matched?.worktreeId || prev?.workspaceId || ''
        const sessionId = homeChat?.id || matched?.orcaSessionId || prev?.sessionId || ''
        const prevWorkerCount = prev?.activeWorkerCount ?? 0
        const activeWorkerCount = isPinned
          ? (pinnedActiveWorkers ?? prevWorkerCount)
          : 0

        if (isPinned) {
          if (prevWorkerCount > 0 && activeWorkerCount === 0) {
            this.workerDoneUntilByBot.set(name, currentNow + DONE_HOLD_MS)
          } else if (activeWorkerCount > 0 || homeMappedState === 'thinking') {
            this.workerDoneUntilByBot.delete(name)
          }
        }

        const prevNeedsYouMeta = this.needsYouMetaByBot.get(name)
        let needsYouCount = 0
        let needsYouTitle = ''
        let needsYouQuestion = ''
        let needsYouKey = ''
        let needsYouPrompt = ''
        if (isPinned) {
          if (pinnedNeedsYou) {
            needsYouCount = pinnedNeedsYou.count
            needsYouTitle = pinnedNeedsYou.title
            needsYouQuestion = pinnedNeedsYou.question
            needsYouKey = pinnedNeedsYou.key
            needsYouPrompt = pinnedNeedsYou.prompt
            if (needsYouCount > 0) {
              this.needsYouMetaByBot.set(name, {
                prompt: pinnedNeedsYou.prompt,
                updatedAt: pinnedNeedsYou.updatedAt,
                chatId: pinnedNeedsYou.chatId
              })
            } else {
              this.needsYouMetaByBot.delete(name)
            }
          } else if (prev) {
            needsYouCount = prev.needsYouCount
            needsYouTitle = prev.needsYouTitle
            needsYouQuestion = prev.needsYouQuestion
            needsYouKey = prev.needsYouKey
            needsYouPrompt = prevNeedsYouMeta?.prompt || prev.confirmationPrompt
          }
        } else {
          this.needsYouMetaByBot.delete(name)
        }

        const needsConfirmation =
          needsYouCount > 0 ||
          homeMappedState === 'waiting' ||
          Boolean(worktreeId && workspacePermissionIds?.has(worktreeId))
        if (needsConfirmation) {
          this.workerDoneUntilByBot.delete(name)
        }

        const workerDoneUntil = this.workerDoneUntilByBot.get(name) ?? 0
        let finalState: PetState
        if (needsConfirmation) {
          finalState = 'waiting'
        } else if (homeMappedState === 'error') {
          finalState = 'error'
        } else if (homeMappedState === 'thinking') {
          finalState = 'thinking'
        } else if (activeWorkerCount > 0) {
          finalState = 'working'
        } else if (workerDoneUntil > currentNow) {
          finalState = 'done'
        } else {
          if (workerDoneUntil > 0) this.workerDoneUntilByBot.delete(name)
          finalState = 'idle'
        }

        let rawReply = ''
        let rawReplyAt = 0
        if (homeChat && !isSilentBotReply(homeChat.lastSaid)) {
          rawReply = homeChat.lastSaid || ''
          rawReplyAt = homeChat.lastTurn?.at || homeChat.lastActivityAt || matched?.updatedAt || 0
        } else if (!isSilentBotReply(matched?.lastAssistantMessage)) {
          rawReply = matched?.lastAssistantMessage || ''
          rawReplyAt = matched?.updatedAt || 0
        }

        const cleanedCandidate = rawReply
          ? cleanBotReplyForBubble(rawReply, DEFAULT_MAX_REPLY_CHARS)
          : ''
        const prevReply = prev?.lastReply ?? ''
        const prevReplyAt = prev?.lastReplyAt ?? 0

        let lastReply = prevReply
        let lastReplyAt = prevReplyAt
        if (cleanedCandidate) {
          const isOlderTimestamp =
            rawReplyAt > 0 && prevReplyAt > 0 && rawReplyAt < prevReplyAt
          if (!isOlderTimestamp) {
            const replyChanged =
              cleanedCandidate !== prevReply || (prevReplyAt > 0 && rawReplyAt > prevReplyAt)
            lastReply = cleanedCandidate
            lastReplyAt = replyChanged ? (rawReplyAt || currentNow) : (prevReplyAt || rawReplyAt)
            if (!this.initializedBots.has(name)) {
              // Record initial baseline silently so old replies never pop up on start/reload.
              this.initializedBots.add(name)
            } else if (replyChanged) {
              const hash8 = createHash('sha256')
                .update(cleanedCandidate)
                .digest('hex')
                .slice(0, 8)
              const message: BotBubbleMessage = {
                id: `reply:${name}:${lastReplyAt}:${hash8}`,
                kind: 'reply',
                botName: name,
                text: cleanedCandidate,
                fullText: cleanedCandidate,
                timestamp: lastReplyAt,
                workspaceId: worktreeId,
                sessionId,
                requiresAttention: false
              }
              this.unreadReplyByBot.set(name, {
                message,
                expiresAt: currentNow + this.replyTtlMs
              })
            }
          }
        } else if (!this.initializedBots.has(name)) {
          // Baseline observed with no non-silent reply yet.
          this.initializedBots.add(name)
        }

        const updatedAt = Math.max(
          homeChat?.lastTurn?.at ?? 0,
          homeChat?.lastActivityAt ?? 0,
          matched?.updatedAt ?? 0,
          prev?.updatedAt ?? 0
        )

        const confirmationPrompt =
          needsYouCount > 0
            ? needsYouPrompt
            : needsConfirmation
              ? `「${name}」正在等待你的确认，点击气泡前往 Orca 处理 →`
              : ''

        next.push({
          id: row.id || prev?.id || name,
          name,
          agent: row.agent || matched?.agent || prev?.agent || 'antigravity',
          specialty: row.specialty || prev?.specialty || '',
          paused: Boolean(row.paused),
          workspaceId: worktreeId,
          sessionId,
          state: finalState,
          activeWorkerCount,
          needsConfirmation,
          confirmationPrompt,
          needsYouCount,
          needsYouTitle,
          needsYouQuestion,
          needsYouKey,
          lastReply,
          lastReplyAt,
          updatedAt
        })
      }

      next.sort((a, b) => {
        if (a.needsConfirmation !== b.needsConfirmation) {
          return a.needsConfirmation ? -1 : 1
        }
        const pa = STATE_PRIORITY[a.state]
        const pb = STATE_PRIORITY[b.state]
        if (pa !== pb) return pa - pb
        return b.updatedAt - a.updatedAt
      })

      this.bots = next
      return this.getBots()
    })().finally(() => {
      this.inflight = null
      this.inflightPinnedBot = ''
    })

    this.inflight = task
    return task
  }

  dismissUnreadReply(botName: string, messageId?: string): boolean {
    const key = botName.trim()
    if (!key) return false
    const entry = this.unreadReplyByBot.get(key)
    if (!entry) return false
    if (messageId && entry.message.id !== messageId) return false
    this.unreadReplyByBot.delete(key)
    return true
  }

  async focusBotChat(botName: string, sessionId: string): Promise<boolean> {
    const bot = botName.trim()
    const sid = sessionId.trim()
    if (!bot || !sid) return false
    try {
      await this.runCli(['bot', 'chats', 'open', sid, '--bot', bot, '--focus', '--json'])
      return true
    } catch (err) {
      this.log(`bot-monitor focusBotChat failed (bot=${bot}): ${String(err)}`)
      return false
    }
  }

  getUnreadBubbleMessage(bot: BotInfo): BotBubbleMessage | null {
    if (bot.needsConfirmation) {
      const meta = this.needsYouMetaByBot.get(bot.name)
      const confirmId = bot.needsYouKey
        ? `confirm:${bot.name}:${bot.needsYouKey}`
        : `confirm:${bot.name}:${bot.updatedAt || bot.lastReplyAt || 0}`
      const text =
        bot.confirmationPrompt ||
        `「${bot.name}」正在等待你的确认，点击气泡前往 Orca 处理 →`
      return {
        id: confirmId,
        kind: 'confirm',
        botName: bot.name,
        text,
        fullText: bot.confirmationPrompt || bot.lastReply || '',
        timestamp:
          bot.needsYouCount > 0
            ? meta?.updatedAt || bot.updatedAt || this.now()
            : bot.updatedAt || this.now(),
        workspaceId: bot.workspaceId,
        sessionId: (bot.needsYouCount > 0 && meta?.chatId) || bot.sessionId,
        requiresAttention: true
      }
    }
    const unread = this.unreadReplyByBot.get(bot.name)
    if (!unread) return null
    if (unread.expiresAt <= this.now()) {
      this.unreadReplyByBot.delete(bot.name)
      return null
    }
    return {
      ...unread.message,
      workspaceId: bot.workspaceId || unread.message.workspaceId,
      sessionId: bot.sessionId || unread.message.sessionId
    }
  }

  static buildBubbleMessage(bot: BotInfo): BotBubbleMessage | null {
    if (bot.needsConfirmation) {
      const confirmId = bot.needsYouKey
        ? `confirm:${bot.name}:${bot.needsYouKey}`
        : `confirm:${bot.name}:${bot.updatedAt || bot.lastReplyAt || 0}`
      return {
        id: confirmId,
        kind: 'confirm',
        botName: bot.name,
        text:
          bot.confirmationPrompt ||
          `「${bot.name}」正在等待你的确认，点击气泡前往 Orca 处理 →`,
        fullText: bot.confirmationPrompt || bot.lastReply || '',
        timestamp: bot.updatedAt || Date.now(),
        workspaceId: bot.workspaceId,
        sessionId: bot.sessionId,
        requiresAttention: true
      }
    }
    if (bot.lastReply && !isSilentBotReply(bot.lastReply)) {
      const hash8 = createHash('sha256').update(bot.lastReply).digest('hex').slice(0, 8)
      return {
        id: `reply:${bot.name}:${bot.lastReplyAt}:${hash8}`,
        kind: 'reply',
        botName: bot.name,
        text: bot.lastReply,
        fullText: bot.lastReply,
        timestamp: bot.lastReplyAt || bot.updatedAt || Date.now(),
        workspaceId: bot.workspaceId,
        sessionId: bot.sessionId,
        requiresAttention: false
      }
    }
    return null
  }
}

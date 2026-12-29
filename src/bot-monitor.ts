import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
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

export type CliRunner = (args: string[]) => Promise<string>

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
        maxBuffer: 2 * 1024 * 1024,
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
 * Strips markdown syntax, links, code ticks, and excess whitespace so Bot replies read cleanly
 * inside the compact Live2D speech bubble without raw `[label](item:56)` or `**` noise.
 */
export function cleanBotReplyForBubble(raw: string | null | undefined, maxChars = 110): string {
  if (!raw || typeof raw !== 'string') return ''
  let text = raw
    // Convert markdown links `[label](url)` -> `label`
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    // Remove fenced code block markers
    .replace(/```[\s\S]*?```/g, '[代码片段]')
    // Remove inline code backticks & emphasis markers
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2')
    // Strip markdown heading prefixes & leading bullet markers
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    // Collapse whitespace & newlines into crisp single spaces
    .replace(/\s+/g, ' ')
    .trim()

  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
  }
  return text
}

function pickBestAgentForBot(botName: string, agents: RawAgentRow[]): RawAgentRow | null {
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

/**
 * Discovers local Orca Bots via documented `orca bot list --json` and `orca agent list --json`
 * CLI commands (zero extra plugin capabilities required) and tracks each Bot's status,
 * confirmation prompts, and latest cleaned reply message.
 */
export class BotMonitor {
  private readonly runCli: CliRunner
  private readonly log: (message: string) => void
  private bots: BotInfo[] = []
  private inflight: Promise<BotInfo[]> | null = null

  constructor(options: { runCli?: CliRunner; logger?: (message: string) => void } = {}) {
    this.runCli = options.runCli ?? defaultRunCli
    this.log = options.logger ?? (() => {})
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

  async refresh(workspacePermissionIds?: ReadonlySet<string>): Promise<BotInfo[]> {
    if (this.inflight) return this.inflight

    const task = (async () => {
      const [botRes, agentRes] = await Promise.all([
        this.fetchJson<{ ok?: boolean; result?: { bots?: RawBotRow[] } }>(['bot', 'list', '--json']),
        this.fetchJson<{ ok?: boolean; result?: { agents?: RawAgentRow[] } }>(['agent', 'list', '--json'])
      ])

      const rawBots = Array.isArray(botRes?.result?.bots) ? botRes!.result!.bots! : null
      const rawAgents = Array.isArray(agentRes?.result?.agents) ? agentRes!.result!.agents! : []
      if (!rawBots) {
        return this.getBots()
      }

      const prevByName = new Map(this.bots.map((b) => [b.name, b]))
      const next: BotInfo[] = []

      for (const row of rawBots) {
        const name = (row.name || '').trim()
        if (!name) continue
        // Skip remote-only bots on other paired machines without a local workspace.
        if (row.server) continue

        const matched = pickBestAgentForBot(name, rawAgents)
        const prev = prevByName.get(name)
        const rawState = matched?.mainAgentState || matched?.state
        const mappedState: PetState = rawState
          ? StateMapper.fromAgentState(rawState)
          : (prev?.state ?? 'idle')
        const worktreeId = matched?.worktreeId || prev?.workspaceId || ''
        const needsConfirmation =
          mappedState === 'waiting' ||
          Boolean(worktreeId && workspacePermissionIds?.has(worktreeId))
        const finalState: PetState = needsConfirmation ? 'waiting' : mappedState

        const rawReply = matched?.lastAssistantMessage || ''
        const cleanedReply = rawReply
          ? cleanBotReplyForBubble(rawReply, 110)
          : (prev?.lastReply ?? '')
        const updatedAt = matched?.updatedAt ?? prev?.updatedAt ?? 0
        const replyChanged = Boolean(cleanedReply && cleanedReply !== (prev?.lastReply ?? ''))
        const lastReplyAt = replyChanged
          ? (updatedAt || Date.now())
          : (prev?.lastReplyAt ?? (cleanedReply ? updatedAt : 0))

        const confirmationPrompt = needsConfirmation
          ? `「${name}」正在等待你的确认，点击气泡前往 Orca 处理 →`
          : ''

        next.push({
          id: row.id || prev?.id || name,
          name,
          agent: row.agent || matched?.agent || prev?.agent || 'antigravity',
          specialty: row.specialty || prev?.specialty || '',
          paused: Boolean(row.paused),
          workspaceId: worktreeId,
          sessionId: matched?.orcaSessionId || prev?.sessionId || '',
          state: finalState,
          needsConfirmation,
          confirmationPrompt,
          lastReply: cleanedReply,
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
    })

    this.inflight = task
    return task
  }

  static buildBubbleMessage(bot: BotInfo): BotBubbleMessage | null {
    if (bot.needsConfirmation) {
      return {
        id: `confirm:${bot.name}:${bot.updatedAt || bot.lastReplyAt || 0}`,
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
    if (bot.lastReply) {
      const sig = `${bot.name}:${bot.lastReplyAt}:${bot.lastReply.slice(0, 32)}`
      return {
        id: `reply:${sig}`,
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

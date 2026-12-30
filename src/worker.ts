import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  watch,
  writeFileSync,
  type FSWatcher
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { RuntimeBootstrapManager } from './bootstrap-manager'
import { BotMonitor } from './bot-monitor'
import { MacosOverlayManager } from './macos-overlay'
import { readModelAssetChunk } from './model-asset-server'
import './protocol'
import { SessionRegistry, WorkspaceBucket } from './session-registry'
import { ShellProcessManager } from './shell-manager'
import {
  resolveEffectiveDisplayMode,
  STATE_PRIORITY,
  StateMapper,
  UNASSIGNED_WS,
  type BotBubbleMessage,
  type ClickMode,
  type DisplayMode,
  type DownloadStatusSnapshot,
  type EffectiveDisplayMode,
  type MacosDisplayMode,
  type MacosOverlayPrefs,
  type ModelPresetId,
  type PanelPrefs,
  type PetSettings,
  type PetState,
  type PetStateSnapshot,
  type PinConfig,
  type SidebarStatePayload,
  type TargetMode
} from './types'
import { WorkspaceRegistry } from './workspace-registry'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')
const WEB_DIR = join(PLUGIN_ROOT, 'web')
const STORAGE_KEY_PANEL_PREFS = 'panelPrefs'
const STORAGE_KEY_TARGET = 'targetPin'
const STORAGE_KEY_MACOS_OVERLAY = 'macosOverlayPrefs'

function readManifestVersion(): string {
  try {
    const raw = readFileSync(join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {}
  return '0.3.2'
}

class AtomicJsonFile {
  static write(filePath: string, data: unknown): void {
    const payload = JSON.stringify(data)
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const tmpFile = `${filePath}.tmp`
      writeFileSync(tmpFile, payload, 'utf8')
      try {
        renameSync(tmpFile, filePath)
      } catch {
        writeFileSync(filePath, payload, 'utf8')
      }
    } catch {
      // Best-effort local state sync for legacy overlay mode.
    }
  }
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`
}

/**
 * Top-level controller coordinating Orca host events, workspace/session state,
 * plugin settings, zero-network sidebar HTML panel RPC + asset proxy, status bar items,
 * and backward-compatible Windows transparent overlay process management.
 */
class Live2DPetController {
  private readonly orca: OrcaWorkerApi
  private readonly workspaces = new WorkspaceRegistry()
  private readonly sessions = new SessionRegistry()
  private readonly buckets = new Map<string, WorkspaceBucket>()
  private readonly bootstrap: RuntimeBootstrapManager
  private readonly shell: ShellProcessManager
  private readonly macosOverlay: MacosOverlayManager
  private readonly botMonitor: BotMonitor
  private readonly disposables: Disposable[] = []

  private activeWorkspaceId: string | null = null
  private activeWorkspaceName = ''
  private lastPublishedState: PetState = 'idle'
  private visible = true
  private clickMode: ClickMode = 'smart'
  private readonly orcaOnly = true
  private syncSeq = 0

  private bootstrapBadgeLabel = ''
  private bootstrapErrorMsg = ''
  private downloadState: DownloadStatusSnapshot = {
    active: false,
    modelId: '',
    phase: 'idle',
    label: '',
    percent: 0,
    error: ''
  }
  private lastProgressPostAt = 0

  private targetMode: TargetMode = 'workspace'
  private pinnedSessionId = ''
  private pinnedBotName = ''
  private lastRefreshNonce = 0
  private lastPinRaw = ''
  private pinWatcher: FSWatcher | null = null
  private pinPollTimer: ReturnType<typeof setInterval> | null = null
  private botPollTimer: ReturnType<typeof setTimeout> | null = null
  private botRefreshDebounce: ReturnType<typeof setTimeout> | null = null
  private botPollDisposed = false
  private workspacePermissionIds = new Set<string>()
  private lastBotSnapshotSig = ''

  private settings: PetSettings = StateMapper.normalizeSettings(null)
  private panelPrefs: PanelPrefs = StateMapper.normalizePanelPrefs(null)
  private macosPrefs: MacosOverlayPrefs = StateMapper.normalizeMacosOverlayPrefs(null)
  private settingsWriteDepth = 0
  private macosLaunchTask: Promise<void> | null = null

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
    this.bootstrap = new RuntimeBootstrapManager(PLUGIN_ROOT, readManifestVersion(), (msg) =>
      this.orca.log(msg)
    )
    this.shell = new ShellProcessManager(this.bootstrap, (msg) => this.orca.log(msg))
    this.macosOverlay = new MacosOverlayManager(this.bootstrap, (msg) => this.orca.log(msg))
    this.botMonitor = new BotMonitor({ logger: (msg) => this.orca.log(msg) })
  }

  private isMacosDesktopMode(mode: EffectiveDisplayMode): mode is MacosDisplayMode {
    return mode === 'desktop-all' || mode === 'desktop-orca'
  }

  private persistMacosPrefs(): void {
    if (this.canUseCapability('storage:own')) {
      void this.orca.storage
        .set(STORAGE_KEY_MACOS_OVERLAY, { ...this.macosPrefs })
        .catch(() => {})
    }
  }

  private getEffectiveDisplayMode(): EffectiveDisplayMode {
    return resolveEffectiveDisplayMode(this.settings.displayMode, process.platform)
  }

  private canUseCapability(kind: string): boolean {
    return this.orca.grantedCapabilities.includes(kind)
  }

  private getBucket(wsId: string): WorkspaceBucket {
    let bucket = this.buckets.get(wsId)
    if (!bucket) {
      bucket = new WorkspaceBucket(wsId)
      this.buckets.set(wsId, bucket)
    }
    return bucket
  }

  private computeWorkspaceState(wsId: string | null): PetState {
    if (!wsId) return 'idle'
    return this.buckets.get(wsId)?.computeAggregateState() ?? 'idle'
  }

  private savePinConfig(mode: TargetMode, sessionId: string, botName = ''): void {
    AtomicJsonFile.write(this.bootstrap.pinFile, {
      mode,
      session_id: sessionId,
      bot_name: botName,
      refresh_nonce: this.lastRefreshNonce
    })
    if (this.canUseCapability('storage:own')) {
      void this.orca.storage
        .set(STORAGE_KEY_TARGET, { mode, sessionId, botName })
        .catch(() => {})
    }
  }

  private clearPinnedIfRemoved(removedIds: readonly string[]): void {
    if (this.targetMode === 'session' && removedIds.includes(this.pinnedSessionId)) {
      this.targetMode = 'workspace'
      this.pinnedSessionId = ''
      this.savePinConfig('workspace', '')
    }
  }

  private resolveTargetDisplay(): {
    state: PetState
    agent: string
    wsId: string | null
    wsName: string
    targetKey: string
    displayLabel: string
    activeWorkerCount: number
    needsConfirmation: boolean
    needsYouCount: number
    confirmKey: string
    confirmationPrompt: string
    botMessage: BotBubbleMessage | null
  } {
    const wsId = this.activeWorkspaceId
    if (this.targetMode === 'bot' && this.pinnedBotName) {
      const bot = this.botMonitor.findByName(this.pinnedBotName)
      const botWsId = bot?.workspaceId || null
      const liveWsState = botWsId ? this.computeWorkspaceState(botWsId) : 'idle'
      const botCliState = bot?.state ?? 'idle'
      const mergedState =
        liveWsState !== 'idle' && STATE_PRIORITY[liveWsState] >= STATE_PRIORITY[botCliState]
          ? liveWsState
          : botCliState
      const activeWorkerCount = bot?.activeWorkerCount ?? 0
      const needsYouCount = bot?.needsYouCount ?? 0
      const needsConfirmation =
        needsYouCount > 0 ||
        mergedState === 'waiting' ||
        Boolean(bot?.needsConfirmation) ||
        Boolean(botWsId && this.workspacePermissionIds.has(botWsId))
      const finalState: PetState = needsConfirmation ? 'waiting' : mergedState
      const confirmationPrompt = needsConfirmation
        ? bot?.confirmationPrompt ||
          `「${this.pinnedBotName}」正在等待你的确认，点击气泡前往 Orca 处理 →`
        : ''
      const botMessage: BotBubbleMessage | null = bot
        ? this.botMonitor.getUnreadBubbleMessage({
            ...bot,
            state: finalState,
            needsConfirmation,
            needsYouCount,
            confirmationPrompt
          })
        : needsConfirmation
          ? {
              id: `confirm:${this.pinnedBotName}:${Date.now()}`,
              kind: 'confirm',
              botName: this.pinnedBotName,
              text: confirmationPrompt,
              fullText: confirmationPrompt,
              timestamp: Date.now(),
              workspaceId: botWsId ?? '',
              sessionId: '',
              requiresAttention: true
            }
          : null
      const confirmKey = botMessage?.kind === 'confirm' ? botMessage.id : ''
      const displayLabel = `🤖 ${this.pinnedBotName}`
      return {
        state: finalState,
        agent: this.pinnedBotName,
        wsId: botWsId,
        wsName: this.pinnedBotName,
        targetKey: `bot:${this.pinnedBotName}`,
        displayLabel,
        activeWorkerCount,
        needsConfirmation,
        needsYouCount,
        confirmKey,
        confirmationPrompt,
        botMessage
      }
    }

    if (this.targetMode === 'session' && this.pinnedSessionId) {
      const rec = this.sessions.get(this.pinnedSessionId)
      if (rec) {
        const shortTitle = (rec.title || rec.id.slice(0, 8)).slice(0, 18)
        const prefix = rec.agent ? `${rec.agent}: ` : ''
        const displayLabel = `${prefix}${shortTitle}`
        const needsConfirmation = rec.state === 'waiting'
        const confirmationPrompt = needsConfirmation
          ? `「${displayLabel}」正在等待你的确认，点击气泡前往 Orca 处理 →`
          : ''
        const botMessage: BotBubbleMessage | null = needsConfirmation
          ? {
              id: `confirm:session:${rec.id}:${rec.updatedAt}`,
              kind: 'confirm',
              botName: displayLabel,
              text: confirmationPrompt,
              fullText: confirmationPrompt,
              timestamp: rec.updatedAt || Date.now(),
              workspaceId: rec.workspaceId,
              sessionId: rec.id,
              requiresAttention: true
            }
          : null
        return {
          state: rec.state,
          agent: displayLabel,
          wsId: rec.workspaceId,
          wsName: rec.workspaceName || this.activeWorkspaceName,
          targetKey: `session:${rec.id}`,
          displayLabel,
          activeWorkerCount: 0,
          needsConfirmation,
          needsYouCount: 0,
          confirmKey: botMessage?.kind === 'confirm' ? botMessage.id : '',
          confirmationPrompt,
          botMessage
        }
      }
    }
    const state = this.computeWorkspaceState(wsId)
    const label = this.activeWorkspaceName || ''
    const needsConfirmation = state === 'waiting'
    const matchedBot = wsId ? this.botMonitor.findByWorkspaceId(wsId) : undefined
    const confirmName = matchedBot?.name || label || '当前工作区'
    const confirmationPrompt = needsConfirmation
      ? `「${confirmName}」正在等待你的确认，点击气泡前往 Orca 处理 →`
      : ''
    const botMessage: BotBubbleMessage | null = needsConfirmation
      ? {
          id: `confirm:ws:${wsId ?? ''}:${Math.floor(Date.now() / 5000)}`,
          kind: 'confirm',
          botName: confirmName,
          text: confirmationPrompt,
          fullText: confirmationPrompt,
          timestamp: Date.now(),
          workspaceId: wsId ?? '',
          sessionId: matchedBot?.sessionId ?? '',
          requiresAttention: true
        }
      : null
    return {
      state,
      agent: label,
      wsId,
      wsName: label,
      targetKey: `workspace:${wsId ?? ''}`,
      displayLabel: label,
      activeWorkerCount: 0,
      needsConfirmation,
      needsYouCount: 0,
      confirmKey: botMessage?.kind === 'confirm' ? botMessage.id : '',
      confirmationPrompt,
      botMessage
    }
  }

  private buildSidebarStatePayload(): SidebarStatePayload {
    const target = this.resolveTargetDisplay()
    const modelSource = this.bootstrap.resolveSidebarModelSource(this.settings)
    return {
      state: target.state,
      agent: target.agent,
      workspace_id: target.wsId ?? '',
      workspace_name: target.wsName,
      target_mode: this.targetMode,
      pinned_session_id: this.pinnedSessionId,
      pinned_bot_name: this.pinnedBotName,
      target_key: target.targetKey,
      display_label: target.displayLabel,
      model_id: modelSource.modelId,
      model_url: modelSource.modelUrl,
      model_needs_download: modelSource.needsDownload,
      model_error: modelSource.error,
      effective_display_mode: this.getEffectiveDisplayMode(),
      platform: process.platform,
      data_root: this.bootstrap.dataRoot,
      sessions: this.sessions.buildOrderedList(this.activeWorkspaceId, this.activeWorkspaceName),
      bots: this.botMonitor.getBots(),
      active_worker_count: target.activeWorkerCount,
      needs_confirmation: target.needsConfirmation,
      needs_confirm: target.needsConfirmation,
      needs_you_count: target.needsYouCount,
      confirm_key: target.confirmKey,
      confirmation_prompt: target.confirmationPrompt,
      bot_message: target.botMessage,
      settings: this.settings,
      panel_prefs: this.panelPrefs,
      catalog: this.bootstrap.listModelCatalog(),
      download: { ...this.downloadState },
      overlay_status: this.macosOverlay.getCachedStatus(),
      updatedAt: Date.now()
    }
  }

  private pushStateToMacosOverlay(): void {
    if (!this.macosOverlay.isRunning()) return
    const target = this.resolveTargetDisplay()
    const resolved = this.bootstrap.resolveMacosOverlayModelSource(this.settings)
    this.macosOverlay.pushState({
      state: target.state,
      agent: target.agent,
      displayLabel: target.displayLabel,
      targetMode: this.targetMode,
      pinnedBotName: this.pinnedBotName,
      bots: this.botMonitor.getBots().map((b) => ({
        name: b.name,
        state: b.state,
        activeWorkerCount: b.activeWorkerCount,
        needsConfirmation: b.needsConfirmation,
        needsYouCount: b.needsYouCount,
        workspaceId: b.workspaceId,
        sessionId: b.sessionId
      })),
      activeWorkerCount: target.activeWorkerCount,
      needsConfirmation: target.needsConfirmation,
      needsConfirm: target.needsConfirmation,
      needsYouCount: target.needsYouCount,
      confirmKey: target.confirmKey,
      confirmationPrompt: target.confirmationPrompt,
      botMessage: target.botMessage,
      modelId: resolved.modelId,
      modelUrl: resolved.modelUrl,
      customModelDir: resolved.customModelDir,
      settings: this.settings,
      catalog: this.bootstrap.listModelCatalog()
    })
  }

  private postToPanels(event: 'pet.state' | 'pet.downloadProgress', payload: SidebarStatePayload | DownloadStatusSnapshot): void {
    try {
      if (event === 'pet.state') {
        this.orca.panels.post('pet.state', payload as SidebarStatePayload)
      } else {
        this.orca.panels.post('pet.downloadProgress', payload as DownloadStatusSnapshot)
      }
    } catch {
      // Ignore closed panels or shutdown races.
    }
  }

  private writeStateSnapshot(
    state: PetState,
    agent: string,
    wsId: string | null,
    wsName: string,
    targetKey: string,
    displayLabel: string
  ): void {
    this.lastPublishedState = state
    if (this.getEffectiveDisplayMode() !== 'overlay') return
    const modelSource = this.bootstrap.resolveModelSource(this.settings)
    const snapshot: PetStateSnapshot = {
      state,
      agent,
      workspace_id: wsId ?? '',
      workspace_name: wsName,
      target_mode: this.targetMode,
      pinned_session_id: this.pinnedSessionId,
      target_key: targetKey,
      display_label: displayLabel,
      model_id: modelSource.modelId,
      model_url: modelSource.modelUrl,
      custom_model_dir: modelSource.customModelDir,
      sessions: this.sessions.buildOrderedList(this.activeWorkspaceId, this.activeWorkspaceName),
      settings: this.settings,
      click_mode: this.clickMode,
      orca_only: this.orcaOnly,
      visible: this.visible,
      updatedAt: Date.now()
    }
    AtomicJsonFile.write(this.bootstrap.stateFile, snapshot)
  }

  private modelShortName(modelId: ModelPresetId): string {
    const entry = this.bootstrap.listModelCatalog().find((c) => c.id === modelId)
    return entry?.shortName ?? modelId
  }

  private async updateStatusBar(): Promise<void> {
    try {
      if (this.downloadState.active || this.bootstrap.isBusy()) {
        const label = this.downloadState.label || this.bootstrapBadgeLabel || '...'
        const short = this.downloadState.modelId
          ? this.modelShortName(this.downloadState.modelId as ModelPresetId)
          : '资源'
        await this.orca.host.call('statusBar.update', {
          id: 'pet-toggle',
          icon: 'download',
          text: truncateText(`Live2D: ${short} ${label}`, 64),
          tooltip: truncateText('正在经可信 Worker 下载并校验模型资源到本机缓存目录...', 256),
          tone: 'accent',
          visible: true
        })
        return
      }

      const mode = this.getEffectiveDisplayMode()
      if (this.isMacosDesktopMode(mode)) {
        const resolved = this.bootstrap.resolveMacosOverlayModelSource(this.settings)
        const short = this.modelShortName(resolved.modelId)
        const modeTag = mode === 'desktop-all' ? '全桌面' : '仅Orca'
        const statusInfo = this.macosOverlay.getCachedStatus()
        const statusText = statusInfo.building
          ? `Live2D · 编译悬浮壳…`
          : resolved.needsDownload
            ? `Live2D · ${modeTag} · ${short} (待下载)`
            : `Live2D · ${modeTag} · ${short}`
        const tooltip = statusInfo.error
          ? `macOS 桌面悬浮壳异常：${statusInfo.error}（点击切换模式或重试）`
          : `macOS 透明悬浮 (${modeTag}) · 模型：${short} · 状态：${this.lastPublishedState}（点击切换模式：全桌面 / 仅Orca / 侧栏）`
        await this.orca.host.call('statusBar.update', {
          id: 'pet-toggle',
          icon: statusInfo.building ? 'hammer' : resolved.needsDownload ? 'download' : 'bot',
          text: truncateText(statusText, 64),
          tooltip: truncateText(tooltip, 256),
          tone: statusInfo.error
            ? 'danger'
            : resolved.needsDownload
              ? 'warning'
              : this.lastPublishedState === 'waiting'
                ? 'warning'
                : this.lastPublishedState === 'error'
                  ? 'danger'
                  : this.lastPublishedState === 'thinking' || this.lastPublishedState === 'working'
                    ? 'accent'
                    : this.lastPublishedState === 'done'
                      ? 'success'
                      : 'neutral',
          visible: true
        })
        return
      }

      if (mode === 'sidebar') {
        const sidebarModel = this.bootstrap.resolveSidebarModelSource(this.settings)
        const short = this.modelShortName(sidebarModel.modelId)
        const scope =
          this.targetMode === 'session'
            ? '锁定会话'
            : this.activeWorkspaceName || '未聚焦工作区'
        const statusText = sidebarModel.needsDownload
          ? `Live2D · ${short} (待下载)`
          : `Live2D · 侧栏 · ${short}`
        const tooltip = sidebarModel.needsDownload
          ? `模型「${short}」尚未缓存到本地；点击右侧栏即可自动下载并离线渲染`
          : `右侧栏看板娘 · 模型：${short} · 跟随：${scope} · 状态：${this.lastPublishedState}（点击底部状态栏可一键切换桌面悬浮模式）`
        await this.orca.host.call('statusBar.update', {
          id: 'pet-toggle',
          icon: sidebarModel.needsDownload ? 'download' : 'bot',
          text: truncateText(statusText, 64),
          tooltip: truncateText(tooltip, 256),
          tone: sidebarModel.error
            ? 'danger'
            : sidebarModel.needsDownload
              ? 'warning'
              : this.lastPublishedState === 'waiting'
                ? 'warning'
                : this.lastPublishedState === 'error'
                  ? 'danger'
                  : this.lastPublishedState === 'thinking' || this.lastPublishedState === 'working'
                    ? 'accent'
                    : this.lastPublishedState === 'done'
                      ? 'success'
                      : 'neutral',
          visible: true
        })
        return
      }

      // Backward-compatible Windows transparent overlay mode status bar
      if (!this.bootstrap.isShellReady()) {
        await this.orca.host.call('statusBar.update', {
          id: 'pet-toggle',
          icon: 'download',
          text: this.bootstrapErrorMsg
            ? 'Live2D: 外壳安装失败（点击重试）'
            : 'Live2D: 点击一键安装悬浮窗',
          tooltip: truncateText(
            this.bootstrapErrorMsg
              ? `上次初始化失败：${this.bootstrapErrorMsg}（点击重试，或在设置页配置镜像前缀）`
              : 'Windows 悬浮窗模式：运行命令「Download / Repair Windows Overlay Shell」安装校验约 1 MB 外壳；也可切回 sidebar 模式免外壳使用',
            256
          ),
          tone: this.bootstrapErrorMsg ? 'danger' : 'warning',
          visible: true
        })
        return
      }

      const modelSource = this.bootstrap.resolveModelSource(this.settings)
      if (modelSource.needsDownload) {
        const pack = RuntimeBootstrapManager.getDownloadablePack(this.settings.modelPreset)
        await this.orca.host.call('statusBar.update', {
          id: 'pet-toggle',
          icon: 'download',
          text: truncateText(
            this.bootstrapErrorMsg
              ? `Live2D: ${pack?.id ?? '模型'} 下载失败（重试）`
              : `Live2D: 待下载 ${pack?.id ?? ''}`,
            64
          ),
          tooltip: truncateText(
            this.bootstrapErrorMsg
              ? `上次模型部署失败：${this.bootstrapErrorMsg}`
              : `请运行命令下载并部署 ${pack?.displayName ?? this.settings.modelPreset}`,
            256
          ),
          tone: this.bootstrapErrorMsg ? 'danger' : 'warning',
          visible: true
        })
        return
      }

      const modeLabel = !this.visible
        ? 'off'
        : this.clickMode === 'smart'
          ? '智能穿透'
          : this.clickMode === 'always'
            ? '全穿透'
            : '拖动'
      const pinned =
        this.targetMode === 'session' ? this.sessions.get(this.pinnedSessionId) : undefined
      const scopeTag = pinned
        ? ` [${pinned.agent || '会话'}:${(pinned.title || pinned.id).slice(0, 12)}]`
        : this.activeWorkspaceName
          ? ` [${this.activeWorkspaceName}]`
          : ''
      await this.orca.host.call('statusBar.update', {
        id: 'pet-toggle',
        icon: 'bot',
        text: truncateText(
          this.visible ? `Live2D: ${this.lastPublishedState}${scopeTag} (${modeLabel})` : 'Live2D: off',
          64
        ),
        tooltip: truncateText(
          this.visible
            ? `${pinned ? `已固定会话：${pinned.title || pinned.id}` : `跟随工作区：${this.activeWorkspaceName || '未聚焦'}`} · 模型：${modelSource.modelId}`
            : 'Live2D 悬浮窗已隐藏',
          256
        ),
        tone:
          this.lastPublishedState === 'waiting'
            ? 'warning'
            : this.lastPublishedState === 'error'
              ? 'danger'
              : this.lastPublishedState === 'thinking'
                ? 'accent'
                : this.lastPublishedState === 'done'
                  ? 'success'
                  : 'neutral',
        visible: true
      })
    } catch {
      // Ignore shutdown errors.
    }
  }

  publishCurrentState(): SidebarStatePayload {
    const target = this.resolveTargetDisplay()
    this.writeStateSnapshot(
      target.state,
      target.agent,
      target.wsId,
      target.wsName,
      target.targetKey,
      target.displayLabel
    )
    const payload = this.buildSidebarStatePayload()
    this.postToPanels('pet.state', payload)
    this.pushStateToMacosOverlay()
    void this.updateStatusBar()
    return payload
  }

  private scheduleBucketDoneRelease(wsId: string, bucket: WorkspaceBucket): void {
    bucket.scheduleDoneRelease(() => {
      const pinnedBot =
        this.targetMode === 'bot' && this.pinnedBotName
          ? this.botMonitor.findByName(this.pinnedBotName)
          : undefined
      if (
        this.activeWorkspaceId === wsId ||
        this.targetMode === 'session' ||
        (pinnedBot && pinnedBot.workspaceId === wsId)
      ) {
        this.publishCurrentState()
      }
    })
  }

  async syncFocusedWorkspace(rawWsId: string | null, rawWsName: string): Promise<void> {
    const mySeq = ++this.syncSeq
    if (rawWsId && !this.workspaces.isKnown(rawWsId)) {
      await this.seedWorkspaceMetadata()
    }
    const canonicalWsId = this.workspaces.resolveCanonicalId(rawWsId, rawWsName)
    if (mySeq !== this.syncSeq) return

    this.activeWorkspaceId = canonicalWsId
    this.activeWorkspaceName = rawWsName || this.workspaces.getName(canonicalWsId)
    if (!canonicalWsId) {
      if (this.targetMode !== 'bot') {
        this.publishCurrentState()
      }
      return
    }
    if (this.activeWorkspaceName) {
      this.workspaces.recordObservedName(canonicalWsId, this.activeWorkspaceName)
    }

    const bucket = this.getBucket(canonicalWsId)
    const hadUnread = bucket.unreadDone
    bucket.unreadDone = false

    try {
      let listed: Awaited<ReturnType<typeof this.orca.host.call<'agents.list'>>>
      try {
        listed = await this.orca.host.call('agents.list', { workspaceId: canonicalWsId })
      } catch (err) {
        if (this.activeWorkspaceId === canonicalWsId) {
          listed = await this.orca.host.call('agents.list', undefined)
        } else {
          throw err
        }
      }
      if (mySeq !== this.syncSeq || this.activeWorkspaceId !== canonicalWsId) return

      const liveKeys = new Set<string>()
      let hasWorkingOrWaiting = false
      for (const a of listed.agents) {
        const key =
          a.terminalId || a.sessionId || a.title || `${a.agent ?? 'agent'}:${liveKeys.size}`
        liveKeys.add(key)
        const mapped = StateMapper.fromAgentState(a.state)
        const prev = this.sessions.get(key)
        const preservedState: PetState =
          mapped === 'done' && prev?.state === 'error' ? 'error' : mapped
        this.sessions.upsert({
          id: key,
          workspaceId: canonicalWsId,
          workspaceName: this.activeWorkspaceName || this.workspaces.getName(canonicalWsId),
          agent: a.agent ?? prev?.agent ?? '',
          title: this.sessions.resolveTitle(key, a.title || a.task?.title, prev?.title),
          state: preservedState,
          updatedAt: a.stateStartedAt || prev?.updatedAt || Date.now()
        })
        if (mapped === 'thinking' || mapped === 'waiting') hasWorkingOrWaiting = true
        if (mapped !== 'done') {
          bucket.setPane(key, mapped)
        } else if (hadUnread || bucket.holdingDone) {
          bucket.setPane(key, 'done')
        } else if (bucket.getPane(key) !== 'error') {
          bucket.deletePane(key)
        }
      }

      const removed = this.sessions.pruneClosedForWorkspace(canonicalWsId, liveKeys)
      this.clearPinnedIfRemoved(removed)

      for (const existingKey of bucket.paneKeys()) {
        if (!liveKeys.has(existingKey) && bucket.getPane(existingKey) !== 'error') {
          bucket.deletePane(existingKey)
        }
      }
      if (!hasWorkingOrWaiting && hadUnread) {
        this.scheduleBucketDoneRelease(canonicalWsId, bucket)
      }
    } catch {
      // Retain tracked bucket entries if query transiently fails.
    }

    if (mySeq !== this.syncSeq || this.activeWorkspaceId !== canonicalWsId) return

    if (!hadUnread && this.computeWorkspaceState(canonicalWsId) === 'idle') {
      try {
        const wsList = await this.orca.host.call('workspace.list', { includeStatus: true })
        for (const w of wsList.workspaces) this.workspaces.registerListRow(w)
        if (mySeq !== this.syncSeq || this.activeWorkspaceId !== canonicalWsId) return
        const row = wsList.workspaces.find((w) => w.id === canonicalWsId)
        if (row?.status?.state === 'done' && row.status.unread) {
          this.scheduleBucketDoneRelease(canonicalWsId, bucket)
        } else if (row?.status?.state === 'permission') {
          bucket.setPane('__ws_status__', 'waiting')
        } else if (row?.status?.state === 'working') {
          bucket.setPane('__ws_status__', 'thinking')
        }
      } catch {
        // Optional enrichment only.
      }
    }

    if (mySeq !== this.syncSeq || this.activeWorkspaceId !== canonicalWsId) return
    if (this.targetMode !== 'bot') {
      this.publishCurrentState()
    }
  }

  handleAgentStatusChanged(payload: {
    workspaceId: string | null
    workspaceListId?: string
    paneKey: string
    terminalId?: string
    sessionId?: string
    title?: string
    state: 'working' | 'blocked' | 'waiting' | 'done'
    mainAgent?: {
      state: 'working' | 'blocked' | 'waiting' | 'done'
      outcome?: string
    }
  }): void {
    const wsId =
      this.workspaces.resolveFromPair(payload.workspaceListId, payload.workspaceId) ?? UNASSIGNED_WS
    const bucket = this.getBucket(wsId)
    const paneId = payload.terminalId || payload.sessionId || payload.paneKey
    bucket.deletePane('__ws_status__')
    if (payload.paneKey !== paneId) {
      bucket.deletePane(payload.paneKey)
      this.sessions.delete(payload.paneKey)
    }

    const rawState = payload.mainAgent?.state ?? payload.state
    const mapped = StateMapper.fromAgentState(rawState, payload.mainAgent?.outcome)

    const prevRec = this.sessions.get(paneId)
    const wsName =
      (wsId === this.activeWorkspaceId ? this.activeWorkspaceName : '') ||
      this.workspaces.getName(wsId) ||
      prevRec?.workspaceName ||
      ''
    this.sessions.upsert({
      id: paneId,
      workspaceId: wsId,
      workspaceName: wsName,
      agent: prevRec?.agent ?? '',
      title: this.sessions.resolveTitle(paneId, payload.title, prevRec?.title),
      state: mapped,
      updatedAt: Date.now()
    })

    const pinnedBot =
      this.targetMode === 'bot' && this.pinnedBotName
        ? this.botMonitor.findByName(this.pinnedBotName)
        : undefined
    const isTargetBotEvent = Boolean(
      this.targetMode === 'bot' &&
        pinnedBot &&
        ((pinnedBot.workspaceId && pinnedBot.workspaceId === wsId) ||
          (pinnedBot.sessionId &&
            (pinnedBot.sessionId === payload.sessionId || pinnedBot.sessionId === paneId)))
    )

    if (mapped === 'thinking' || mapped === 'waiting') {
      bucket.clearTimer()
      bucket.holdingDone = false
      bucket.unreadDone = false
      bucket.setPane(paneId, mapped)
    } else if (mapped === 'error') {
      bucket.clearTimer()
      bucket.holdingDone = false
      bucket.setPane(paneId, 'error')
    } else if (mapped === 'done') {
      bucket.setPane(paneId, 'done')
      if (wsId === this.activeWorkspaceId || isTargetBotEvent) {
        this.scheduleBucketDoneRelease(wsId, bucket)
      } else {
        bucket.unreadDone = true
      }
    } else {
      bucket.deletePane(paneId)
    }

    if (this.targetMode === 'bot') {
      if (!isTargetBotEvent) {
        return
      }
      this.publishCurrentState()
      if (mapped === 'done' || mapped === 'waiting' || mapped === 'thinking') {
        this.scheduleBotRefreshSoon(mapped === 'done' ? 250 : 350)
      }
      return
    }

    if (
      this.targetMode === 'session' ||
      wsId === this.activeWorkspaceId ||
      (this.activeWorkspaceId === null && wsId === UNASSIGNED_WS)
    ) {
      this.publishCurrentState()
      if (mapped === 'done' || mapped === 'waiting') {
        this.scheduleBotRefreshSoon(350)
      }
    }
  }

  private scheduleBotRefreshSoon(delayMs = 350): void {
    if (this.botRefreshDebounce) clearTimeout(this.botRefreshDebounce)
    this.botRefreshDebounce = setTimeout(() => {
      this.botRefreshDebounce = null
      void this.refreshBotsAndPublishIfChanged()
    }, delayMs)
    if (typeof this.botRefreshDebounce.unref === 'function') {
      this.botRefreshDebounce.unref()
    }
  }

  private async refreshWorkspacePermissionIds(): Promise<void> {
    try {
      const wsList = await this.orca.host.call('workspace.list', { includeStatus: true })
      const permIds = new Set<string>()
      for (const w of wsList.workspaces) {
        this.workspaces.registerListRow(w)
        if (w.status?.state === 'permission') {
          permIds.add(w.id)
        }
      }
      this.workspacePermissionIds = permIds
    } catch {
      // Keep last known permission set if workspace.list transiently fails.
    }
  }

  private async refreshBotsAndPublishIfChanged(forcePublish = false): Promise<void> {
    await this.refreshWorkspacePermissionIds()
    const pinnedBotName = this.targetMode === 'bot' ? this.pinnedBotName : ''
    const bots = await this.botMonitor.refresh({
      workspacePermissionIds: this.workspacePermissionIds,
      pinnedBotName
    })
    const activeBot = pinnedBotName ? this.botMonitor.findByName(pinnedBotName) : undefined
    const unreadId = activeBot
      ? this.botMonitor.getUnreadBubbleMessage(activeBot)?.id ?? ''
      : ''
    const sig = [
      ...bots.map(
        (b) =>
          `${b.name}:${b.workspaceId}:${b.sessionId}:${b.state}:${b.activeWorkerCount}:${b.needsConfirmation ? 1 : 0}:${b.needsYouCount}:${b.needsYouKey}:${b.lastReplyAt}:${b.lastReply.slice(0, 24)}`
      ),
      `unread:${unreadId}`
    ].join('|')
    if (forcePublish || sig !== this.lastBotSnapshotSig) {
      this.lastBotSnapshotSig = sig
      this.publishCurrentState()
    }
  }

  private shouldPollBots(): boolean {
    return (
      this.targetMode === 'bot' ||
      (this.isMacosDesktopMode(this.getEffectiveDisplayMode()) && this.macosOverlay.isRunning())
    )
  }

  private scheduleNextBotPoll(): void {
    if (this.botPollTimer) {
      clearTimeout(this.botPollTimer)
      this.botPollTimer = null
    }
    if (this.botPollDisposed || !this.shouldPollBots()) {
      return
    }
    const intervalMs = this.targetMode === 'bot' ? 1800 : 3500
    this.botPollTimer = setTimeout(() => {
      this.botPollTimer = null
      void this.refreshBotsAndPublishIfChanged().finally(() => {
        this.scheduleNextBotPoll()
      })
    }, intervalMs)
    if (typeof this.botPollTimer.unref === 'function') {
      this.botPollTimer.unref()
    }
  }

  private ensureBotPolling(): void {
    const shouldPoll = this.shouldPollBots()
    if (shouldPoll && !this.botPollTimer && !this.botPollDisposed) {
      this.scheduleNextBotPoll()
    } else if (!shouldPoll && this.botPollTimer) {
      clearTimeout(this.botPollTimer)
      this.botPollTimer = null
    }
  }

  private reconcileCanonicalWorkspaces(): void {
    if (this.activeWorkspaceId) {
      const canonicalActive = this.workspaces.resolveCanonicalId(
        this.activeWorkspaceId,
        this.activeWorkspaceName
      )
      if (canonicalActive && canonicalActive !== this.activeWorkspaceId) {
        this.activeWorkspaceId = canonicalActive
      }
      if (!this.activeWorkspaceName && this.activeWorkspaceId) {
        this.activeWorkspaceName = this.workspaces.getName(this.activeWorkspaceId)
      }
    }

    for (const [oldId, bucket] of [...this.buckets.entries()]) {
      if (oldId === UNASSIGNED_WS) continue
      const canonical = this.workspaces.resolveCanonicalId(oldId)
      if (canonical && canonical !== oldId) {
        const target = this.getBucket(canonical)
        target.mergeFrom(bucket, () => {
          if (this.activeWorkspaceId === canonical || this.targetMode === 'session') {
            this.publishCurrentState()
          }
        })
        this.buckets.delete(oldId)
      }
    }

    this.sessions.reconcileWorkspaces((wsId, wsName) => {
      if (!wsId || wsId === UNASSIGNED_WS) return { id: wsId, name: wsName }
      const canonical = this.workspaces.resolveCanonicalId(wsId, wsName) ?? wsId
      const resolvedName = wsName || this.workspaces.getName(canonical)
      return { id: canonical, name: resolvedName }
    })
  }

  private async seedWorkspaceMetadata(): Promise<void> {
    try {
      const wsList = await this.orca.host.call('workspace.list', { includeStatus: true })
      const permIds = new Set<string>()
      for (const w of wsList.workspaces) {
        this.workspaces.registerListRow(w)
        if (!w.status) continue
        const bucket = this.getBucket(w.id)
        if (w.status.state === 'done' && w.status.unread) bucket.unreadDone = true
        else if (w.status.state === 'permission') {
          bucket.setPane('__ws_status__', 'waiting')
          permIds.add(w.id)
        } else if (w.status.state === 'working') bucket.setPane('__ws_status__', 'thinking')
      }
      this.workspacePermissionIds = permIds
      this.reconcileCanonicalWorkspaces()
    } catch {
      // Non-fatal.
    }
  }

  private async refreshAllWorkspaceSessions(): Promise<void> {
    try {
      // Only call agent.listSessions when history:read is explicitly granted (avoids capability_denied).
      if (this.canUseCapability('history:read') && this.orca.host.has('agent.listSessions')) {
        const hist = await this.orca.host.call('agent.listSessions', { limit: 100 })
        for (const item of hist.sessions) {
          this.sessions.recordHistoryTitle(item.sessionId, item.title)
        }
      }
    } catch {
      // Optional title enrichment only.
    }

    try {
      const wsList = await this.orca.host.call('workspace.list', { includeStatus: true })
      for (const w of wsList.workspaces) {
        this.workspaces.registerListRow(w)
      }
      this.reconcileCanonicalWorkspaces()
      const prioritized = [...wsList.workspaces].sort((a, b) => {
        const aActive = a.status && a.status.state !== 'inactive' ? 0 : 1
        const bActive = b.status && b.status.state !== 'inactive' ? 0 : 1
        return aActive - bActive
      })
      for (const w of prioritized.slice(0, 20)) {
        try {
          const listed = await this.orca.host.call('agents.list', { workspaceId: w.id })
          const liveIds = new Set<string>()
          for (const a of listed.agents) {
            const key =
              a.terminalId || a.sessionId || a.title || `${a.agent ?? 'agent'}:${liveIds.size}`
            liveIds.add(key)
            const mapped = StateMapper.fromAgentState(a.state)
            const prev = this.sessions.get(key)
            this.sessions.upsert({
              id: key,
              workspaceId: w.id,
              workspaceName: w.name,
              agent: a.agent ?? prev?.agent ?? '',
              title: this.sessions.resolveTitle(key, a.title || a.task?.title, prev?.title),
              state: mapped === 'done' && prev?.state === 'error' ? 'error' : mapped,
              updatedAt: a.stateStartedAt || prev?.updatedAt || Date.now()
            })
          }
          const removed = this.sessions.pruneClosedForWorkspace(w.id, liveIds)
          this.clearPinnedIfRemoved(removed)
        } catch {
          // Ignore workspaces without accessible agent lists.
        }
      }
    } catch {
      // Non-fatal.
    }
  }

  private applyPinFile(): void {
    const pinFile = this.bootstrap.pinFile
    if (!existsSync(pinFile)) return
    let raw = ''
    try {
      raw = readFileSync(pinFile, 'utf8')
    } catch {
      return
    }
    if (!raw.trim() || raw === this.lastPinRaw) return
    try {
      const parsed = JSON.parse(raw) as PinConfig
      this.lastPinRaw = raw
      const nextMode: TargetMode =
        parsed.mode === 'session' && parsed.session_id ? 'session' : 'workspace'
      const nextSession = nextMode === 'session' ? String(parsed.session_id ?? '') : ''
      const nonce =
        typeof parsed.refresh_nonce === 'number' ? parsed.refresh_nonce : this.lastRefreshNonce
      const changed = nextMode !== this.targetMode || nextSession !== this.pinnedSessionId
      this.targetMode = nextMode
      this.pinnedSessionId = nextSession
      if (nonce !== this.lastRefreshNonce) {
        this.lastRefreshNonce = nonce
        void this.refreshAllWorkspaceSessions().then(() => this.publishCurrentState())
        return
      }
      if (changed) {
        this.orca.log(
          `target switched -> mode=${this.targetMode} session=${this.pinnedSessionId || '(none)'}`
        )
        if (this.targetMode === 'session' && !this.sessions.has(this.pinnedSessionId)) {
          void this.refreshAllWorkspaceSessions().then(() => this.publishCurrentState())
        } else {
          this.publishCurrentState()
        }
      }
    } catch {
      // Wait for next complete write.
    }
  }

  private setDownloadProgress(next: DownloadStatusSnapshot, forcePost = false): void {
    this.downloadState = next
    this.bootstrapBadgeLabel = next.label
    const now = Date.now()
    if (forcePost || next.phase !== 'downloading' || now - this.lastProgressPostAt >= 150) {
      this.lastProgressPostAt = now
      this.postToPanels('pet.downloadProgress', { ...next })
      void this.updateStatusBar()
    }
  }

  private startShell(): boolean {
    if (this.getEffectiveDisplayMode() !== 'overlay') return false
    if (this.shell.isRunning()) return true
    if (!this.bootstrap.resolveShellExecutable()) {
      void this.updateStatusBar()
      return false
    }
    this.publishCurrentState()
    const modelSource = this.bootstrap.resolveModelSource(this.settings)
    return this.shell.start(
      {
        webDir: WEB_DIR,
        modelsDir: this.bootstrap.resolveModelsDir(),
        customModelDir: modelSource.customModelDir,
        stateFile: this.bootstrap.stateFile
      },
      () => {
        if (this.visible) {
          this.visible = false
          this.publishCurrentState()
        }
      }
    )
  }

  private ensureAndStartMacosOverlay(mode: MacosDisplayMode, forceRebuild = false): Promise<void> {
    if (process.platform !== 'darwin') return Promise.resolve()
    if (this.macosLaunchTask) return this.macosLaunchTask

    const task = (async () => {
      try {
        const resolved = this.bootstrap.resolveMacosOverlayModelSource(this.settings)
        if (resolved.needsDownload && !this.bootstrap.isBusy()) {
          void this.runSelectedModelInstall().catch(() => {})
        }

        const binPath = await this.macosOverlay.ensureBinary(this.settings.downloadMirror, {
          forceRebuild,
          onStatus: () => {
            this.postToPanels('pet.state', this.buildSidebarStatePayload())
            void this.updateStatusBar()
          }
        })

        // Re-check mode in case user switched back to sidebar while compiling.
        const currentMode = this.getEffectiveDisplayMode()
        if (!this.isMacosDesktopMode(currentMode)) {
          return
        }

        const refreshedModel = this.bootstrap.resolveMacosOverlayModelSource(this.settings)
        if (forceRebuild && this.macosOverlay.isRunning()) {
          this.macosOverlay.stop()
        }

        this.macosOverlay.start(
          {
            binPath,
            webDir: WEB_DIR,
            modelsDir: this.bootstrap.resolveModelsDir(),
            customModelDir: refreshedModel.customModelDir,
            mode: currentMode,
            zoomPct: this.macosPrefs.zoomPct,
            posX: this.macosPrefs.posX,
            posY: this.macosPrefs.posY,
            orcaBundleId: 'com.stablyai.orca'
          },
          {
            onPosition: (pos) => {
              this.macosPrefs = { ...this.macosPrefs, posX: pos.x, posY: pos.y }
              this.persistMacosPrefs()
            },
            onResetPositionAck: (pos) => {
              this.macosPrefs = { ...this.macosPrefs, posX: pos.x, posY: pos.y }
              this.persistMacosPrefs()
            },
            onZoom: (zoomPct) => {
              this.macosPrefs = StateMapper.normalizeMacosOverlayPrefs({
                ...this.macosPrefs,
                zoomPct
              })
              this.persistMacosPrefs()
            },
            onSwitchMode: (nextMode) => {
              if (
                nextMode === 'sidebar' ||
                nextMode === 'desktop-all' ||
                nextMode === 'desktop-orca'
              ) {
                void this.persistSettingsPatch({ displayMode: nextMode })
              }
            },
            onSelectModel: (modelId) => {
              void this.persistSettingsPatch({ modelPreset: modelId as ModelPresetId }).then(() => {
                const src = this.bootstrap.resolveMacosOverlayModelSource(this.settings)
                if (src.needsDownload) {
                  void this.runSelectedModelInstall().catch(() => {})
                }
              })
            },
            onSelectPersona: (persona) => {
              void this.persistSettingsPatch({ persona })
            },
            onSelectTarget: (target) => {
              const mode: TargetMode =
                target.mode === 'bot' && target.botName
                  ? 'bot'
                  : target.mode === 'session' && target.sessionId
                    ? 'session'
                    : 'workspace'
              this.targetMode = mode
              this.pinnedBotName = mode === 'bot' ? String(target.botName) : ''
              this.pinnedSessionId = mode === 'session' ? String(target.sessionId) : ''
              this.savePinConfig(mode, this.pinnedSessionId, this.pinnedBotName)
              this.ensureBotPolling()
              void this.refreshBotsAndPublishIfChanged(true)
            },
            onOpenTarget: (target) => {
              this.orca.log(
                `openTarget activated from overlay: bot=${target.botName ?? ''} ws=${target.workspaceId ?? ''}`
              )
              if (target.botName && target.sessionId) {
                void this.botMonitor.focusBotChat(target.botName, target.sessionId)
              }
            },
            onReplyDismissed: (info) => {
              if (info.botName) {
                this.botMonitor.dismissUnreadReply(info.botName, info.id)
              }
            },
            onStatusChange: () => {
              this.postToPanels('pet.state', this.buildSidebarStatePayload())
              void this.updateStatusBar()
            },
            onUnexpectedExit: () => {
              this.postToPanels('pet.state', this.buildSidebarStatePayload())
              void this.updateStatusBar()
            }
          }
        )
        this.pushStateToMacosOverlay()
        this.ensureBotPolling()
        void this.refreshBotsAndPublishIfChanged()
        this.postToPanels('pet.state', this.buildSidebarStatePayload())
        void this.updateStatusBar()
      } catch (err) {
        this.orca.log(`macOS overlay launch failed: ${String(err)}`)
        this.postToPanels('pet.state', this.buildSidebarStatePayload())
        void this.updateStatusBar()
      }
    })().finally(() => {
      this.macosLaunchTask = null
    })
    this.macosLaunchTask = task
    return task
  }

  private async runShellBootstrap(): Promise<string> {
    if (process.platform === 'darwin') {
      await this.macosOverlay.ensureBinary(this.settings.downloadMirror, { forceRebuild: true })
      const mode = this.getEffectiveDisplayMode()
      if (this.isMacosDesktopMode(mode)) {
        await this.ensureAndStartMacosOverlay(mode, false)
      }
      this.publishCurrentState()
      return 'macOS 原生透明悬浮壳编译完成！'
    }
    if (process.platform !== 'win32') {
      return 'Linux 使用 Orca 原生右侧栏 Live2D 面板，无需下载任何悬浮窗外壳。'
    }
    if (this.bootstrap.isBusy()) {
      return '正在下载组件，请稍候...'
    }
    if (this.shell.isRunning()) {
      this.shell.stop()
    }
    this.bootstrapErrorMsg = ''
    this.setDownloadProgress(
      { active: true, modelId: '', phase: 'downloading', label: '准备中', percent: 0, error: '' },
      true
    )
    try {
      await this.bootstrap.bootstrapShellFromRelease(this.settings.downloadMirror, (progress) => {
        this.setDownloadProgress({
          active: progress.phase !== 'done',
          modelId: '',
          phase: progress.phase,
          label: progress.label,
          percent: progress.percent ?? 0,
          error: ''
        })
      })
      this.setDownloadProgress(
        { active: false, modelId: '', phase: 'done', label: '就绪', percent: 100, error: '' },
        true
      )
      this.visible = true
      this.clickMode = 'smart'
      const source = this.bootstrap.resolveModelSource(this.settings)
      if (source.needsDownload) {
        await this.runSelectedModelInstall()
      } else if (this.getEffectiveDisplayMode() === 'overlay') {
        this.startShell()
      }
      this.publishCurrentState()
      return 'Windows 透明悬浮窗外壳安装完成！'
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.bootstrapErrorMsg = msg
      this.setDownloadProgress(
        { active: false, modelId: '', phase: 'error', label: '失败', percent: 0, error: msg },
        true
      )
      this.orca.log(`shell bootstrap failed: ${msg}`)
      throw new Error(`悬浮窗外壳安装失败：${msg}`)
    }
  }

  private async runSelectedModelInstall(presetOverride?: ModelPresetId): Promise<{
    ok: boolean
    modelId: ModelPresetId
    modelUrl: string
    error?: string
  }> {
    const targetPreset = presetOverride ?? this.settings.modelPreset
    const needsCustomRemote =
      targetPreset === 'custom' && /^https:\/\//i.test(this.settings.customModelPath.trim())
    const isDownloadable =
      Boolean(RuntimeBootstrapManager.getDownloadablePack(targetPreset)) ||
      Boolean(RuntimeBootstrapManager.getOfficialSample(targetPreset)) ||
      needsCustomRemote

    if (!isDownloadable) {
      const resolved = this.bootstrap.resolveSidebarModelSource({
        modelPreset: targetPreset,
        customModelPath: this.settings.customModelPath
      })
      return {
        ok: !resolved.error,
        modelId: targetPreset,
        modelUrl: resolved.modelUrl,
        error: resolved.error || undefined
      }
    }

    if (this.bootstrap.isBusy()) {
      return {
        ok: false,
        modelId: targetPreset,
        modelUrl: '',
        error: '已有下载任务进行中，请稍候...'
      }
    }

    this.bootstrapErrorMsg = ''
    this.setDownloadProgress(
      {
        active: true,
        modelId: targetPreset,
        phase: 'downloading',
        label: '准备中',
        percent: 0,
        error: ''
      },
      true
    )

    try {
      await this.bootstrap.installAnyModel(this.settings, targetPreset, (progress) => {
        this.setDownloadProgress({
          active: progress.phase !== 'done',
          modelId: targetPreset,
          phase: progress.phase,
          label: progress.label,
          percent: progress.percent ?? 0,
          error: ''
        })
      })
      this.setDownloadProgress(
        {
          active: false,
          modelId: targetPreset,
          phase: 'done',
          label: '就绪',
          percent: 100,
          error: ''
        },
        true
      )
      this.publishCurrentState()
      if (
        this.visible &&
        this.getEffectiveDisplayMode() === 'overlay' &&
        this.bootstrap.isShellReady() &&
        !this.shell.isRunning()
      ) {
        this.startShell()
      }
      const resolved = this.bootstrap.resolveSidebarModelSource({
        modelPreset: targetPreset,
        customModelPath: this.settings.customModelPath
      })
      return {
        ok: true,
        modelId: targetPreset,
        modelUrl: resolved.modelUrl
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.bootstrapErrorMsg = msg
      this.setDownloadProgress(
        {
          active: false,
          modelId: targetPreset,
          phase: 'error',
          label: '失败',
          percent: 0,
          error: msg
        },
        true
      )
      this.orca.log(`model install failed (${targetPreset}): ${msg}`)
      this.publishCurrentState()
      return {
        ok: false,
        modelId: targetPreset,
        modelUrl: '',
        error: msg
      }
    }
  }

  private async persistSettingsPatch(patch: Partial<PetSettings>): Promise<SidebarStatePayload> {
    const allowedKeys: (keyof PetSettings)[] = [
      'displayMode',
      'modelPreset',
      'customModelPath',
      'persona',
      'panelBackground',
      'maxFps',
      'enableSing',
      'singDelaySec',
      'badgeVisibility',
      'downloadMirror'
    ]
    const merged: Record<string, unknown> = { ...this.settings }
    for (const key of allowedKeys) {
      if (key in patch && patch[key] !== undefined) {
        merged[key] = patch[key]
      }
    }
    const normalized = StateMapper.normalizeSettings(merged)
    const prevMode = this.getEffectiveDisplayMode()
    this.settings = normalized
    const nextMode = this.getEffectiveDisplayMode()

    if (prevMode === 'overlay' && nextMode !== 'overlay') {
      this.shell.stop()
    } else if (prevMode !== 'overlay' && nextMode === 'overlay' && this.bootstrap.isShellReady()) {
      this.startShell()
    }

    if (this.isMacosDesktopMode(prevMode) && !this.isMacosDesktopMode(nextMode)) {
      this.macosOverlay.stop()
    } else if (this.isMacosDesktopMode(nextMode)) {
      if (this.macosOverlay.isRunning()) {
        this.macosOverlay.setMode(nextMode)
      } else {
        void this.ensureAndStartMacosOverlay(nextMode)
      }
    }

    if (this.canUseCapability('settings:own')) {
      this.settingsWriteDepth++
      try {
        for (const key of allowedKeys) {
          if (key in patch && patch[key] !== undefined) {
            try {
              await this.orca.settings.set(key, normalized[key])
            } catch (err) {
              this.orca.log(`settings.set(${key}) failed: ${String(err)}`)
            }
          }
        }
      } finally {
        this.settingsWriteDepth--
      }
      this.settings = normalized
    }
    return this.publishCurrentState()
  }

  private registerPanelHandlers(): void {
    this.disposables.push(
      this.orca.panels.handle('pet.getState', () => {
        return this.buildSidebarStatePayload()
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.selectModel', async (input) => {
        const patch: Partial<PetSettings> = { modelPreset: input.presetId }
        if (typeof input.customModelPath === 'string') {
          patch.customModelPath = input.customModelPath
        }
        const payload = await this.persistSettingsPatch(patch)
        return payload
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.downloadModel', async (input) => {
        return await this.runSelectedModelInstall(input?.presetId)
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.updateSettings', async (input) => {
        return await this.persistSettingsPatch(input ?? {})
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.updatePanelPrefs', async (input) => {
        const next = StateMapper.normalizePanelPrefs({
          ...this.panelPrefs,
          ...(input ?? {})
        })
        this.panelPrefs = next
        if (this.canUseCapability('storage:own')) {
          try {
            await this.orca.storage.set(STORAGE_KEY_PANEL_PREFS, { ...next })
          } catch {
            // Non-fatal.
          }
        }
        this.publishCurrentState()
        return next
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.selectTarget', async (input) => {
        const nextMode: TargetMode =
          input?.mode === 'bot' && input?.botName
            ? 'bot'
            : input?.mode === 'session' && input?.sessionId
              ? 'session'
              : 'workspace'
        const nextSession = nextMode === 'session' ? String(input.sessionId) : ''
        const nextBot = nextMode === 'bot' ? String(input.botName) : ''
        this.targetMode = nextMode
        this.pinnedSessionId = nextSession
        this.pinnedBotName = nextBot
        this.savePinConfig(nextMode, nextSession, nextBot)
        this.ensureBotPolling()
        if (nextMode === 'session' && !this.sessions.has(nextSession)) {
          await this.refreshAllWorkspaceSessions()
        } else if (nextMode === 'bot') {
          await this.botMonitor.refresh({
            workspacePermissionIds: this.workspacePermissionIds,
            pinnedBotName: nextBot
          })
        }
        return this.publishCurrentState()
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.refreshSessions', async () => {
        await Promise.all([
          this.refreshAllWorkspaceSessions(),
          this.botMonitor.refresh({
            workspacePermissionIds: this.workspacePermissionIds,
            pinnedBotName: this.targetMode === 'bot' ? this.pinnedBotName : ''
          })
        ])
        return this.publishCurrentState()
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.setDisplayMode', async (input) => {
        const nextMode: DisplayMode =
          input?.displayMode === 'desktop-all' ||
          input?.displayMode === 'desktop-orca' ||
          input?.displayMode === 'overlay' ||
          input?.displayMode === 'sidebar'
            ? input.displayMode
            : 'sidebar'
        const payload = await this.persistSettingsPatch({ displayMode: nextMode })
        const eff = this.getEffectiveDisplayMode()
        if (this.isMacosDesktopMode(eff) && !this.macosOverlay.isRunning()) {
          await this.ensureAndStartMacosOverlay(eff)
          return this.buildSidebarStatePayload()
        }
        return payload
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.resetPosition', () => {
        this.macosPrefs = { zoomPct: this.macosPrefs.zoomPct }
        this.persistMacosPrefs()
        const sent = this.macosOverlay.resetPosition()
        return { ok: sent || !this.macosOverlay.isRunning() }
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.triggerDemo', (input) => {
        const state = input?.state ?? 'clear'
        return {
          ok: this.macosOverlay.triggerDemo(state, {
            text: typeof input?.text === 'string' ? input.text : undefined,
            botName: typeof input?.botName === 'string' ? input.botName : undefined
          })
        }
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.interactOverlayBubble', (input) => {
        return { ok: this.macosOverlay.interactBubble(input ?? {}) }
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.getOverlayHealth', async () => {
        return await this.macosOverlay.queryHealth()
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.probeOverlayHit', async (input) => {
        const lx = typeof input?.lx === 'number' ? input.lx : 0.5
        const ly = typeof input?.ly === 'number' ? input.ly : 0.5
        return await this.macosOverlay.probeHit(lx, ly)
      })
    )

    this.disposables.push(
      this.orca.panels.handle('model.readAsset', (input) => {
        return readModelAssetChunk(input, this.bootstrap, this.settings)
      })
    )
  }

  private async loadPersistedState(): Promise<void> {
    if (this.canUseCapability('settings:own')) {
      try {
        const rawSettings = await this.orca.settings.get()
        this.settings = StateMapper.normalizeSettings(rawSettings)
      } catch {
        // Fall back to defaults if settings store is not yet ready.
      }
    }

    if (this.canUseCapability('storage:own')) {
      try {
        const savedPrefs = await this.orca.storage.get(STORAGE_KEY_PANEL_PREFS)
        if (savedPrefs && typeof savedPrefs === 'object' && !Array.isArray(savedPrefs)) {
          this.panelPrefs = StateMapper.normalizePanelPrefs(savedPrefs as Record<string, unknown>)
        }
      } catch {
        // Non-fatal.
      }
      try {
        const savedTarget = await this.orca.storage.get(STORAGE_KEY_TARGET)
        if (savedTarget && typeof savedTarget === 'object' && !Array.isArray(savedTarget)) {
          const obj = savedTarget as { mode?: unknown; sessionId?: unknown; botName?: unknown }
          if (obj.mode === 'bot' && typeof obj.botName === 'string' && obj.botName) {
            this.targetMode = 'bot'
            this.pinnedBotName = obj.botName
          } else if (obj.mode === 'session' && typeof obj.sessionId === 'string' && obj.sessionId) {
            this.targetMode = 'session'
            this.pinnedSessionId = obj.sessionId
          }
        }
      } catch {
        // Non-fatal.
      }
      try {
        const savedMacos = await this.orca.storage.get(STORAGE_KEY_MACOS_OVERLAY)
        if (savedMacos && typeof savedMacos === 'object' && !Array.isArray(savedMacos)) {
          this.macosPrefs = StateMapper.normalizeMacosOverlayPrefs(
            savedMacos as Record<string, unknown>
          )
        }
      } catch {
        // Non-fatal.
      }
    }
  }

  async start(): Promise<void> {
    this.registerPanelHandlers()

    this.disposables.push(
      this.orca.commands.register('setup-runtime', async () => {
        return await this.runShellBootstrap()
      })
    )

    this.disposables.push(
      this.orca.commands.register('install-model', async () => {
        const res = await this.runSelectedModelInstall()
        if (!res.ok) {
          throw new Error(`模型「${res.modelId}」下载缓存失败：${res.error ?? '未知错误'}`)
        }
        return `模型「${res.modelId}」已缓存到本地并可离线渲染！`
      })
    )

    this.disposables.push(
      this.orca.commands.register('mode-desktop-all', async () => {
        if (process.platform !== 'darwin') {
          return '全桌面常驻悬浮模式当前仅支持 macOS；其他平台请使用侧栏或 Windows overlay 模式。'
        }
        await this.persistSettingsPatch({ displayMode: 'desktop-all' })
        await this.ensureAndStartMacosOverlay('desktop-all')
        return '已切换至 macOS 全桌面常驻悬浮模式。'
      })
    )

    this.disposables.push(
      this.orca.commands.register('mode-desktop-orca', async () => {
        if (process.platform !== 'darwin') {
          return '仅跟随 Orca 悬浮模式当前仅支持 macOS；其他平台请使用侧栏或 Windows overlay 模式。'
        }
        await this.persistSettingsPatch({ displayMode: 'desktop-orca' })
        await this.ensureAndStartMacosOverlay('desktop-orca')
        return '已切换至 macOS 仅跟随 Orca 悬浮模式。'
      })
    )

    this.disposables.push(
      this.orca.commands.register('mode-sidebar', async () => {
        await this.persistSettingsPatch({ displayMode: 'sidebar' })
        return '已收回至 Orca 右侧栏模式。'
      })
    )

    this.disposables.push(
      this.orca.commands.register('reset-position', () => {
        this.macosPrefs = { zoomPct: this.macosPrefs.zoomPct }
        this.persistMacosPrefs()
        const sent = this.macosOverlay.resetPosition()
        return sent ? '已重置桌面悬浮位置到右下角。' : '已清除保存坐标（下次启动悬浮时将回到右下角）。'
      })
    )

    this.disposables.push(
      this.orca.commands.register('toggle-pet', async () => {
        if (process.platform === 'darwin') {
          const cur = this.getEffectiveDisplayMode()
          const next: DisplayMode =
            cur === 'sidebar' ? 'desktop-all' : cur === 'desktop-all' ? 'desktop-orca' : 'sidebar'
          await this.persistSettingsPatch({ displayMode: next })
          if (next === 'desktop-all' || next === 'desktop-orca') {
            await this.ensureAndStartMacosOverlay(next)
          }
          const label =
            next === 'desktop-all'
              ? '全桌面常驻悬浮'
              : next === 'desktop-orca'
                ? '仅跟随 Orca 悬浮'
                : 'Orca 右侧栏'
          return `已切换显示模式：${label}`
        }
        if (this.getEffectiveDisplayMode() === 'sidebar') {
          return '当前为 Orca 原生右侧栏模式（免下载外壳）。请点击命令面板「Live2D Pet: Open / Toggle Right Sidebar Panel」打开右侧栏。'
        }
        if (!this.bootstrap.isShellReady()) {
          return await this.runShellBootstrap()
        }
        const modelSource = this.bootstrap.resolveModelSource(this.settings)
        if (modelSource.needsDownload) {
          const res = await this.runSelectedModelInstall()
          if (!res.ok) throw new Error(res.error ?? '模型下载失败')
          return `模型「${res.modelId}」已下载部署完成！`
        }
        const running = this.shell.isRunning()
        if (this.visible && running && this.clickMode === 'smart') {
          this.clickMode = 'always'
        } else if (this.visible && running && this.clickMode === 'always') {
          this.visible = false
          this.shell.stop()
        } else {
          this.visible = true
          this.clickMode = 'smart'
          this.startShell()
        }
        this.publishCurrentState()
        return undefined
      })
    )

    this.disposables.push(
      this.orca.events.on('agent.status.changed', (payload) => {
        this.handleAgentStatusChanged(payload)
      })
    )

    this.disposables.push(
      this.orca.events.on('workspace.changed', (payload) => {
        const ctx = payload.context
        const nextRawId = ctx?.workspaceId ?? null
        const nextName = ctx?.displayName ?? ''
        const nextCanonicalId = this.workspaces.resolveCanonicalId(nextRawId, nextName)
        if (nextCanonicalId !== this.activeWorkspaceId || nextName !== this.activeWorkspaceName) {
          this.orca.log(
            `workspace switched -> ${nextName || '(none)'} (${nextCanonicalId ?? 'null'})`
          )
          void this.syncFocusedWorkspace(nextRawId, nextName)
        }
      })
    )

    await this.loadPersistedState()
    this.botPollDisposed = false

    this.disposables.push(
      this.orca.settings.onDidChange(() => {
        if (this.settingsWriteDepth > 0) return
        void this.orca.settings
          .get()
          .then((raw) => {
            const prevPreset = this.settings.modelPreset
            const prevCustomPath = this.settings.customModelPath
            const prevMode = this.getEffectiveDisplayMode()
            this.settings = StateMapper.normalizeSettings(raw)
            const nextMode = this.getEffectiveDisplayMode()
            if (prevMode === 'overlay' && nextMode !== 'overlay') {
              this.shell.stop()
            } else if (
              prevMode !== 'overlay' &&
              nextMode === 'overlay' &&
              this.bootstrap.isShellReady()
            ) {
              this.startShell()
            }
            if (this.isMacosDesktopMode(prevMode) && !this.isMacosDesktopMode(nextMode)) {
              this.macosOverlay.stop()
            } else if (this.isMacosDesktopMode(nextMode)) {
              if (this.macosOverlay.isRunning()) {
                this.macosOverlay.setMode(nextMode)
              } else {
                void this.ensureAndStartMacosOverlay(nextMode)
              }
            }
            this.publishCurrentState()

            const presetChanged =
              this.settings.modelPreset !== prevPreset ||
              this.settings.customModelPath !== prevCustomPath
            if (presetChanged && !this.bootstrap.isBusy()) {
              const sidebarSource = this.bootstrap.resolveSidebarModelSource(this.settings)
              if (sidebarSource.needsDownload) {
                void this.runSelectedModelInstall().catch(() => {})
              }
            }
          })
          .catch(() => {})
      })
    )

    await this.seedWorkspaceMetadata()
    await this.refreshAllWorkspaceSessions()

    if (this.getEffectiveDisplayMode() === 'overlay') {
      mkdirSync(this.bootstrap.runtimeDir, { recursive: true })
      this.applyPinFile()
      try {
        this.pinWatcher = watch(this.bootstrap.runtimeDir, (_event, filename) => {
          if (!filename || filename.startsWith('pet-pin.json')) {
            this.applyPinFile()
          }
        })
        this.pinWatcher.unref()
      } catch {
        // Fallback poll covers platforms where fs.watch misses atomic renames.
      }
      this.pinPollTimer = setInterval(() => this.applyPinFile(), 600)
      this.pinPollTimer.unref()
    }

    try {
      const ctx = await this.orca.host.call('workspace.readContext', undefined)
      await this.syncFocusedWorkspace(ctx?.workspaceId ?? null, ctx?.displayName ?? '')
    } catch {
      this.publishCurrentState()
    }

    await this.refreshBotsAndPublishIfChanged(this.targetMode === 'bot')
    this.ensureBotPolling()

    const effMode = this.getEffectiveDisplayMode()
    if (effMode === 'overlay' && this.visible && this.bootstrap.isShellReady()) {
      this.startShell()
    } else if (this.isMacosDesktopMode(effMode)) {
      void this.ensureAndStartMacosOverlay(effMode)
    } else {
      void this.updateStatusBar()
    }
  }

  dispose(): void {
    while (this.disposables.length > 0) {
      try {
        this.disposables.pop()?.dispose()
      } catch {}
    }
    if (this.pinWatcher) {
      try {
        this.pinWatcher.close()
      } catch {}
      this.pinWatcher = null
    }
    if (this.pinPollTimer) {
      clearInterval(this.pinPollTimer)
      this.pinPollTimer = null
    }
    if (this.botPollTimer) {
      clearTimeout(this.botPollTimer)
      this.botPollTimer = null
    }
    this.botPollDisposed = true
    if (this.botRefreshDebounce) {
      clearTimeout(this.botRefreshDebounce)
      this.botRefreshDebounce = null
    }
    for (const bucket of this.buckets.values()) {
      bucket.dispose()
    }
    this.buckets.clear()
    this.sessions.clear()
    this.workspaces.clear()
    this.shell.stop()
    this.macosOverlay.stop()
  }
}

let activeController: Live2DPetController | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  activeController?.dispose()
  activeController = new Live2DPetController(orca)
  await activeController.start()
}

export function deactivate(): void {
  activeController?.dispose()
  activeController = null
}

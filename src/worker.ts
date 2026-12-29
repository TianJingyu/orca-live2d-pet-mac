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
import { readModelAssetChunk } from './model-asset-server'
import './protocol'
import { SessionRegistry, WorkspaceBucket } from './session-registry'
import { ShellProcessManager } from './shell-manager'
import {
  resolveEffectiveDisplayMode,
  StateMapper,
  UNASSIGNED_WS,
  type ClickMode,
  type DownloadStatusSnapshot,
  type EffectiveDisplayMode,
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

function readManifestVersion(): string {
  try {
    const raw = readFileSync(join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {}
  return '0.2.0'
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
  private lastRefreshNonce = 0
  private lastPinRaw = ''
  private pinWatcher: FSWatcher | null = null
  private pinPollTimer: ReturnType<typeof setInterval> | null = null

  private settings: PetSettings = StateMapper.normalizeSettings(null)
  private panelPrefs: PanelPrefs = StateMapper.normalizePanelPrefs(null)
  private settingsWriteDepth = 0

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
    this.bootstrap = new RuntimeBootstrapManager(PLUGIN_ROOT, readManifestVersion(), (msg) =>
      this.orca.log(msg)
    )
    this.shell = new ShellProcessManager(this.bootstrap, (msg) => this.orca.log(msg))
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

  private savePinConfig(mode: TargetMode, sessionId: string): void {
    AtomicJsonFile.write(this.bootstrap.pinFile, {
      mode,
      session_id: sessionId,
      refresh_nonce: this.lastRefreshNonce
    })
    if (this.canUseCapability('storage:own')) {
      void this.orca.storage
        .set(STORAGE_KEY_TARGET, { mode, sessionId })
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
  } {
    const wsId = this.activeWorkspaceId
    if (this.targetMode === 'session' && this.pinnedSessionId) {
      const rec = this.sessions.get(this.pinnedSessionId)
      if (rec) {
        const shortTitle = (rec.title || rec.id.slice(0, 8)).slice(0, 18)
        const prefix = rec.agent ? `${rec.agent}: ` : ''
        const displayLabel = `${prefix}${shortTitle}`
        return {
          state: rec.state,
          agent: displayLabel,
          wsId: rec.workspaceId,
          wsName: rec.workspaceName || this.activeWorkspaceName,
          targetKey: `session:${rec.id}`,
          displayLabel
        }
      }
    }
    const state = this.computeWorkspaceState(wsId)
    const label = this.activeWorkspaceName || ''
    return {
      state,
      agent: label,
      wsId,
      wsName: label,
      targetKey: `workspace:${wsId ?? ''}`,
      displayLabel: label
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
      settings: this.settings,
      panel_prefs: this.panelPrefs,
      catalog: this.bootstrap.listModelCatalog(),
      download: { ...this.downloadState },
      updatedAt: Date.now()
    }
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
      if (mode === 'sidebar') {
        const sidebarModel = this.bootstrap.resolveSidebarModelSource(this.settings)
        const short = this.modelShortName(sidebarModel.modelId)
        const scope =
          this.targetMode === 'session'
            ? '锁定会话'
            : this.activeWorkspaceName || '未聚焦工作区'
        const statusText = sidebarModel.needsDownload
          ? `Live2D · ${short} (待下载)`
          : `Live2D · ${short} · ${this.lastPublishedState}`
        const tooltip = sidebarModel.needsDownload
          ? `模型「${short}」尚未缓存到本地；点击打开右侧栏即可自动下载并离线渲染`
          : `右侧栏看板娘 · 模型：${short} · 跟随：${scope} · 状态：${this.lastPublishedState}（点击打开/收起右侧栏）`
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
                  : this.lastPublishedState === 'thinking'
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
    void this.updateStatusBar()
    return payload
  }

  private scheduleBucketDoneRelease(wsId: string, bucket: WorkspaceBucket): void {
    bucket.scheduleDoneRelease(() => {
      if (this.activeWorkspaceId === wsId || this.targetMode === 'session') {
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
      this.publishCurrentState()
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
    this.publishCurrentState()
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
      if (wsId === this.activeWorkspaceId) {
        this.scheduleBucketDoneRelease(wsId, bucket)
      } else {
        bucket.unreadDone = true
      }
    } else {
      bucket.deletePane(paneId)
    }

    if (
      this.targetMode === 'session' ||
      wsId === this.activeWorkspaceId ||
      (this.activeWorkspaceId === null && wsId === UNASSIGNED_WS)
    ) {
      this.publishCurrentState()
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
      for (const w of wsList.workspaces) {
        this.workspaces.registerListRow(w)
        if (!w.status) continue
        const bucket = this.getBucket(w.id)
        if (w.status.state === 'done' && w.status.unread) bucket.unreadDone = true
        else if (w.status.state === 'permission') bucket.setPane('__ws_status__', 'waiting')
        else if (w.status.state === 'working') bucket.setPane('__ws_status__', 'thinking')
      }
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

  private async runShellBootstrap(): Promise<string> {
    if (process.platform !== 'win32') {
      return 'macOS / Linux 使用 Orca 原生右侧栏 Live2D 面板，无需下载任何悬浮窗外壳。'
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

    if (prevMode === 'overlay' && nextMode === 'sidebar') {
      this.shell.stop()
    } else if (prevMode === 'sidebar' && nextMode === 'overlay' && this.bootstrap.isShellReady()) {
      this.startShell()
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
          input?.mode === 'session' && input?.sessionId ? 'session' : 'workspace'
        const nextSession = nextMode === 'session' ? String(input.sessionId) : ''
        this.targetMode = nextMode
        this.pinnedSessionId = nextSession
        this.savePinConfig(nextMode, nextSession)
        if (nextMode === 'session' && !this.sessions.has(nextSession)) {
          await this.refreshAllWorkspaceSessions()
        }
        return this.publishCurrentState()
      })
    )

    this.disposables.push(
      this.orca.panels.handle('pet.refreshSessions', async () => {
        await this.refreshAllWorkspaceSessions()
        return this.publishCurrentState()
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
          const obj = savedTarget as { mode?: unknown; sessionId?: unknown }
          if (obj.mode === 'session' && typeof obj.sessionId === 'string' && obj.sessionId) {
            this.targetMode = 'session'
            this.pinnedSessionId = obj.sessionId
          }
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
      this.orca.commands.register('toggle-pet', async () => {
        if (this.getEffectiveDisplayMode() === 'sidebar') {
          return '当前为 Orca 原生右侧栏模式（免下载外壳）。请点击底部状态栏 Live2D 图标或命令面板「Live2D Pet: Open / Toggle Right Sidebar Panel」打开右侧栏。'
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
            if (prevMode === 'overlay' && nextMode === 'sidebar') {
              this.shell.stop()
            } else if (
              prevMode === 'sidebar' &&
              nextMode === 'overlay' &&
              this.bootstrap.isShellReady()
            ) {
              this.startShell()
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

    if (this.getEffectiveDisplayMode() === 'overlay' && this.visible && this.bootstrap.isShellReady()) {
      this.startShell()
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
    for (const bucket of this.buckets.values()) {
      bucket.dispose()
    }
    this.buckets.clear()
    this.sessions.clear()
    this.workspaces.clear()
    this.shell.stop()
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

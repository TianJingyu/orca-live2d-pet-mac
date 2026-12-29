export type PetState = 'idle' | 'working' | 'thinking' | 'waiting' | 'done' | 'error'
export type ClickMode = 'smart' | 'always' | 'never'
export type TargetMode = 'workspace' | 'bot' | 'session'
export type BadgeVisibility = 'off' | 'hover' | 'always'
export type DisplayMode = 'sidebar' | 'desktop-all' | 'desktop-orca' | 'overlay' | 'auto'
export type EffectiveDisplayMode = 'sidebar' | 'desktop-all' | 'desktop-orca' | 'overlay'
export type MacosDisplayMode = 'desktop-all' | 'desktop-orca'
export type DemoStateCommand =
  | 'thinking'
  | 'working'
  | 'sing'
  | 'waiting'
  | 'done'
  | 'confirm'
  | 'reply'
  | 'playful'
  | 'cute'
  | 'roll'
  | 'clear'
export type PanelBackgroundMode = 'theme' | 'stage'
export type ModelCategory = 'community' | 'official' | 'custom'
export type ModelPresetId =
  | 'hiyori'
  | 'haru'
  | 'mao'
  | 'mark'
  | 'natori'
  | 'ds-h-v3'
  | 'gpt-little'
  | 'gemini-little'
  | 'claude-little'
  | 'custom'

export interface PetSettings {
  displayMode: DisplayMode
  modelPreset: ModelPresetId
  persona: string
  panelBackground: PanelBackgroundMode
  maxFps: number
  enableSing: boolean
  singDelaySec: number
  badgeVisibility: BadgeVisibility
  customModelPath: string
  downloadMirror: string
}

export interface PanelPrefs {
  zoomPct: number
  toolbarCollapsed: boolean
}

export interface MacosOverlayPrefs {
  posX?: number
  posY?: number
  zoomPct: number
}

export interface MacosOverlayStatusSnapshot {
  running: boolean
  building: boolean
  pid: number | null
  windowId: number | null
  mode: MacosDisplayMode | null
  visible: boolean
  ignoresMouseEvents: boolean
  modelId: string
  modelLoaded: boolean
  webglActive: boolean
  webglErrorCount: number
  frontmostBundleId: string
  buildMessage: string
  error: string
}

export interface ModelCatalogEntry {
  id: ModelPresetId
  displayName: string
  shortName: string
  category: ModelCategory
  supportsSinging: boolean
  entryFile: string
  downloaded: boolean
  sizeHint: string
}

export interface DownloadStatusSnapshot {
  active: boolean
  modelId: string
  phase: 'idle' | 'downloading' | 'verifying' | 'extracting' | 'done' | 'error'
  label: string
  percent: number
  error: string
}

export interface SessionSummary {
  id: string
  workspaceId: string
  workspaceName: string
  agent: string
  title: string
  state: PetState
  updatedAt: number
}

export interface BotInfo {
  id: string
  name: string
  agent: string
  specialty: string
  paused: boolean
  workspaceId: string
  sessionId: string
  state: PetState
  activeWorkerCount: number
  needsConfirmation: boolean
  confirmationPrompt: string
  needsYouCount: number
  needsYouTitle: string
  needsYouQuestion: string
  needsYouKey: string
  lastReply: string
  lastReplyAt: number
  updatedAt: number
}

export interface BotBubbleMessage {
  id: string
  kind: 'reply' | 'confirm'
  botName: string
  text: string
  fullText: string
  timestamp: number
  workspaceId: string
  sessionId: string
  requiresAttention: boolean
}

export interface PinConfig {
  mode?: TargetMode
  session_id?: string
  bot_name?: string
  refresh_nonce?: number
}

export interface PetStateSnapshot {
  state: PetState
  agent: string
  workspace_id: string
  workspace_name: string
  target_mode: TargetMode
  pinned_session_id: string
  target_key: string
  display_label: string
  model_id: string
  model_url: string
  custom_model_dir: string
  sessions: SessionSummary[]
  settings: PetSettings
  click_mode: ClickMode
  orca_only: boolean
  visible: boolean
  updatedAt: number
}

export interface SidebarStatePayload {
  state: PetState
  agent: string
  workspace_id: string
  workspace_name: string
  target_mode: TargetMode
  pinned_session_id: string
  pinned_bot_name: string
  target_key: string
  display_label: string
  model_id: string
  model_url: string
  model_needs_download: boolean
  model_error: string
  effective_display_mode: EffectiveDisplayMode
  platform: NodeJS.Platform
  data_root: string
  sessions: SessionSummary[]
  bots: BotInfo[]
  active_worker_count: number
  needs_confirmation: boolean
  needs_confirm: boolean
  needs_you_count: number
  confirm_key: string
  confirmation_prompt: string
  bot_message: BotBubbleMessage | null
  settings: PetSettings
  panel_prefs: PanelPrefs
  catalog: ModelCatalogEntry[]
  download: DownloadStatusSnapshot
  overlay_status: MacosOverlayStatusSnapshot
  updatedAt: number
}

export interface ModelAssetChunkResult {
  mimeType: string
  totalSize: number
  offset: number
  bytesRead: number
  nextOffset: number
  done: boolean
  dataBase64: string
}

export const DONE_HOLD_MS = 4000
export const UNASSIGNED_WS = '__unassigned__'
export const DEFAULT_RELEASE_REPO = 'HorizonZoot/orca-live2d-pet'
export const UPSTREAM_MODELS_REPO = 'MurasameCyan/ccgui-plugin-live2d-pets'
export const VIRTUAL_MODEL_ORIGIN = 'https://pet-model.orca.local'

export const STATE_PRIORITY: Readonly<Record<PetState, number>> = {
  idle: 0,
  done: 1,
  working: 2,
  thinking: 3,
  error: 4,
  waiting: 5
}

export const VALID_PERSONAS: ReadonlySet<string> = new Set([
  'healing',
  'tsundere',
  'genki',
  'airhead',
  'kuudere',
  'yandere'
])

export const VALID_MODEL_PRESETS: ReadonlySet<ModelPresetId> = new Set<ModelPresetId>([
  'hiyori',
  'haru',
  'mao',
  'mark',
  'natori',
  'ds-h-v3',
  'gpt-little',
  'gemini-little',
  'claude-little',
  'custom'
])

/**
 * Resolves the effective display mode for the current OS platform.
 * - macOS (`darwin`): supports `sidebar`, `desktop-all`, and `desktop-orca`. Legacy `auto` and `overlay` fall back to `sidebar`.
 * - Windows (`win32`): supports `sidebar` and explicit `overlay`.
 * - Linux / others: always `sidebar`.
 */
export function resolveEffectiveDisplayMode(
  displayMode: DisplayMode,
  platform: NodeJS.Platform = process.platform
): EffectiveDisplayMode {
  if (platform === 'darwin') {
    if (displayMode === 'desktop-all' || displayMode === 'desktop-orca') {
      return displayMode
    }
    return 'sidebar'
  }
  if (platform === 'win32') {
    return displayMode === 'overlay' ? 'overlay' : 'sidebar'
  }
  return 'sidebar'
}

export class StateMapper {
  static fromAgentState(rawState: string | undefined, outcome?: string): PetState {
    if (rawState === 'working') return 'thinking'
    if (rawState === 'blocked' || rawState === 'waiting') return 'waiting'
    if (rawState === 'done') {
      if (outcome === 'failure') return 'error'
      if (outcome === 'cancellation') return 'idle'
      return 'done'
    }
    return 'idle'
  }

  static normalizePanelPrefs(raw: Record<string, unknown> | null | undefined): PanelPrefs {
    const src = raw ?? {}
    const rawZoom =
      typeof src.zoomPct === 'number' && Number.isFinite(src.zoomPct) ? Math.round(src.zoomPct) : 100
    const zoomPct = Math.max(60, Math.min(160, rawZoom))
    const toolbarCollapsed = typeof src.toolbarCollapsed === 'boolean' ? src.toolbarCollapsed : false
    return { zoomPct, toolbarCollapsed }
  }

  static normalizeMacosOverlayPrefs(
    raw: Record<string, unknown> | null | undefined
  ): MacosOverlayPrefs {
    const src = raw ?? {}
    const rawZoom =
      typeof src.zoomPct === 'number' && Number.isFinite(src.zoomPct) ? Math.round(src.zoomPct) : 100
    const zoomPct = Math.max(60, Math.min(160, rawZoom))
    const posX =
      typeof src.posX === 'number' && Number.isFinite(src.posX) ? Math.round(src.posX) : undefined
    const posY =
      typeof src.posY === 'number' && Number.isFinite(src.posY) ? Math.round(src.posY) : undefined
    return {
      ...(posX !== undefined ? { posX } : {}),
      ...(posY !== undefined ? { posY } : {}),
      zoomPct
    }
  }

  static normalizeSettings(raw: Record<string, unknown> | null | undefined): PetSettings {
    const src = raw ?? {}
    const displayMode: DisplayMode =
      src.displayMode === 'sidebar' ||
      src.displayMode === 'desktop-all' ||
      src.displayMode === 'desktop-orca' ||
      src.displayMode === 'overlay'
        ? src.displayMode
        : 'sidebar'
    const modelPreset: ModelPresetId =
      typeof src.modelPreset === 'string' && VALID_MODEL_PRESETS.has(src.modelPreset as ModelPresetId)
        ? (src.modelPreset as ModelPresetId)
        : 'hiyori'
    const persona =
      typeof src.persona === 'string' && VALID_PERSONAS.has(src.persona) ? src.persona : 'healing'
    const panelBackground: PanelBackgroundMode =
      src.panelBackground === 'stage' ? 'stage' : 'theme'
    const maxFps = src.maxFps === 60 ? 60 : 30
    const enableSing = typeof src.enableSing === 'boolean' ? src.enableSing : true
    const rawDelay =
      typeof src.singDelaySec === 'number' && Number.isFinite(src.singDelaySec)
        ? Math.round(src.singDelaySec)
        : 15
    const singDelaySec = Math.max(0, Math.min(180, rawDelay))
    const badgeVisibility: BadgeVisibility =
      src.badgeVisibility === 'hover' || src.badgeVisibility === 'always'
        ? src.badgeVisibility
        : 'off'
    const customModelPath =
      typeof src.customModelPath === 'string' ? src.customModelPath.trim() : ''
    const rawMirror =
      typeof src.downloadMirror === 'string' && src.downloadMirror.trim()
        ? src.downloadMirror
        : typeof src.githubMirrorPrefix === 'string'
          ? src.githubMirrorPrefix
          : ''
    const downloadMirror = rawMirror.trim()

    return {
      displayMode,
      modelPreset,
      persona,
      panelBackground,
      maxFps,
      enableSing,
      singDelaySec,
      badgeVisibility,
      customModelPath,
      downloadMirror
    }
  }
}

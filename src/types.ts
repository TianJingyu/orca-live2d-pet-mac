export type PetState = 'idle' | 'thinking' | 'waiting' | 'done' | 'error'
export type ClickMode = 'smart' | 'always' | 'never'
export type TargetMode = 'workspace' | 'session'
export type BadgeVisibility = 'off' | 'hover' | 'always'
export type DisplayMode = 'auto' | 'sidebar' | 'overlay'
export type EffectiveDisplayMode = 'sidebar' | 'overlay'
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

export interface PinConfig {
  mode?: TargetMode
  session_id?: string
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
  settings: PetSettings
  panel_prefs: PanelPrefs
  catalog: ModelCatalogEntry[]
  download: DownloadStatusSnapshot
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

export const DONE_HOLD_MS = 3500
export const UNASSIGNED_WS = '__unassigned__'
export const DEFAULT_RELEASE_REPO = 'HorizonZoot/orca-live2d-pet'
export const UPSTREAM_MODELS_REPO = 'MurasameCyan/ccgui-plugin-live2d-pets'
export const VIRTUAL_MODEL_ORIGIN = 'https://pet-model.orca.local'

export const STATE_PRIORITY: Readonly<Record<PetState, number>> = {
  idle: 0,
  done: 1,
  thinking: 2,
  error: 3,
  waiting: 4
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
 * macOS, Linux, and any non-Windows platform always run in the native Orca sidebar panel.
 * Windows defaults to `sidebar` under `auto` (zero native binary required) and enables the
 * legacy transparent overlay shell only when explicitly set to `overlay`.
 */
export function resolveEffectiveDisplayMode(
  displayMode: DisplayMode,
  platform: NodeJS.Platform = process.platform
): EffectiveDisplayMode {
  if (platform !== 'win32') return 'sidebar'
  return displayMode === 'overlay' ? 'overlay' : 'sidebar'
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

  static normalizeSettings(raw: Record<string, unknown> | null | undefined): PetSettings {
    const src = raw ?? {}
    const displayMode: DisplayMode =
      src.displayMode === 'sidebar' || src.displayMode === 'overlay' || src.displayMode === 'auto'
        ? src.displayMode
        : 'auto'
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

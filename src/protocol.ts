import type {
  DemoStateCommand,
  DisplayMode,
  DownloadStatusSnapshot,
  MacosOverlayStatusSnapshot,
  ModelAssetChunkResult,
  ModelPresetId,
  PanelPrefs,
  PetSettings,
  SidebarStatePayload,
  TargetMode
} from './types'

declare module 'orca' {
  interface PluginRequests {
    'pet.getState': {
      input: Record<string, never> | undefined
      output: SidebarStatePayload
    }
    'pet.selectModel': {
      input: { presetId: ModelPresetId; customModelPath?: string }
      output: SidebarStatePayload
    }
    'pet.downloadModel': {
      input: { presetId?: ModelPresetId; force?: boolean } | undefined
      output: { ok: boolean; modelId: string; modelUrl: string; error?: string }
    }
    'pet.updateSettings': {
      input: Partial<PetSettings>
      output: SidebarStatePayload
    }
    'pet.updatePanelPrefs': {
      input: Partial<PanelPrefs>
      output: PanelPrefs
    }
    'pet.selectTarget': {
      input: { mode: TargetMode; sessionId?: string; botName?: string }
      output: SidebarStatePayload
    }
    'pet.refreshSessions': {
      input: Record<string, never> | undefined
      output: SidebarStatePayload
    }
    'pet.setDisplayMode': {
      input: { displayMode: DisplayMode }
      output: SidebarStatePayload
    }
    'pet.resetPosition': {
      input: Record<string, never> | undefined
      output: { ok: boolean }
    }
    'pet.triggerDemo': {
      input: { state: DemoStateCommand; text?: string; botName?: string }
      output: { ok: boolean }
    }
    'pet.interactOverlayBubble': {
      input: {
        deltaY?: number
        hover?: boolean
        close?: boolean
        expand?: boolean
        clickAt?: { x: number; y: number }
      }
      output: { ok: boolean }
    }
    'pet.getOverlayHealth': {
      input: Record<string, never> | undefined
      output: MacosOverlayStatusSnapshot & {
        frame?: { x: number; y: number; w: number; h: number } | null
        zoomPct?: number
        effectiveState?: string
        targetMode?: string
        pinnedBotName?: string
        bubbleVisible?: boolean
        bubbleText?: string
        bubbleKind?: string
        bubbleScrollHeight?: number
        bubbleClientHeight?: number
        bubbleScrollTop?: number
        bubbleHasOverflow?: boolean
        bubbleAutoHidePaused?: boolean
        bubbleHovered?: boolean
        bubbleRect?: { x: number; y: number; w: number; h: number } | null
        bubbleOpenBtnRect?: { x: number; y: number; w: number; h: number } | null
        bubbleCloseBtnRect?: { x: number; y: number; w: number; h: number } | null
        idleCuteActive?: boolean
        idleCuteAct?: string
        idleCuteCount?: number
        modelRotationDeg?: number
        workingAnimActive?: boolean
        workingPhase?: string
        workingPropsMounted?: boolean
        activeWorkerCount?: number
        needsConfirm?: boolean
        needsYouCount?: number
        confirmMinimized?: boolean
        confirmKey?: string
        confirmRequiresAttention?: boolean
      }
    }
    'pet.probeOverlayHit': {
      input: { lx: number; ly: number }
      output: {
        ok: boolean
        hit: boolean
        alpha: number
        ignoresMouseEvents: boolean
        windowId: number | null
        error?: string
      }
    }
    'model.readAsset': {
      input: { slot: string; path: string; offset?: number; length?: number }
      output: ModelAssetChunkResult
    }
  }

  interface PluginPanelEvents {
    'pet.state': SidebarStatePayload
    'pet.downloadProgress': DownloadStatusSnapshot
  }
}

export {}

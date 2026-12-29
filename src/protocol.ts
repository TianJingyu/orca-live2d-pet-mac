import type {
  DownloadStatusSnapshot,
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
      input: { mode: TargetMode; sessionId?: string }
      output: SidebarStatePayload
    }
    'pet.refreshSessions': {
      input: Record<string, never> | undefined
      output: SidebarStatePayload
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

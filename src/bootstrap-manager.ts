import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { get as httpsGet } from 'node:https'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  DEFAULT_RELEASE_REPO,
  UPSTREAM_MODELS_REPO,
  VIRTUAL_MODEL_ORIGIN,
  type ModelCatalogEntry,
  type ModelPresetId,
  type PetSettings
} from './types'
import {
  assertNoSymlinksRecursive,
  assertSafeRelativePath,
  extractZipFileSafe,
  parseAndValidateZipEntries
} from './zip-safe'

export interface ResolvedModelSource {
  modelId: string
  modelUrl: string
  customModelDir: string
  needsDownload: boolean
}

export interface ResolvedSidebarModelSource {
  modelId: ModelPresetId
  modelUrl: string
  localDir: string
  needsDownload: boolean
  error: string
}

export interface BootstrapProgress {
  phase: 'downloading' | 'verifying' | 'extracting' | 'done'
  label: string
  percent?: number
}

export interface DownloadableModelPack {
  id: Exclude<ModelPresetId, 'hiyori' | 'haru' | 'mao' | 'mark' | 'natori' | 'custom'>
  displayName: string
  shortName: string
  folderName: string
  entryFile: string
  zipUrl: string
  sha256: string
  supportsSinging: boolean
  sizeHint: string
}

export interface OfficialSampleModelSpec {
  id: 'hiyori' | 'haru' | 'mao' | 'mark' | 'natori'
  displayName: string
  shortName: string
  folderName: string
  entryFile: string
  cdnBaseUrl: string
  githubRawBaseUrl: string
  sizeHint: string
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const SAMPLE_COMPLETE_MARKER = '.complete.json'
const SAMPLE_DOWNLOAD_CONCURRENCY = 4

/**
 * Immutable pinned Windows overlay shell release & dual SHA-256 digests (archive + executable).
 * Kept for backward compatibility with Windows `displayMode: "overlay"`.
 */
const PINNED_SHELL_RELEASE = Object.freeze({
  repo: DEFAULT_RELEASE_REPO,
  tag: 'v0.1.1',
  archiveFile: 'orca-live2d-pet-shell-win-x64.zip',
  archiveSha256: '45c5ecc14a6f3b7d46c8ee0ed2b43372718f965b5f51c8f1b8e8cca755e2f106',
  executableSha256: '6cb7b11bec6c18adb9822fc2288985137840e7cfea64b8d249b36f7d0aa22119'
})

const OFFICIAL_SAMPLE_MODELS: Readonly<Record<string, OfficialSampleModelSpec>> = {
  hiyori: {
    id: 'hiyori',
    displayName: 'Hiyori · 官方示例',
    shortName: 'Hiyori',
    folderName: 'sample-hiyori',
    entryFile: 'Hiyori.model3.json',
    cdnBaseUrl:
      'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Hiyori/',
    githubRawBaseUrl:
      'https://raw.githubusercontent.com/Live2D/CubismWebSamples/develop/Samples/Resources/Hiyori/',
    sizeHint: '~3.5 MB'
  },
  haru: {
    id: 'haru',
    displayName: 'Haru · 官方示例',
    shortName: 'Haru',
    folderName: 'sample-haru',
    entryFile: 'Haru.model3.json',
    cdnBaseUrl:
      'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Haru/',
    githubRawBaseUrl:
      'https://raw.githubusercontent.com/Live2D/CubismWebSamples/develop/Samples/Resources/Haru/',
    sizeHint: '~4.5 MB'
  },
  mao: {
    id: 'mao',
    displayName: 'Mao · 官方示例',
    shortName: 'Mao',
    folderName: 'sample-mao',
    entryFile: 'Mao.model3.json',
    cdnBaseUrl:
      'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Mao/',
    githubRawBaseUrl:
      'https://raw.githubusercontent.com/Live2D/CubismWebSamples/develop/Samples/Resources/Mao/',
    sizeHint: '~3.2 MB'
  },
  mark: {
    id: 'mark',
    displayName: 'Mark · 官方示例',
    shortName: 'Mark',
    folderName: 'sample-mark',
    entryFile: 'Mark.model3.json',
    cdnBaseUrl:
      'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Mark/',
    githubRawBaseUrl:
      'https://raw.githubusercontent.com/Live2D/CubismWebSamples/develop/Samples/Resources/Mark/',
    sizeHint: '~1.8 MB'
  },
  natori: {
    id: 'natori',
    displayName: 'Natori · 官方示例',
    shortName: 'Natori',
    folderName: 'sample-natori',
    entryFile: 'Natori.model3.json',
    cdnBaseUrl:
      'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Natori/',
    githubRawBaseUrl:
      'https://raw.githubusercontent.com/Live2D/CubismWebSamples/develop/Samples/Resources/Natori/',
    sizeHint: '~4.0 MB'
  }
}

const CDN_SAMPLE_MODELS: Readonly<Record<string, string>> = {
  hiyori: `${OFFICIAL_SAMPLE_MODELS.hiyori.cdnBaseUrl}Hiyori.model3.json`,
  haru: `${OFFICIAL_SAMPLE_MODELS.haru.cdnBaseUrl}Haru.model3.json`,
  mao: `${OFFICIAL_SAMPLE_MODELS.mao.cdnBaseUrl}Mao.model3.json`,
  mark: `${OFFICIAL_SAMPLE_MODELS.mark.cdnBaseUrl}Mark.model3.json`,
  natori: `${OFFICIAL_SAMPLE_MODELS.natori.cdnBaseUrl}Natori.model3.json`
}

const DOWNLOADABLE_MODEL_PACKS: Readonly<Record<string, DownloadableModelPack>> = {
  'ds-h-v3': {
    id: 'ds-h-v3',
    displayName: '大肥鱼 ds-h-v3',
    shortName: '大肥鱼',
    folderName: 'ds-h-v3',
    entryFile: 'ds-h-v3.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-ds-h-v3-20261018/ds-h-v3-runtime.zip`,
    sha256: '866fb58848f2b01e80bc6d676f7b79b0a3e93f6576e90c3267dbd6b4f57c5420',
    supportsSinging: true,
    sizeHint: '~34.1 MB'
  },
  'gemini-little': {
    id: 'gemini-little',
    displayName: 'Gemini · 紫发猫耳与星星',
    shortName: 'Gemini',
    folderName: 'gemini-little',
    entryFile: 'gemini-little.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-gemini-little-20261130/gemini-little-runtime.zip`,
    sha256: '2e5b02424eb09cc779fcaf20dbbae50b9d01b799515292893613e262f76bcd97',
    supportsSinging: false,
    sizeHint: '~9.7 MB'
  },
  'claude-little': {
    id: 'claude-little',
    displayName: 'Claude · 橙发读书',
    shortName: 'Claude',
    folderName: 'claude-little',
    entryFile: 'claude-little.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-claude-little-20261130/claude-little-runtime.zip`,
    sha256: 'c050cd1ff93e28c396da6f489488dfc2a3813b254c8ce528c343874f0a381f4e',
    supportsSinging: false,
    sizeHint: '~6.9 MB'
  },
  'gpt-little': {
    id: 'gpt-little',
    displayName: 'GPT · 白发龙角与云朵',
    shortName: 'GPT',
    folderName: 'gpt-little',
    entryFile: 'gpt-little.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-gpt-little-20261130/gpt-little-runtime.zip`,
    sha256: '5c3c7650c020ca09010a5ba0a1fd1fcc35c8e1e097e440a3067f9ea10f739a04',
    supportsSinging: false,
    sizeHint: '~15.3 MB'
  }
}

const ORDERED_CATALOG_IDS: readonly ModelPresetId[] = [
  'ds-h-v3',
  'gemini-little',
  'claude-little',
  'gpt-little',
  'hiyori',
  'haru',
  'mao',
  'mark',
  'natori',
  'custom'
]

/**
 * Extracts and validates all relative asset file paths referenced by a Cubism `.model3.json`
 * manifest so the worker can cache an entire official or remote custom model safely offline.
 */
export function extractReferencedFilesFromModelJson(modelJson: unknown): string[] {
  if (!modelJson || typeof modelJson !== 'object') {
    throw new Error('Invalid .model3.json: expected a JSON object')
  }
  const refs = (modelJson as { FileReferences?: unknown }).FileReferences
  if (!refs || typeof refs !== 'object') {
    throw new Error('Invalid .model3.json: missing FileReferences object')
  }
  const r = refs as Record<string, unknown>
  const rawPaths: string[] = []
  const pushIfString = (val: unknown): void => {
    if (typeof val === 'string' && val.trim()) {
      rawPaths.push(val.trim())
    }
  }

  pushIfString(r.Moc)
  pushIfString(r.Physics)
  pushIfString(r.Pose)
  pushIfString(r.UserData)
  pushIfString(r.DisplayInfo)

  if (Array.isArray(r.Textures)) {
    for (const tex of r.Textures) pushIfString(tex)
  }

  if (Array.isArray(r.Expressions)) {
    for (const exp of r.Expressions) {
      if (exp && typeof exp === 'object') {
        pushIfString((exp as { File?: unknown }).File)
      }
    }
  }

  if (r.Motions && typeof r.Motions === 'object') {
    for (const groupList of Object.values(r.Motions as Record<string, unknown>)) {
      if (!Array.isArray(groupList)) continue
      for (const item of groupList) {
        if (item && typeof item === 'object') {
          pushIfString((item as { File?: unknown }).File)
          pushIfString((item as { Sound?: unknown }).Sound)
        }
      }
    }
  }

  const normalized = new Set<string>()
  for (const rel of rawPaths) {
    const segments = assertSafeRelativePath(rel)
    normalized.add(segments.join('/'))
  }
  return [...normalized]
}

/**
 * Manages cross-platform plugin data storage:
 * - macOS:   `~/Library/Application Support/orca/plugin-data/live2d-pet`
 * - Linux:   `$XDG_CONFIG_HOME/orca/plugin-data/live2d-pet` (or `~/.config/orca/...`)
 * - Windows: `%APPDATA%\orca\plugin-data\live2d-pet`
 *
 * Security guarantees:
 * - All network fetches (including redirects and optional `downloadMirror`) are HTTPS-only.
 * - Community model packs and the optional Windows overlay shell are verified fail-closed
 *   against SHA-256 digests hardcoded in committed source.
 * - ZIP archives are extracted in pure Node with Central Directory validation, symlink refusal,
 *   CRC-32 verification, and post-extraction symlink scans (zero PowerShell/tar.exe/unzip).
 */
export class RuntimeBootstrapManager {
  readonly pluginRoot: string
  readonly pluginVersion: string
  readonly dataRoot: string
  readonly binDir: string
  readonly modelsDir: string
  readonly runtimeDir: string
  readonly stateFile: string
  readonly pinFile: string

  private activeTask: Promise<void> | null = null
  private activeTaskLabel = ''
  private readonly log: (message: string) => void

  constructor(pluginRoot: string, pluginVersion: string, logger: (message: string) => void) {
    this.pluginRoot = pluginRoot
    this.pluginVersion = pluginVersion
    this.log = logger

    const orcaBase = RuntimeBootstrapManager.resolveOrcaAppDataDir()
    this.dataRoot = join(orcaBase, 'plugin-data', 'live2d-pet')
    this.binDir = join(this.dataRoot, 'bin')
    this.modelsDir = join(this.dataRoot, 'models')
    this.runtimeDir = join(this.dataRoot, 'runtime')
    this.stateFile = join(this.runtimeDir, 'pet-state.json')
    this.pinFile = join(this.runtimeDir, 'pet-pin.json')

    this.ensureDirectoriesAndMigrateLegacy()
  }

  static resolveOrcaAppDataDir(
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir()
  ): string {
    if (platform === 'darwin') {
      return join(home, 'Library', 'Application Support', 'orca')
    }
    if (platform === 'win32') {
      if (env.APPDATA && env.APPDATA.trim()) {
        return join(env.APPDATA.trim(), 'orca')
      }
      const winHome = env.USERPROFILE?.trim() || home
      return join(winHome, 'AppData', 'Roaming', 'orca')
    }
    if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()) {
      return join(env.XDG_CONFIG_HOME.trim(), 'orca')
    }
    return join(home, '.config', 'orca')
  }

  static getDownloadablePack(presetId: ModelPresetId): DownloadableModelPack | null {
    return DOWNLOADABLE_MODEL_PACKS[presetId] ?? null
  }

  static getOfficialSample(presetId: ModelPresetId): OfficialSampleModelSpec | null {
    return OFFICIAL_SAMPLE_MODELS[presetId] ?? null
  }

  static buildVirtualModelUrl(slot: string, entryFile: string): string {
    const encodedPath = entryFile
      .split(/[\\/]+/)
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join('/')
    return `${VIRTUAL_MODEL_ORIGIN}/${encodeURIComponent(slot)}/${encodedPath}`
  }

  static assertHttpsUrl(rawUrl: string, context: string): string {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      throw new Error(`Invalid URL for ${context}: ${rawUrl}`)
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(`Only https:// URLs are permitted for ${context} (got ${parsed.protocol})`)
    }
    return parsed.toString()
  }

  static applyMirror(url: string, mirrorPrefix: string): string {
    const safeUrl = RuntimeBootstrapManager.assertHttpsUrl(url, 'download target')
    const trimmed = mirrorPrefix.trim()
    if (!trimmed) return safeUrl
    const safeMirror = RuntimeBootstrapManager.assertHttpsUrl(trimmed, 'downloadMirror')
    const normalized = safeMirror.endsWith('/') ? safeMirror : `${safeMirror}/`
    return RuntimeBootstrapManager.assertHttpsUrl(`${normalized}${safeUrl}`, 'mirrored download target')
  }

  static computeSha256(filePath: string): string {
    const bytes = readFileSync(filePath)
    return createHash('sha256').update(bytes).digest('hex').toLowerCase()
  }

  static assertPinnedSha256(filePath: string, expectedSha256: string, label: string): void {
    const expected = expectedSha256.trim().toLowerCase()
    if (!SHA256_HEX_RE.test(expected)) {
      throw new Error(`Invalid pinned SHA-256 configuration for ${label}`)
    }
    const actual = RuntimeBootstrapManager.computeSha256(filePath)
    if (actual !== expected) {
      throw new Error(`SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}`)
    }
  }

  /**
   * Inspects a ZIP archive's Central Directory prior to extraction to fail closed on
   * path traversal (`..`), absolute paths, Windows drive letters/ADS colons, null bytes,
   * ZIP64, encryption, unsupported compression, or Unix symbolic link entries (`0o120000`).
   */
  static assertSafeZipArchive(zipPath: string, extractDir: string): void {
    const buf = readFileSync(zipPath)
    parseAndValidateZipEntries(buf, extractDir)
  }

  private ensureDirectoriesAndMigrateLegacy(): void {
    try {
      mkdirSync(this.binDir, { recursive: true })
      mkdirSync(this.modelsDir, { recursive: true })
      mkdirSync(this.runtimeDir, { recursive: true })

      // Remove any stale staging directories left behind by an interrupted download/restart.
      try {
        for (const name of readdirSync(this.dataRoot)) {
          if (name.startsWith('staging-')) {
            rmSync(join(this.dataRoot, name), { recursive: true, force: true })
          }
        }
      } catch {
        // Non-fatal cleanup.
      }

      const legacyRuntime = join(this.pluginRoot, 'runtime')
      for (const name of ['pet-ui.json', 'pet-pin.json']) {
        const src = join(legacyRuntime, name)
        const dst = join(this.runtimeDir, name)
        if (existsSync(src) && !existsSync(dst)) {
          try {
            copyFileSync(src, dst)
          } catch {
            // Non-fatal preference migration.
          }
        }
      }
    } catch (err) {
      this.log(`failed creating plugin-data dirs: ${String(err)}`)
    }
  }

  private pinnedShellExePath(): string {
    return join(this.binDir, `orca-live2d-pet-shell-${PINNED_SHELL_RELEASE.tag}.exe`)
  }

  macosShellBinaryPath(): string {
    return join(this.binDir, 'orca-live2d-pet-macos')
  }

  macosShellStampPath(): string {
    return `${this.macosShellBinaryPath()}.sha256`
  }

  static downloadHttpsFile(
    rawUrl: string,
    destPath: string,
    onPercent?: (pct: number) => void
  ): Promise<void> {
    return RuntimeBootstrapManager.downloadToFile(rawUrl, destPath, onPercent)
  }

  resolveShellExecutable(): string | null {
    const devCandidates = [
      join(this.pluginRoot, 'shell', 'target', 'release', 'orca-live2d-pet-shell.exe'),
      join(this.pluginRoot, 'shell', 'target', 'debug', 'orca-live2d-pet-shell.exe')
    ]
    for (const exe of devCandidates) {
      if (existsSync(exe)) return exe
    }

    const pinnedExe = this.pinnedShellExePath()
    if (existsSync(pinnedExe)) {
      try {
        if (RuntimeBootstrapManager.computeSha256(pinnedExe) === PINNED_SHELL_RELEASE.executableSha256) {
          return pinnedExe
        }
        this.log(`pinned shell binary at ${pinnedExe} failed SHA-256 check; re-download required`)
      } catch (err) {
        this.log(`failed reading pinned shell binary: ${String(err)}`)
      }
    }

    return null
  }

  resolveModelsDir(): string {
    return this.modelsDir
  }

  private findModelEntryInDir(dir: string, preferredEntry?: string): string | null {
    if (!existsSync(dir)) return null
    if (preferredEntry && existsSync(join(dir, preferredEntry))) {
      return preferredEntry
    }
    try {
      const files = readdirSync(dir)
      const hit = files.find((f) => /\.model3?\.json$/i.test(f))
      return hit ?? null
    } catch {
      return null
    }
  }

  private resolveLocalCustomModel(customModelPath: string): { dir: string; entry: string } | null {
    const trimmed = customModelPath.trim()
    if (!trimmed || /^https:\/\//i.test(trimmed)) return null
    try {
      if (!existsSync(trimmed)) return null
      const st = statSync(trimmed)
      if (st.isFile() && /\.model3?\.json$/i.test(trimmed)) {
        return { dir: dirname(trimmed), entry: basename(trimmed) }
      }
      if (st.isDirectory()) {
        const entry = this.findModelEntryInDir(trimmed)
        if (entry) return { dir: trimmed, entry }
      }
    } catch (err) {
      this.log(`invalid customModelPath "${trimmed}": ${String(err)}`)
    }
    return null
  }

  private remoteCustomCacheKey(remoteUrl: string): string {
    return createHash('sha256').update(remoteUrl.trim()).digest('hex').slice(0, 16)
  }

  hasDownloadedModelPack(presetId: ModelPresetId): boolean {
    const pack = RuntimeBootstrapManager.getDownloadablePack(presetId)
    if (!pack) return false
    return Boolean(this.findModelEntryInDir(join(this.modelsDir, pack.folderName), pack.entryFile))
  }

  hasLocalModelCached(presetId: ModelPresetId): boolean {
    const pack = RuntimeBootstrapManager.getDownloadablePack(presetId)
    if (pack) {
      return Boolean(this.findModelEntryInDir(join(this.modelsDir, pack.folderName), pack.entryFile))
    }
    const sample = RuntimeBootstrapManager.getOfficialSample(presetId)
    if (sample) {
      const dir = join(this.modelsDir, sample.folderName)
      return (
        existsSync(join(dir, SAMPLE_COMPLETE_MARKER)) &&
        Boolean(this.findModelEntryInDir(dir, sample.entryFile))
      )
    }
    return false
  }

  listModelCatalog(): ModelCatalogEntry[] {
    const out: ModelCatalogEntry[] = []
    for (const id of ORDERED_CATALOG_IDS) {
      const pack = RuntimeBootstrapManager.getDownloadablePack(id)
      if (pack) {
        out.push({
          id: pack.id,
          displayName: pack.displayName,
          shortName: pack.shortName,
          category: 'community',
          supportsSinging: pack.supportsSinging,
          entryFile: pack.entryFile,
          downloaded: this.hasLocalModelCached(pack.id),
          sizeHint: pack.sizeHint
        })
        continue
      }
      const sample = RuntimeBootstrapManager.getOfficialSample(id)
      if (sample) {
        out.push({
          id: sample.id,
          displayName: sample.displayName,
          shortName: sample.shortName,
          category: 'official',
          supportsSinging: false,
          entryFile: sample.entryFile,
          downloaded: this.hasLocalModelCached(sample.id),
          sizeHint: sample.sizeHint
        })
        continue
      }
      out.push({
        id: 'custom',
        displayName: '自定义模型 (.model3.json)',
        shortName: '自定义',
        category: 'custom',
        supportsSinging: false,
        entryFile: '',
        downloaded: false,
        sizeHint: '本地/HTTPS'
      })
    }
    return out
  }

  /**
   * Resolves an authorized model root directory for the Worker's `model.readAsset` RPC server.
   * Returns `null` for unknown or unauthorized slots (e.g. `custom` when `modelPreset !== 'custom'`).
   */
  resolveSlotDirectory(
    slot: string,
    settings: Pick<PetSettings, 'modelPreset' | 'customModelPath'>
  ): string | null {
    const pack = DOWNLOADABLE_MODEL_PACKS[slot]
    if (pack) {
      const dir = join(this.modelsDir, pack.folderName)
      return existsSync(dir) ? dir : null
    }
    const sample = OFFICIAL_SAMPLE_MODELS[slot]
    if (sample) {
      const dir = join(this.modelsDir, sample.folderName)
      return existsSync(dir) ? dir : null
    }
    if (slot === 'custom' && settings.modelPreset === 'custom') {
      const local = this.resolveLocalCustomModel(settings.customModelPath)
      if (local) return local.dir
      if (/^https:\/\//i.test(settings.customModelPath.trim())) {
        const dir = join(this.modelsDir, 'custom-remote')
        if (existsSync(join(dir, SAMPLE_COMPLETE_MARKER))) return dir
      }
    }
    return null
  }

  /**
   * Resolves the active model for the zero-network Orca sidebar HTML panel.
   * Never returns external URLs: every returned `modelUrl` uses `https://pet-model.orca.local/...`
   * served over Orca's Panel <-> Worker RPC bridge.
   */
  resolveSidebarModelSource(
    settings: Pick<PetSettings, 'modelPreset' | 'customModelPath'>
  ): ResolvedSidebarModelSource {
    const preset = settings.modelPreset
    const trimmedCustom = settings.customModelPath.trim()

    if (preset === 'custom') {
      if (!trimmedCustom) {
        return {
          modelId: 'custom',
          modelUrl: '',
          localDir: '',
          needsDownload: false,
          error: '请在设置或面板内填写本地 .model3.json 文件、模型目录或 https:// 模型地址'
        }
      }
      if (/^https:\/\//i.test(trimmedCustom)) {
        const remoteDir = join(this.modelsDir, 'custom-remote')
        const markerPath = join(remoteDir, SAMPLE_COMPLETE_MARKER)
        if (existsSync(markerPath)) {
          try {
            const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as {
              cacheKey?: string
              entryFile?: string
            }
            if (
              marker.cacheKey === this.remoteCustomCacheKey(trimmedCustom) &&
              marker.entryFile &&
              existsSync(join(remoteDir, marker.entryFile))
            ) {
              return {
                modelId: 'custom',
                modelUrl: RuntimeBootstrapManager.buildVirtualModelUrl('custom', marker.entryFile),
                localDir: remoteDir,
                needsDownload: false,
                error: ''
              }
            }
          } catch {
            // Re-cache remote custom model.
          }
        }
        return {
          modelId: 'custom',
          modelUrl: '',
          localDir: '',
          needsDownload: true,
          error: ''
        }
      }

      const local = this.resolveLocalCustomModel(trimmedCustom)
      if (!local) {
        return {
          modelId: 'custom',
          modelUrl: '',
          localDir: '',
          needsDownload: false,
          error: `未找到可用的本地模型文件或目录：${trimmedCustom}`
        }
      }
      return {
        modelId: 'custom',
        modelUrl: RuntimeBootstrapManager.buildVirtualModelUrl('custom', local.entry),
        localDir: local.dir,
        needsDownload: false,
        error: ''
      }
    }

    const pack = RuntimeBootstrapManager.getDownloadablePack(preset)
    if (pack) {
      const dir = join(this.modelsDir, pack.folderName)
      const entry = this.findModelEntryInDir(dir, pack.entryFile)
      if (entry) {
        return {
          modelId: pack.id,
          modelUrl: RuntimeBootstrapManager.buildVirtualModelUrl(pack.id, entry),
          localDir: dir,
          needsDownload: false,
          error: ''
        }
      }
      return {
        modelId: pack.id,
        modelUrl: '',
        localDir: '',
        needsDownload: true,
        error: ''
      }
    }

    const sample =
      RuntimeBootstrapManager.getOfficialSample(preset) ?? OFFICIAL_SAMPLE_MODELS.hiyori
    const dir = join(this.modelsDir, sample.folderName)
    const entry = this.findModelEntryInDir(dir, sample.entryFile)
    if (existsSync(join(dir, SAMPLE_COMPLETE_MARKER)) && entry) {
      return {
        modelId: sample.id,
        modelUrl: RuntimeBootstrapManager.buildVirtualModelUrl(sample.id, entry),
        localDir: dir,
        needsDownload: false,
        error: ''
      }
    }
    return {
      modelId: sample.id,
      modelUrl: '',
      localDir: '',
      needsDownload: true,
      error: ''
    }
  }

  /**
   * Resolves the active model for the macOS native transparent floating shell (`orca-pet://local/...`).
   * Zero external requests and zero localhost ports: every returned URL points to local disk via WKURLSchemeHandler.
   */
  resolveMacosOverlayModelSource(
    settings: Pick<PetSettings, 'modelPreset' | 'customModelPath'>
  ): {
    modelId: ModelPresetId
    modelUrl: string
    customModelDir: string
    needsDownload: boolean
    error: string
  } {
    const preset = settings.modelPreset
    const trimmedCustom = settings.customModelPath.trim()

    if (preset === 'custom') {
      if (!trimmedCustom) {
        return {
          modelId: 'custom',
          modelUrl: '',
          customModelDir: '',
          needsDownload: false,
          error: '请在侧栏或设置中填写本地 .model3.json 路径或 https:// 地址'
        }
      }
      if (/^https:\/\//i.test(trimmedCustom)) {
        const remoteDir = join(this.modelsDir, 'custom-remote')
        const markerPath = join(remoteDir, SAMPLE_COMPLETE_MARKER)
        if (existsSync(markerPath)) {
          try {
            const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as {
              cacheKey?: string
              entryFile?: string
            }
            if (
              marker.cacheKey === this.remoteCustomCacheKey(trimmedCustom) &&
              marker.entryFile &&
              existsSync(join(remoteDir, marker.entryFile))
            ) {
              return {
                modelId: 'custom',
                modelUrl: `orca-pet://local/models/custom-remote/${marker.entryFile
                  .split(/[\\/]+/)
                  .filter(Boolean)
                  .map(encodeURIComponent)
                  .join('/')}`,
                customModelDir: '',
                needsDownload: false,
                error: ''
              }
            }
          } catch {}
        }
        return {
          modelId: 'custom',
          modelUrl: '',
          customModelDir: '',
          needsDownload: true,
          error: ''
        }
      }

      const local = this.resolveLocalCustomModel(trimmedCustom)
      if (!local) {
        return {
          modelId: 'custom',
          modelUrl: '',
          customModelDir: '',
          needsDownload: false,
          error: `未找到可用的本地模型文件或目录：${trimmedCustom}`
        }
      }
      return {
        modelId: 'custom',
        modelUrl: `orca-pet://local/custom-model/${encodeURIComponent(local.entry)}`,
        customModelDir: local.dir,
        needsDownload: false,
        error: ''
      }
    }

    const pack = RuntimeBootstrapManager.getDownloadablePack(preset)
    if (pack) {
      const dir = join(this.modelsDir, pack.folderName)
      const entry = this.findModelEntryInDir(dir, pack.entryFile)
      if (entry) {
        return {
          modelId: pack.id,
          modelUrl: `orca-pet://local/models/${pack.folderName}/${encodeURIComponent(entry)}`,
          customModelDir: '',
          needsDownload: false,
          error: ''
        }
      }
      return {
        modelId: pack.id,
        modelUrl: '',
        customModelDir: '',
        needsDownload: true,
        error: ''
      }
    }

    const sample =
      RuntimeBootstrapManager.getOfficialSample(preset) ?? OFFICIAL_SAMPLE_MODELS.hiyori
    const dir = join(this.modelsDir, sample.folderName)
    const entry = this.findModelEntryInDir(dir, sample.entryFile)
    if (existsSync(join(dir, SAMPLE_COMPLETE_MARKER)) && entry) {
      return {
        modelId: sample.id,
        modelUrl: `orca-pet://local/models/${sample.folderName}/${encodeURIComponent(entry)}`,
        customModelDir: '',
        needsDownload: false,
        error: ''
      }
    }
    return {
      modelId: sample.id,
      modelUrl: '',
      customModelDir: '',
      needsDownload: true,
      error: ''
    }
  }

  /**
   * Resolves the active model for the backward-compatible Windows transparent overlay shell.
   */
  resolveModelSource(
    settings: Pick<PetSettings, 'modelPreset' | 'customModelPath'>
  ): ResolvedModelSource {
    const preset = settings.modelPreset
    const trimmedCustom = settings.customModelPath.trim()

    if (preset === 'custom' && trimmedCustom) {
      if (/^https:\/\//i.test(trimmedCustom)) {
        return {
          modelId: 'custom',
          modelUrl: trimmedCustom,
          customModelDir: '',
          needsDownload: false
        }
      }
      const local = this.resolveLocalCustomModel(trimmedCustom)
      if (local) {
        return {
          modelId: 'custom',
          modelUrl: `./custom-model/${encodeURIComponent(local.entry)}`,
          customModelDir: local.dir,
          needsDownload: false
        }
      }
    }

    const pack = RuntimeBootstrapManager.getDownloadablePack(preset)
    if (pack) {
      const entry = this.findModelEntryInDir(join(this.modelsDir, pack.folderName), pack.entryFile)
      if (entry) {
        return {
          modelId: pack.id,
          modelUrl: `./models/${pack.folderName}/${encodeURIComponent(entry)}`,
          customModelDir: '',
          needsDownload: false
        }
      }
      return {
        modelId: pack.id,
        modelUrl: CDN_SAMPLE_MODELS.hiyori,
        customModelDir: '',
        needsDownload: true
      }
    }

    const cdnUrl = CDN_SAMPLE_MODELS[preset] ?? CDN_SAMPLE_MODELS.hiyori
    return {
      modelId: CDN_SAMPLE_MODELS[preset] ? preset : 'hiyori',
      modelUrl: cdnUrl,
      customModelDir: '',
      needsDownload: false
    }
  }

  isShellReady(): boolean {
    return process.platform === 'win32' && Boolean(this.resolveShellExecutable())
  }

  isBusy(): boolean {
    return this.activeTask !== null
  }

  currentTaskLabel(): string {
    return this.activeTaskLabel
  }

  private static copyDirectoryRecursive(fromDir: string, toDir: string): void {
    mkdirSync(toDir, { recursive: true })
    for (const name of readdirSync(fromDir)) {
      const src = join(fromDir, name)
      const dst = join(toDir, name)
      const st = lstatSync(src)
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link while deploying files: ${src}`)
      }
      if (st.isDirectory()) {
        RuntimeBootstrapManager.copyDirectoryRecursive(src, dst)
      } else {
        copyFileSync(src, dst)
      }
    }
  }

  private static findDirectoryContainingModelJson(rootDir: string, depth = 0): string | null {
    if (depth > 3 || !existsSync(rootDir)) return null
    const entries = readdirSync(rootDir)
    if (entries.some((name) => /\.model3?\.json$/i.test(name))) {
      return rootDir
    }
    for (const name of entries) {
      const child = join(rootDir, name)
      if (lstatSync(child).isDirectory()) {
        const found = RuntimeBootstrapManager.findDirectoryContainingModelJson(child, depth + 1)
        if (found) return found
      }
    }
    return null
  }

  private static downloadToFile(
    rawUrl: string,
    destPath: string,
    onPercent?: (pct: number) => void,
    redirectDepth = 0
  ): Promise<void> {
    if (redirectDepth > 6) {
      return Promise.reject(new Error('Too many HTTPS redirects while downloading asset'))
    }
    let url: string
    try {
      url = RuntimeBootstrapManager.assertHttpsUrl(rawUrl, 'asset download')
    } catch (err) {
      return Promise.reject(err)
    }

    return new Promise((resolvePromise, reject) => {
      const req = httpsGet(
        url,
        {
          headers: {
            'User-Agent': 'Orca-Live2D-Pet-Mac/0.3.0'
          }
        },
        (res) => {
          const code = res.statusCode ?? 0
          if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
            res.resume()
            let redirected: string
            try {
              const resolved = new URL(res.headers.location, url).toString()
              redirected = RuntimeBootstrapManager.assertHttpsUrl(resolved, 'redirect target')
            } catch (err) {
              reject(err)
              return
            }
            RuntimeBootstrapManager.downloadToFile(
              redirected,
              destPath,
              onPercent,
              redirectDepth + 1
            ).then(resolvePromise, reject)
            return
          }
          if (code < 200 || code >= 300) {
            res.resume()
            reject(new Error(`HTTPS ${code} for ${url}`))
            return
          }
          const total = Number(res.headers['content-length'] ?? 0)
          let received = 0
          let lastReportedPct = -1
          mkdirSync(dirname(destPath), { recursive: true })
          const out = createWriteStream(destPath)
          res.on('data', (chunk: Buffer) => {
            received += chunk.length
            if (total > 0 && onPercent) {
              const pct = Math.min(99, Math.floor((received * 100) / total))
              if (pct !== lastReportedPct && (pct - lastReportedPct >= 5 || pct >= 99)) {
                lastReportedPct = pct
                onPercent(pct)
              }
            }
          })
          res.pipe(out)
          out.on('finish', () => {
            out.close(() => resolvePromise())
          })
          out.on('error', (err) => {
            try {
              rmSync(destPath, { force: true })
            } catch {}
            reject(err)
          })
        }
      )
      req.on('error', reject)
      req.setTimeout(90_000, () => {
        req.destroy(new Error(`Download timed out: ${url}`))
      })
    })
  }

  private static async extractZipArchiveSafe(zipPath: string, extractDir: string): Promise<void> {
    extractZipFileSafe(zipPath, extractDir)
  }

  private runExclusiveTask(label: string, fn: () => Promise<void>): Promise<void> {
    if (this.activeTask) {
      return this.activeTask
    }
    this.activeTaskLabel = label
    const p = fn().finally(() => {
      this.activeTask = null
      this.activeTaskLabel = ''
    })
    this.activeTask = p
    return p
  }

  private static replaceDirectoryAtomic(sourceDir: string, targetDir: string): void {
    rmSync(targetDir, { recursive: true, force: true })
    mkdirSync(dirname(targetDir), { recursive: true })
    try {
      renameSync(sourceDir, targetDir)
    } catch {
      RuntimeBootstrapManager.copyDirectoryRecursive(sourceDir, targetDir)
    }
  }

  /**
   * Downloads, verifies against hardcoded SHA-256 digests (both ZIP and EXE), safely extracts,
   * and installs the optional Windows Win32/WebView2 overlay shell binary over HTTPS only.
   */
  async bootstrapShellFromRelease(
    mirrorPrefix: string,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<void> {
    if (process.platform !== 'win32') {
      throw new Error('Windows transparent overlay shell is only for Windows 10/11; macOS & Linux run natively in the Orca right sidebar.')
    }

    const canonicalZipUrl = `https://github.com/${PINNED_SHELL_RELEASE.repo}/releases/download/${PINNED_SHELL_RELEASE.tag}/${PINNED_SHELL_RELEASE.archiveFile}`
    const zipUrl = RuntimeBootstrapManager.applyMirror(canonicalZipUrl, mirrorPrefix)

    return this.runExclusiveTask('安装 Windows 悬浮窗外壳', async () => {
      const stagingDir = join(this.dataRoot, `staging-shell-${Date.now()}`)
      const zipPath = join(stagingDir, PINNED_SHELL_RELEASE.archiveFile)
      const unpackDir = join(stagingDir, 'unpacked')

      try {
        mkdirSync(stagingDir, { recursive: true })
        onProgress({ phase: 'downloading', label: '0%', percent: 0 })

        this.log(`downloading pinned overlay shell (${PINNED_SHELL_RELEASE.tag}) from ${zipUrl}`)
        await RuntimeBootstrapManager.downloadToFile(zipUrl, zipPath, (pct) => {
          onProgress({ phase: 'downloading', label: `${pct}%`, percent: pct })
        })

        onProgress({ phase: 'verifying', label: '校验 SHA-256', percent: 99 })
        RuntimeBootstrapManager.assertPinnedSha256(
          zipPath,
          PINNED_SHELL_RELEASE.archiveSha256,
          PINNED_SHELL_RELEASE.archiveFile
        )

        onProgress({ phase: 'extracting', label: '安全解压外壳', percent: 99 })
        await RuntimeBootstrapManager.extractZipArchiveSafe(zipPath, unpackDir)

        const unpackedShell = join(unpackDir, 'bin', 'orca-live2d-pet-shell.exe')
        const flatShell = join(unpackDir, 'orca-live2d-pet-shell.exe')
        const shellSource = existsSync(unpackedShell)
          ? unpackedShell
          : existsSync(flatShell)
            ? flatShell
            : null
        if (!shellSource) {
          throw new Error('Release archive did not contain orca-live2d-pet-shell.exe')
        }

        RuntimeBootstrapManager.assertPinnedSha256(
          shellSource,
          PINNED_SHELL_RELEASE.executableSha256,
          'orca-live2d-pet-shell.exe'
        )

        const targetShell = this.pinnedShellExePath()
        const tmpShell = `${targetShell}.tmp`
        copyFileSync(shellSource, tmpShell)
        try {
          renameSync(tmpShell, targetShell)
        } catch {
          copyFileSync(shellSource, targetShell)
          rmSync(tmpShell, { force: true })
        }

        onProgress({ phase: 'done', label: '就绪', percent: 100 })
        this.log(`overlay shell bootstrap completed -> ${targetShell}`)
      } finally {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {}
      }
    })
  }

  /**
   * Downloads, verifies fail-closed against hardcoded SHA-256 digests, safely extracts with
   * pure Node, and deploys an upstream community model pack into `<dataRoot>/models/<id>`.
   */
  async installModelPack(
    presetId: ModelPresetId,
    mirrorPrefix: string,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<DownloadableModelPack> {
    const pack = RuntimeBootstrapManager.getDownloadablePack(presetId)
    if (!pack) {
      throw new Error(`Model preset "${presetId}" does not require a pack download.`)
    }

    const zipUrl = RuntimeBootstrapManager.applyMirror(pack.zipUrl, mirrorPrefix)

    await this.runExclusiveTask(`部署模型 ${pack.shortName}`, async () => {
      const stagingDir = join(this.dataRoot, `staging-model-${pack.id}-${Date.now()}`)
      const zipPath = join(stagingDir, `${pack.id}.zip`)
      const unpackDir = join(stagingDir, 'unpacked')

      try {
        mkdirSync(stagingDir, { recursive: true })
        this.log(`downloading pinned model pack ${pack.id} from ${zipUrl}`)
        onProgress({ phase: 'downloading', label: '0%', percent: 0 })

        await RuntimeBootstrapManager.downloadToFile(zipUrl, zipPath, (pct) => {
          onProgress({ phase: 'downloading', label: `${pct}%`, percent: pct })
        })

        onProgress({ phase: 'verifying', label: '校验 SHA-256', percent: 99 })
        RuntimeBootstrapManager.assertPinnedSha256(zipPath, pack.sha256, `model pack ${pack.id}`)

        onProgress({ phase: 'extracting', label: '安全解压模型', percent: 99 })
        await RuntimeBootstrapManager.extractZipArchiveSafe(zipPath, unpackDir)

        const modelContentDir = RuntimeBootstrapManager.findDirectoryContainingModelJson(unpackDir)
        if (!modelContentDir) {
          throw new Error(`Downloaded archive for "${pack.id}" contains no .model3.json`)
        }

        const targetModelDir = join(this.modelsDir, pack.folderName)
        RuntimeBootstrapManager.replaceDirectoryAtomic(modelContentDir, targetModelDir)

        onProgress({ phase: 'done', label: '就绪', percent: 100 })
        this.log(`model pack deployed -> ${targetModelDir}`)
      } finally {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {}
      }
    })

    return pack
  }

  private async downloadRemoteModelTree(
    baseUrls: string[],
    entryFile: string,
    targetDir: string,
    markerMeta: Record<string, unknown>,
    labelPrefix: string,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<void> {
    const safeEntrySegments = assertSafeRelativePath(entryFile)
    const normalizedEntry = safeEntrySegments.join('/')
    const stagingDir = join(this.dataRoot, `staging-tree-${Date.now()}`)
    const contentDir = join(stagingDir, 'content')

    try {
      mkdirSync(contentDir, { recursive: true })
      onProgress({ phase: 'downloading', label: `${labelPrefix} 清单...`, percent: 2 })

      let chosenBaseUrl = ''
      const entryDest = join(contentDir, ...safeEntrySegments)
      let lastErr: unknown = null
      for (const base of baseUrls) {
        try {
          const url = new URL(normalizedEntry, base).toString()
          await RuntimeBootstrapManager.downloadToFile(url, entryDest)
          chosenBaseUrl = base
          break
        } catch (err) {
          lastErr = err
          this.log(`manifest fetch failed from ${base}: ${String(err)}`)
        }
      }
      if (!chosenBaseUrl) {
        throw lastErr instanceof Error ? lastErr : new Error('Failed to fetch .model3.json')
      }

      const rawJson = readFileSync(entryDest, 'utf8')
      const parsedJson = JSON.parse(rawJson) as unknown
      const referencedFiles = extractReferencedFilesFromModelJson(parsedJson).filter(
        (rel) => rel !== normalizedEntry
      )

      const total = Math.max(1, referencedFiles.length)
      let done = 0
      let nextIdx = 0
      let lastReportedPct = 2

      const workerCount = Math.min(SAMPLE_DOWNLOAD_CONCURRENCY, referencedFiles.length)
      const runners: Promise<void>[] = []
      for (let i = 0; i < workerCount; i++) {
        runners.push(
          (async () => {
            while (nextIdx < referencedFiles.length) {
              const rel = referencedFiles[nextIdx++]
              const segs = assertSafeRelativePath(rel)
              const dest = join(contentDir, ...segs)
              const url = new URL(segs.map(encodeURIComponent).join('/'), chosenBaseUrl).toString()
              await RuntimeBootstrapManager.downloadToFile(url, dest)
              done++
              const pct = Math.min(98, Math.floor((done * 94) / total) + 4)
              if (pct - lastReportedPct >= 5 || done === total) {
                lastReportedPct = pct
                onProgress({
                  phase: 'downloading',
                  label: `${done}/${total}`,
                  percent: pct
                })
              }
            }
          })()
        )
      }
      await Promise.all(runners)

      onProgress({ phase: 'verifying', label: '校验缓存目录', percent: 99 })
      assertNoSymlinksRecursive(contentDir)
      writeFileSync(
        join(contentDir, SAMPLE_COMPLETE_MARKER),
        JSON.stringify({ ...markerMeta, entryFile: normalizedEntry, files: referencedFiles.length, cachedAt: Date.now() }),
        'utf8'
      )

      RuntimeBootstrapManager.replaceDirectoryAtomic(contentDir, targetDir)
      onProgress({ phase: 'done', label: '就绪', percent: 100 })
      this.log(`model tree cached -> ${targetDir} (${referencedFiles.length + 1} files)`)
    } finally {
      try {
        rmSync(stagingDir, { recursive: true, force: true })
      } catch {}
    }
  }

  /**
   * Downloads and caches an official Live2D sample model (`hiyori`/`haru`/`mao`/`mark`/`natori`)
   * locally via the trusted worker so the offline HTML sidebar panel can render it cleanly.
   */
  async installOfficialSampleModel(
    presetId: ModelPresetId,
    mirrorPrefix: string,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<OfficialSampleModelSpec> {
    const sample = RuntimeBootstrapManager.getOfficialSample(presetId)
    if (!sample) {
      throw new Error(`Model preset "${presetId}" is not an official Live2D sample.`)
    }

    const trimmedMirror = mirrorPrefix.trim()
    const baseCandidates = trimmedMirror
      ? [
          RuntimeBootstrapManager.applyMirror(sample.githubRawBaseUrl, trimmedMirror),
          sample.cdnBaseUrl,
          sample.githubRawBaseUrl
        ]
      : [sample.cdnBaseUrl, sample.githubRawBaseUrl]

    const targetDir = join(this.modelsDir, sample.folderName)
    await this.runExclusiveTask(`缓存示例 ${sample.shortName}`, async () => {
      this.log(`caching official sample ${sample.id} via worker (${baseCandidates[0]})`)
      await this.downloadRemoteModelTree(
        baseCandidates,
        sample.entryFile,
        targetDir,
        { id: sample.id, source: 'official-sample' },
        sample.shortName,
        onProgress
      )
    })

    return sample
  }

  /**
   * Downloads and caches a custom `https://.../*.model3.json` model locally via the trusted worker.
   */
  async installCustomRemoteModel(
    remoteUrl: string,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<string> {
    const safeUrl = RuntimeBootstrapManager.assertHttpsUrl(remoteUrl.trim(), 'customModelPath')
    const parsed = new URL(safeUrl)
    const entryName = decodeURIComponent(basename(parsed.pathname))
    if (!entryName || !/\.model3?\.json$/i.test(entryName)) {
      throw new Error('Custom HTTPS URL must point to a .model3.json or .model.json file')
    }
    const baseUrl = safeUrl.slice(0, safeUrl.lastIndexOf('/') + 1)
    const targetDir = join(this.modelsDir, 'custom-remote')
    await this.runExclusiveTask('缓存自定义模型', async () => {
      await this.downloadRemoteModelTree(
        [baseUrl],
        entryName,
        targetDir,
        { cacheKey: this.remoteCustomCacheKey(safeUrl), source: 'custom-remote' },
        '自定义模型',
        onProgress
      )
    })
    return entryName
  }

  /**
   * Unified installer for sidebar mode: handles community SHA-256 ZIP packs,
   * official Live2D sample models, and custom HTTPS model URLs.
   */
  async installAnyModel(
    settings: Pick<PetSettings, 'modelPreset' | 'customModelPath' | 'downloadMirror'>,
    presetOverride: ModelPresetId | undefined,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<ModelPresetId> {
    const targetPreset = presetOverride ?? settings.modelPreset
    if (RuntimeBootstrapManager.getDownloadablePack(targetPreset)) {
      await this.installModelPack(targetPreset, settings.downloadMirror, onProgress)
      return targetPreset
    }
    if (RuntimeBootstrapManager.getOfficialSample(targetPreset)) {
      await this.installOfficialSampleModel(targetPreset, settings.downloadMirror, onProgress)
      return targetPreset
    }
    if (targetPreset === 'custom' && /^https:\/\//i.test(settings.customModelPath.trim())) {
      await this.installCustomRemoteModel(settings.customModelPath.trim(), onProgress)
      return 'custom'
    }
    throw new Error(`Model preset "${targetPreset}" does not require a download.`)
  }
}

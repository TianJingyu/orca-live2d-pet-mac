import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { RuntimeBootstrapManager, type BootstrapProgress } from './bootstrap-manager'
import type {
  DemoStateCommand,
  MacosDisplayMode,
  MacosOverlayStatusSnapshot
} from './types'
import { extractZipFileSafe } from './zip-safe'

export interface MacosShellReleaseConfig {
  repo: string
  tag: string
  archiveFile: string
  archiveSha256: string
  executableSha256: string
}

/**
 * Release metadata for the optional universal macOS overlay binary fallback when
 * a user's Mac has no local `/usr/bin/swiftc` (Xcode Command Line Tools).
 *
 * Fail-closed guarantee: until a published `v0.3.0` GitHub Release populates pinned
 * 64-char SHA-256 digests in source, `downloadPrebuiltMacosShell` refuses to run any
 * downloaded binary and instructs the user how to install CLT or build locally.
 */
export const PINNED_MACOS_SHELL_RELEASE: Readonly<MacosShellReleaseConfig> = Object.freeze({
  repo: 'TianJingyu/orca-live2d-pet-mac',
  tag: 'v0.3.0',
  archiveFile: 'orca-live2d-pet-macos-universal.zip',
  archiveSha256: '',
  executableSha256: ''
})

export interface MacosOverlayLaunchOptions {
  binPath: string
  webDir: string
  modelsDir: string
  customModelDir: string
  mode: MacosDisplayMode
  zoomPct: number
  posX?: number
  posY?: number
  orcaPid?: number
  orcaBundleId?: string
}

export interface MacosOverlayEventCallbacks {
  onPosition?: (pos: { x: number; y: number }) => void
  onResetPositionAck?: (pos: { x: number; y: number }) => void
  onZoom?: (zoomPct: number) => void
  onSwitchMode?: (mode: string) => void
  onSelectModel?: (modelId: string) => void
  onSelectPersona?: (persona: string) => void
  onSelectTarget?: (target: { mode: string; botName?: string; sessionId?: string }) => void
  onOpenTarget?: (target: { workspaceId?: string; sessionId?: string; botName?: string }) => void
  onReplyDismissed?: (payload: { id?: string; botName?: string }) => void
  onStatusChange?: (status: MacosOverlayStatusSnapshot) => void
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void
}

export interface OverlayHealthResult extends MacosOverlayStatusSnapshot {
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

export interface OverlayProbeHitResult {
  ok: boolean
  hit: boolean
  alpha: number
  ignoresMouseEvents: boolean
  windowId: number | null
  error?: string
}

export function serializeNdjson(msg: Record<string, unknown>): string {
  return `${JSON.stringify(msg)}\n`
}

/**
 * Stateful streaming NDJSON line parser that safely handles arbitrary TCP/pipe chunk
 * splits, CRLF line endings, blank lines, and malformed JSON entries.
 */
export class NdjsonLineParser {
  private buffer = ''
  private readonly onMessage: (msg: Record<string, unknown>) => void
  private readonly onMalformed?: (line: string, err: unknown) => void

  constructor(
    onMessage: (msg: Record<string, unknown>) => void,
    onMalformed?: (line: string, err: unknown) => void
  ) {
    this.onMessage = onMessage
    this.onMalformed = onMalformed
  }

  push(chunk: string | Buffer): void {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    let idx = this.buffer.indexOf('\n')
    while (idx >= 0) {
      const rawLine = this.buffer.slice(0, idx).replace(/\r$/, '')
      this.buffer = this.buffer.slice(idx + 1)
      if (rawLine.trim()) {
        try {
          const parsed = JSON.parse(rawLine) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            this.onMessage(parsed as Record<string, unknown>)
          } else {
            this.onMalformed?.(rawLine, new Error('NDJSON line is not a JSON object'))
          }
        } catch (err) {
          this.onMalformed?.(rawLine, err)
        }
      }
      idx = this.buffer.indexOf('\n')
    }
  }

  reset(): void {
    this.buffer = ''
  }
}

/**
 * Computes the deterministic SHA-256 hash over sorted `shell-macos/Sources/*.swift` files.
 * Byte-for-byte identical to the manifest calculation in `shell-macos/build.sh`.
 */
export function computeMacosShellSourceHash(sourcesDir: string): string {
  if (!existsSync(sourcesDir)) {
    throw new Error(`macOS shell sources directory not found: ${sourcesDir}`)
  }
  const files = readdirSync(sourcesDir)
    .filter((name) => name.endsWith('.swift'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (files.length === 0) {
    throw new Error(`No Swift source files found in ${sourcesDir}`)
  }
  let manifest = ''
  for (const name of files) {
    const digest = createHash('sha256')
      .update(readFileSync(join(sourcesDir, name)))
      .digest('hex')
      .toLowerCase()
    manifest += `${digest}  ${name}\n`
  }
  return createHash('sha256').update(manifest, 'utf8').digest('hex').toLowerCase()
}

export function isMacosShellUpToDate(binPath: string, sourcesDir: string): boolean {
  const stampPath = `${binPath}.sha256`
  if (!existsSync(binPath) || !existsSync(stampPath)) return false
  try {
    accessSync(binPath, constants.X_OK)
    const stamp = readFileSync(stampPath, 'utf8').trim().toLowerCase()
    const expected = computeMacosShellSourceHash(sourcesDir)
    return stamp === expected
  } catch {
    return false
  }
}

export function detectLocalSwiftc(): boolean {
  if (process.platform !== 'darwin') return false
  if (!existsSync('/usr/bin/swiftc')) return false
  try {
    execFileSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore', timeout: 3000 })
    return true
  } catch {
    return false
  }
}

/**
 * Fail-closed fallback downloader for end-user Macs without `swiftc` installed.
 * Always enforces HTTPS-only URLs, hardcoded SHA-256 verification on both archive and binary,
 * pure-Node safe ZIP extraction, and atomic placement.
 */
export async function downloadPrebuiltMacosShell(
  bootstrap: RuntimeBootstrapManager,
  mirrorPrefix: string,
  onProgress: (progress: BootstrapProgress) => void,
  releaseOverride: MacosShellReleaseConfig = PINNED_MACOS_SHELL_RELEASE
): Promise<string> {
  const canonicalUrl = `https://github.com/${releaseOverride.repo}/releases/download/${releaseOverride.tag}/${releaseOverride.archiveFile}`
  const safeUrl = RuntimeBootstrapManager.applyMirror(canonicalUrl, mirrorPrefix)

  if (!/^[0-9a-f]{64}$/i.test(releaseOverride.archiveSha256)) {
    throw new Error(
      '未检测到本机 swiftc，且当前源码尚未固定 prebuilt macOS 悬浮壳 SHA-256 摘要（fail-closed 已拦截下载）。请先运行 `xcode-select --install` 以启用本机零依赖编译，或等待带固定摘要的正式 Release。'
    )
  }
  if (!/^[0-9a-f]{64}$/i.test(releaseOverride.executableSha256)) {
    throw new Error(
      'macOS prebuilt shell executable SHA-256 digest is not pinned (fail-closed).'
    )
  }

  const stagingDir = join(bootstrap.dataRoot, `staging-macos-shell-${Date.now()}`)
  const zipPath = join(stagingDir, releaseOverride.archiveFile)
  const unpackDir = join(stagingDir, 'unpacked')
  const targetBin = bootstrap.macosShellBinaryPath()

  try {
    mkdirSync(stagingDir, { recursive: true })
    onProgress({ phase: 'downloading', label: '下载 macOS 悬浮壳', percent: 0 })
    await RuntimeBootstrapManager.downloadHttpsFile(safeUrl, zipPath, (pct) => {
      onProgress({ phase: 'downloading', label: `${pct}%`, percent: pct })
    })

    onProgress({ phase: 'verifying', label: '校验 ZIP SHA-256', percent: 99 })
    RuntimeBootstrapManager.assertPinnedSha256(
      zipPath,
      releaseOverride.archiveSha256,
      releaseOverride.archiveFile
    )

    onProgress({ phase: 'extracting', label: '安全解压 macOS 悬浮壳', percent: 99 })
    extractZipFileSafe(zipPath, unpackDir)

    const nested = join(unpackDir, 'bin', 'orca-live2d-pet-macos')
    const flat = join(unpackDir, 'orca-live2d-pet-macos')
    const binSource = existsSync(nested) ? nested : existsSync(flat) ? flat : null
    if (!binSource) {
      throw new Error('Release archive did not contain orca-live2d-pet-macos')
    }

    RuntimeBootstrapManager.assertPinnedSha256(
      binSource,
      releaseOverride.executableSha256,
      'orca-live2d-pet-macos'
    )

    mkdirSync(dirname(targetBin), { recursive: true })
    const tmpBin = `${targetBin}.tmp`
    copyFileSync(binSource, tmpBin)
    chmodSync(tmpBin, 0o755)
    try {
      renameSync(tmpBin, targetBin)
    } catch {
      copyFileSync(binSource, targetBin)
      chmodSync(targetBin, 0o755)
      rmSync(tmpBin, { force: true })
    }

    onProgress({ phase: 'done', label: '就绪', percent: 100 })
    return targetBin
  } finally {
    try {
      rmSync(stagingDir, { recursive: true, force: true })
    } catch {}
  }
}

export function createEmptyOverlayStatus(): MacosOverlayStatusSnapshot {
  return {
    running: false,
    building: false,
    pid: null,
    windowId: null,
    mode: null,
    visible: false,
    ignoresMouseEvents: true,
    modelId: '',
    modelLoaded: false,
    webglActive: false,
    webglErrorCount: 0,
    frontmostBundleId: '',
    buildMessage: '',
    error: ''
  }
}

interface PendingWaiter<T> {
  resolve: (value: T) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * Manages the single-instance lifecycle and bidirectional NDJSON IPC channel for the
 * native macOS Swift transparent floating Live2D overlay process.
 */
export class MacosOverlayManager {
  private readonly bootstrap: RuntimeBootstrapManager
  private readonly log: (message: string) => void
  private readonly pidFilePath: string
  private readonly sourcesDir: string
  private readonly buildScriptPath: string

  private child: ChildProcess | null = null
  private stoppingIntentionally = false
  private forceKillTimer: ReturnType<typeof setTimeout> | null = null
  private parser: NdjsonLineParser | null = null
  private callbacks: MacosOverlayEventCallbacks = {}
  private status: MacosOverlayStatusSnapshot = createEmptyOverlayStatus()
  private lastFrame: { x: number; y: number; w: number; h: number } | null = null
  private lastZoomPct = 100
  private reqCounter = 0
  private pendingHealth = new Map<string, PendingWaiter<OverlayHealthResult>>()
  private pendingProbes = new Map<string, PendingWaiter<OverlayProbeHitResult>>()

  constructor(bootstrap: RuntimeBootstrapManager, logger: (message: string) => void) {
    this.bootstrap = bootstrap
    this.log = logger
    this.pidFilePath = join(bootstrap.runtimeDir, 'macos-overlay.pid')
    this.sourcesDir = join(bootstrap.pluginRoot, 'shell-macos', 'Sources')
    this.buildScriptPath = join(bootstrap.pluginRoot, 'shell-macos', 'build.sh')
  }

  getCachedStatus(): MacosOverlayStatusSnapshot {
    return { ...this.status }
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null)
  }

  private emitStatus(): void {
    this.callbacks.onStatusChange?.(this.getCachedStatus())
  }

  private cleanupStalePidFile(): void {
    if (!existsSync(this.pidFilePath)) return
    try {
      const raw = readFileSync(this.pidFilePath, 'utf8').trim()
      const stalePid = Number.parseInt(raw, 10)
      if (Number.isInteger(stalePid) && stalePid > 1 && stalePid !== process.pid) {
        try {
          const comm = execFileSync('/bin/ps', ['-p', String(stalePid), '-o', 'comm='], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 2000
          }).trim()
          if (comm.includes('orca-live2d-pet-macos')) {
            this.log(`stopping stale macOS overlay pid=${stalePid}`)
            process.kill(stalePid, 'SIGTERM')
          }
        } catch {
          // Process already gone.
        }
      }
      rmSync(this.pidFilePath, { force: true })
    } catch {
      // Non-fatal stale PID cleanup.
    }
  }

  private writePidFile(pid: number | undefined): void {
    if (!pid) return
    try {
      mkdirSync(dirname(this.pidFilePath), { recursive: true })
      writeFileSync(this.pidFilePath, `${pid}\n`, 'utf8')
    } catch {}
  }

  private removePidFile(): void {
    try {
      rmSync(this.pidFilePath, { force: true })
    } catch {}
  }

  async ensureBinary(
    mirrorPrefix: string,
    opts: { forceRebuild?: boolean; onStatus?: (msg: string) => void } = {}
  ): Promise<string> {
    if (process.platform !== 'darwin') {
      throw new Error('macOS transparent floating shell is only available on macOS.')
    }

    const binPath = this.bootstrap.macosShellBinaryPath()
    if (!opts.forceRebuild && isMacosShellUpToDate(binPath, this.sourcesDir)) {
      return binPath
    }

    this.status.building = true
    this.status.error = ''
    this.status.buildMessage = '正在编译 macOS 原生透明悬浮壳…'
    opts.onStatus?.(this.status.buildMessage)
    this.emitStatus()

    try {
      if (detectLocalSwiftc() && existsSync(this.buildScriptPath)) {
        await new Promise<void>((resolvePromise, reject) => {
          const args = [this.buildScriptPath, '--out', binPath]
          if (opts.forceRebuild) args.push('--force')
          const proc = spawn('/bin/bash', args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env }
          })
          let stderr = ''
          let stdout = ''
          proc.stdout?.on('data', (c: Buffer) => {
            stdout += c.toString('utf8')
          })
          proc.stderr?.on('data', (c: Buffer) => {
            stderr += c.toString('utf8')
          })
          proc.on('error', reject)
          proc.on('exit', (code) => {
            if (code === 0) {
              this.log(`macOS shell build ok: ${stdout.trim()}`)
              resolvePromise()
            } else {
              reject(new Error(`swiftc build failed (code ${String(code)}): ${stderr.trim() || stdout.trim()}`))
            }
          })
        })
        this.status.building = false
        this.status.buildMessage = ''
        this.emitStatus()
        return binPath
      }

      this.status.buildMessage = '未检测到本机 swiftc，尝试下载预编译 universal 悬浮壳…'
      opts.onStatus?.(this.status.buildMessage)
      this.emitStatus()
      const downloaded = await downloadPrebuiltMacosShell(
        this.bootstrap,
        mirrorPrefix,
        (progress) => {
          this.status.buildMessage = progress.label
          opts.onStatus?.(progress.label)
          this.emitStatus()
        }
      )
      this.status.building = false
      this.status.buildMessage = ''
      this.emitStatus()
      return downloaded
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.status.building = false
      this.status.buildMessage = ''
      this.status.error = msg
      this.emitStatus()
      throw err
    }
  }

  start(opts: MacosOverlayLaunchOptions, callbacks: MacosOverlayEventCallbacks = {}): boolean {
    this.callbacks = callbacks
    if (this.isRunning()) {
      this.setMode(opts.mode)
      return true
    }

    this.cleanupStalePidFile()
    this.stoppingIntentionally = false

    const args = [
      '--web-dir',
      opts.webDir,
      '--models-dir',
      opts.modelsDir,
      '--parent-pid',
      String(process.pid),
      '--mode',
      opts.mode,
      '--zoom',
      (Math.max(60, Math.min(160, opts.zoomPct)) / 100).toFixed(2)
    ]
    if (opts.customModelDir) {
      args.push('--custom-model-dir', opts.customModelDir)
    }
    if (typeof opts.posX === 'number' && Number.isFinite(opts.posX)) {
      args.push('--pos-x', String(Math.round(opts.posX)))
    }
    if (typeof opts.posY === 'number' && Number.isFinite(opts.posY)) {
      args.push('--pos-y', String(Math.round(opts.posY)))
    }
    if (typeof opts.orcaPid === 'number' && opts.orcaPid > 1) {
      args.push('--orca-pid', String(opts.orcaPid))
    }
    if (opts.orcaBundleId) {
      args.push('--orca-bundle-id', opts.orcaBundleId)
    }

    const proc = spawn(opts.binPath, args, {
      stdio: ['pipe', 'pipe', 'pipe']
    })

    this.child = proc
    this.lastZoomPct = Math.max(60, Math.min(160, Math.round(opts.zoomPct)))
    this.status = {
      ...createEmptyOverlayStatus(),
      running: true,
      pid: proc.pid ?? null,
      mode: opts.mode,
      visible: opts.mode === 'desktop-all',
      webglActive: opts.mode === 'desktop-all'
    }
    this.writePidFile(proc.pid)
    this.emitStatus()

    const parser = new NdjsonLineParser(
      (msg) => this.handleIncomingMessage(msg),
      (line, err) => this.log(`macOS overlay malformed stdout: ${line.slice(0, 120)} (${String(err)})`)
    )
    this.parser = parser

    proc.stdout?.on('data', (chunk: Buffer) => {
      parser.push(chunk)
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text) this.log(text)
    })
    proc.on('error', (err) => {
      this.log(`macOS overlay spawn error: ${String(err)}`)
      this.status.error = String(err)
      this.emitStatus()
    })
    proc.on('exit', (code, signal) => {
      this.log(`macOS overlay exited code=${String(code)} signal=${String(signal)}`)
      if (this.forceKillTimer) {
        clearTimeout(this.forceKillTimer)
        this.forceKillTimer = null
      }
      this.rejectAllPending(new Error('macOS overlay process exited'))
      this.removePidFile()
      const wasActive = this.child === proc
      if (wasActive) {
        this.child = null
        this.parser = null
        const prevError = this.status.error
        this.status = {
          ...createEmptyOverlayStatus(),
          error: this.stoppingIntentionally ? '' : prevError
        }
        this.emitStatus()
        if (!this.stoppingIntentionally) {
          this.callbacks.onUnexpectedExit?.(code, signal)
        }
      }
    })

    return true
  }

  private rejectAllPending(err: Error): void {
    for (const waiter of this.pendingHealth.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(err)
    }
    this.pendingHealth.clear()
    for (const waiter of this.pendingProbes.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(err)
    }
    this.pendingProbes.clear()
  }

  private handleIncomingMessage(msg: Record<string, unknown>): void {
    const type = typeof msg.type === 'string' ? msg.type : ''
    switch (type) {
      case 'ready':
        if (typeof msg.pid === 'number') this.status.pid = msg.pid
        if (typeof msg.windowId === 'number') this.status.windowId = msg.windowId
        if (msg.mode === 'desktop-all' || msg.mode === 'desktop-orca') {
          this.status.mode = msg.mode
        }
        if (typeof msg.visible === 'boolean') this.status.visible = msg.visible
        if (typeof msg.ignoresMouseEvents === 'boolean') {
          this.status.ignoresMouseEvents = msg.ignoresMouseEvents
        }
        if (typeof msg.frontmostBundleId === 'string') {
          this.status.frontmostBundleId = msg.frontmostBundleId
        }
        if (typeof msg.zoomPct === 'number') this.lastZoomPct = Math.round(msg.zoomPct)
        if (msg.frame && typeof msg.frame === 'object') {
          const f = msg.frame as Record<string, unknown>
          if (
            typeof f.x === 'number' &&
            typeof f.y === 'number' &&
            typeof f.w === 'number' &&
            typeof f.h === 'number'
          ) {
            this.lastFrame = { x: f.x, y: f.y, w: f.w, h: f.h }
          }
        }
        this.emitStatus()
        break

      case 'visibility':
        if (typeof msg.visible === 'boolean') this.status.visible = msg.visible
        if (typeof msg.webglActive === 'boolean') this.status.webglActive = msg.webglActive
        if (msg.mode === 'desktop-all' || msg.mode === 'desktop-orca') {
          this.status.mode = msg.mode
        }
        if (typeof msg.windowId === 'number') this.status.windowId = msg.windowId
        if (typeof msg.ignoresMouseEvents === 'boolean') {
          this.status.ignoresMouseEvents = msg.ignoresMouseEvents
        }
        if (typeof msg.frontmostBundleId === 'string') {
          this.status.frontmostBundleId = msg.frontmostBundleId
        }
        this.emitStatus()
        break

      case 'modelLoaded':
        this.status.modelLoaded = Boolean(msg.ok)
        if (typeof msg.modelId === 'string') this.status.modelId = msg.modelId
        if (typeof msg.webglErrorCount === 'number') {
          this.status.webglErrorCount = msg.webglErrorCount
        }
        if (typeof msg.windowId === 'number') this.status.windowId = msg.windowId
        this.status.error = typeof msg.error === 'string' ? msg.error : ''
        this.emitStatus()
        break

      case 'position':
        if (typeof msg.x === 'number' && typeof msg.y === 'number') {
          this.callbacks.onPosition?.({ x: Math.round(msg.x), y: Math.round(msg.y) })
        }
        if (msg.frame && typeof msg.frame === 'object') {
          const f = msg.frame as Record<string, unknown>
          if (
            typeof f.x === 'number' &&
            typeof f.y === 'number' &&
            typeof f.w === 'number' &&
            typeof f.h === 'number'
          ) {
            this.lastFrame = { x: f.x, y: f.y, w: f.w, h: f.h }
          }
        }
        break

      case 'resetPositionAck':
        if (typeof msg.x === 'number' && typeof msg.y === 'number') {
          this.callbacks.onResetPositionAck?.({ x: Math.round(msg.x), y: Math.round(msg.y) })
        }
        break

      case 'zoom':
        if (typeof msg.zoomPct === 'number') {
          this.lastZoomPct = Math.round(msg.zoomPct)
          this.callbacks.onZoom?.(this.lastZoomPct)
        }
        break

      case 'switchMode':
        if (typeof msg.mode === 'string') {
          this.callbacks.onSwitchMode?.(msg.mode)
        }
        break

      case 'selectModel':
        if (typeof msg.modelId === 'string') {
          this.callbacks.onSelectModel?.(msg.modelId)
        }
        break

      case 'selectPersona':
        if (typeof msg.persona === 'string') {
          this.callbacks.onSelectPersona?.(msg.persona)
        }
        break

      case 'selectTarget':
        if (typeof msg.mode === 'string') {
          this.callbacks.onSelectTarget?.({
            mode: msg.mode,
            botName: typeof msg.botName === 'string' ? msg.botName : undefined,
            sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : undefined
          })
        }
        break

      case 'openTarget':
        this.callbacks.onOpenTarget?.({
          workspaceId: typeof msg.workspaceId === 'string' ? msg.workspaceId : undefined,
          sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : undefined,
          botName: typeof msg.botName === 'string' ? msg.botName : undefined
        })
        break

      case 'replyDismissed':
        this.callbacks.onReplyDismissed?.({
          id: typeof msg.id === 'string' ? msg.id : undefined,
          botName: typeof msg.botName === 'string' ? msg.botName : undefined
        })
        break

      case 'log': {
        const level = typeof msg.level === 'string' ? msg.level : 'info'
        const text = typeof msg.message === 'string' ? msg.message : ''
        this.log(`[overlay:${level}] ${text}`)
        break
      }

      case 'health': {
        const reqId = typeof msg.requestId === 'string' ? msg.requestId : ''
        if (typeof msg.windowId === 'number') this.status.windowId = msg.windowId
        if (msg.mode === 'desktop-all' || msg.mode === 'desktop-orca') this.status.mode = msg.mode
        if (typeof msg.visible === 'boolean') this.status.visible = msg.visible
        if (typeof msg.ignoresMouseEvents === 'boolean') {
          this.status.ignoresMouseEvents = msg.ignoresMouseEvents
        }
        if (typeof msg.modelId === 'string') this.status.modelId = msg.modelId
        if (typeof msg.modelLoaded === 'boolean') this.status.modelLoaded = msg.modelLoaded
        if (typeof msg.webglActive === 'boolean') this.status.webglActive = msg.webglActive
        if (typeof msg.webglErrorCount === 'number') {
          this.status.webglErrorCount = msg.webglErrorCount
        }
        if (typeof msg.frontmostBundleId === 'string') {
          this.status.frontmostBundleId = msg.frontmostBundleId
        }
        if (typeof msg.zoomPct === 'number') this.lastZoomPct = Math.round(msg.zoomPct)
        if (msg.frame && typeof msg.frame === 'object') {
          const f = msg.frame as Record<string, unknown>
          if (
            typeof f.x === 'number' &&
            typeof f.y === 'number' &&
            typeof f.w === 'number' &&
            typeof f.h === 'number'
          ) {
            this.lastFrame = { x: f.x, y: f.y, w: f.w, h: f.h }
          }
        }
        const waiter = this.pendingHealth.get(reqId)
        if (waiter) {
          this.pendingHealth.delete(reqId)
          clearTimeout(waiter.timer)
          waiter.resolve({
            ...this.getCachedStatus(),
            frame: this.lastFrame,
            zoomPct: this.lastZoomPct,
            ...(typeof msg.effectiveState === 'string' ? { effectiveState: msg.effectiveState } : {}),
            ...(typeof msg.targetMode === 'string' ? { targetMode: msg.targetMode } : {}),
            ...(typeof msg.pinnedBotName === 'string' ? { pinnedBotName: msg.pinnedBotName } : {}),
            ...(typeof msg.bubbleVisible === 'boolean' ? { bubbleVisible: msg.bubbleVisible } : {}),
            ...(typeof msg.bubbleText === 'string' ? { bubbleText: msg.bubbleText } : {}),
            ...(typeof msg.bubbleKind === 'string' ? { bubbleKind: msg.bubbleKind } : {}),
            ...(typeof msg.bubbleScrollHeight === 'number'
              ? { bubbleScrollHeight: msg.bubbleScrollHeight }
              : {}),
            ...(typeof msg.bubbleClientHeight === 'number'
              ? { bubbleClientHeight: msg.bubbleClientHeight }
              : {}),
            ...(typeof msg.bubbleScrollTop === 'number'
              ? { bubbleScrollTop: msg.bubbleScrollTop }
              : {}),
            ...(typeof msg.bubbleHasOverflow === 'boolean'
              ? { bubbleHasOverflow: msg.bubbleHasOverflow }
              : {}),
            ...(typeof msg.bubbleAutoHidePaused === 'boolean'
              ? { bubbleAutoHidePaused: msg.bubbleAutoHidePaused }
              : {}),
            ...(typeof msg.bubbleHovered === 'boolean'
              ? { bubbleHovered: msg.bubbleHovered }
              : {}),
            ...(msg.bubbleRect === null
              ? { bubbleRect: null }
              : msg.bubbleRect &&
                  typeof msg.bubbleRect === 'object' &&
                  typeof (msg.bubbleRect as Record<string, unknown>).x === 'number' &&
                  typeof (msg.bubbleRect as Record<string, unknown>).y === 'number' &&
                  typeof (msg.bubbleRect as Record<string, unknown>).w === 'number' &&
                  typeof (msg.bubbleRect as Record<string, unknown>).h === 'number'
                ? {
                    bubbleRect: {
                      x: (msg.bubbleRect as Record<string, number>).x,
                      y: (msg.bubbleRect as Record<string, number>).y,
                      w: (msg.bubbleRect as Record<string, number>).w,
                      h: (msg.bubbleRect as Record<string, number>).h
                    }
                  }
                : {}),
            ...(msg.bubbleOpenBtnRect === null
              ? { bubbleOpenBtnRect: null }
              : msg.bubbleOpenBtnRect &&
                  typeof msg.bubbleOpenBtnRect === 'object' &&
                  typeof (msg.bubbleOpenBtnRect as Record<string, unknown>).x === 'number' &&
                  typeof (msg.bubbleOpenBtnRect as Record<string, unknown>).y === 'number' &&
                  typeof (msg.bubbleOpenBtnRect as Record<string, unknown>).w === 'number' &&
                  typeof (msg.bubbleOpenBtnRect as Record<string, unknown>).h === 'number'
                ? {
                    bubbleOpenBtnRect: {
                      x: (msg.bubbleOpenBtnRect as Record<string, number>).x,
                      y: (msg.bubbleOpenBtnRect as Record<string, number>).y,
                      w: (msg.bubbleOpenBtnRect as Record<string, number>).w,
                      h: (msg.bubbleOpenBtnRect as Record<string, number>).h
                    }
                  }
                : {}),
            ...(msg.bubbleCloseBtnRect === null
              ? { bubbleCloseBtnRect: null }
              : msg.bubbleCloseBtnRect &&
                  typeof msg.bubbleCloseBtnRect === 'object' &&
                  typeof (msg.bubbleCloseBtnRect as Record<string, unknown>).x === 'number' &&
                  typeof (msg.bubbleCloseBtnRect as Record<string, unknown>).y === 'number' &&
                  typeof (msg.bubbleCloseBtnRect as Record<string, unknown>).w === 'number' &&
                  typeof (msg.bubbleCloseBtnRect as Record<string, unknown>).h === 'number'
                ? {
                    bubbleCloseBtnRect: {
                      x: (msg.bubbleCloseBtnRect as Record<string, number>).x,
                      y: (msg.bubbleCloseBtnRect as Record<string, number>).y,
                      w: (msg.bubbleCloseBtnRect as Record<string, number>).w,
                      h: (msg.bubbleCloseBtnRect as Record<string, number>).h
                    }
                  }
                : {}),
            ...(typeof msg.idleCuteActive === 'boolean'
              ? { idleCuteActive: msg.idleCuteActive }
              : {}),
            ...(typeof msg.idleCuteAct === 'string' ? { idleCuteAct: msg.idleCuteAct } : {}),
            ...(typeof msg.idleCuteCount === 'number'
              ? { idleCuteCount: msg.idleCuteCount }
              : {}),
            ...(typeof msg.modelRotationDeg === 'number'
              ? { modelRotationDeg: msg.modelRotationDeg }
              : {}),
            ...(typeof msg.workingAnimActive === 'boolean'
              ? { workingAnimActive: msg.workingAnimActive }
              : {}),
            ...(typeof msg.workingPhase === 'string' ? { workingPhase: msg.workingPhase } : {}),
            ...(typeof msg.workingPropsMounted === 'boolean'
              ? { workingPropsMounted: msg.workingPropsMounted }
              : {}),
            ...(typeof msg.activeWorkerCount === 'number'
              ? { activeWorkerCount: msg.activeWorkerCount }
              : {}),
            ...(typeof msg.needsConfirm === 'boolean' ? { needsConfirm: msg.needsConfirm } : {}),
            ...(typeof msg.needsYouCount === 'number' ? { needsYouCount: msg.needsYouCount } : {}),
            ...(typeof msg.confirmMinimized === 'boolean'
              ? { confirmMinimized: msg.confirmMinimized }
              : {}),
            ...(typeof msg.confirmKey === 'string' ? { confirmKey: msg.confirmKey } : {}),
            ...(typeof msg.confirmRequiresAttention === 'boolean'
              ? { confirmRequiresAttention: msg.confirmRequiresAttention }
              : {})
          })
        }
        break
      }

      case 'probeHitResult': {
        const reqId = typeof msg.requestId === 'string' ? msg.requestId : ''
        if (typeof msg.ignoresMouseEvents === 'boolean') {
          this.status.ignoresMouseEvents = msg.ignoresMouseEvents
        }
        const waiter = this.pendingProbes.get(reqId)
        if (waiter) {
          this.pendingProbes.delete(reqId)
          clearTimeout(waiter.timer)
          waiter.resolve({
            ok: Boolean(msg.ok),
            hit: Boolean(msg.hit),
            alpha: typeof msg.alpha === 'number' ? msg.alpha : 0,
            ignoresMouseEvents: Boolean(msg.ignoresMouseEvents),
            windowId: typeof msg.windowId === 'number' ? msg.windowId : this.status.windowId,
            ...(typeof msg.error === 'string' && msg.error ? { error: msg.error } : {})
          })
        }
        break
      }

      default:
        break
    }
  }

  private sendRaw(payload: Record<string, unknown>): boolean {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed || this.child.exitCode !== null) {
      return false
    }
    try {
      this.child.stdin.write(serializeNdjson(payload))
      return true
    } catch {
      return false
    }
  }

  pushState(payload: Record<string, unknown>): boolean {
    return this.sendRaw({ type: 'state', ...payload })
  }

  setMode(mode: MacosDisplayMode): boolean {
    if (this.status.running) {
      this.status.mode = mode
      this.emitStatus()
    }
    return this.sendRaw({ type: 'setMode', mode })
  }

  setZoom(zoomPct: number): boolean {
    const clamped = Math.max(60, Math.min(160, Math.round(zoomPct)))
    this.lastZoomPct = clamped
    return this.sendRaw({ type: 'setZoom', zoomPct: clamped })
  }

  resetPosition(): boolean {
    return this.sendRaw({ type: 'resetPosition' })
  }

  triggerDemo(state: DemoStateCommand, extra: { text?: string; botName?: string } = {}): boolean {
    return this.sendRaw({
      type: 'demo',
      state,
      ...(extra.text ? { text: extra.text } : {}),
      ...(extra.botName ? { botName: extra.botName } : {})
    })
  }

  interactBubble(
    opts: {
      deltaY?: number
      hover?: boolean
      close?: boolean
      expand?: boolean
      clickAt?: { x: number; y: number }
    } = {}
  ): boolean {
    const validClickAt =
      opts.clickAt &&
      typeof opts.clickAt.x === 'number' &&
      Number.isFinite(opts.clickAt.x) &&
      typeof opts.clickAt.y === 'number' &&
      Number.isFinite(opts.clickAt.y)
        ? { x: opts.clickAt.x, y: opts.clickAt.y }
        : undefined
    return this.sendRaw({
      type: 'bubbleAction',
      ...(typeof opts.deltaY === 'number' && Number.isFinite(opts.deltaY)
        ? { deltaY: opts.deltaY }
        : {}),
      ...(typeof opts.hover === 'boolean' ? { hover: opts.hover } : {}),
      ...(typeof opts.close === 'boolean' ? { close: opts.close } : {}),
      ...(typeof opts.expand === 'boolean' ? { expand: opts.expand } : {}),
      ...(validClickAt ? { clickAt: validClickAt } : {})
    })
  }

  queryHealth(timeoutMs = 5000): Promise<OverlayHealthResult> {
    if (!this.isRunning()) {
      return Promise.resolve({
        ...this.getCachedStatus(),
        frame: this.lastFrame,
        zoomPct: this.lastZoomPct
      })
    }
    const requestId = `h-${++this.reqCounter}-${Date.now()}`
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pendingHealth.delete(requestId)
        reject(new Error('Overlay healthCheck timed out'))
      }, timeoutMs)
      this.pendingHealth.set(requestId, { resolve: resolvePromise, reject, timer })
      if (!this.sendRaw({ type: 'healthCheck', requestId })) {
        this.pendingHealth.delete(requestId)
        clearTimeout(timer)
        resolvePromise({
          ...this.getCachedStatus(),
          frame: this.lastFrame,
          zoomPct: this.lastZoomPct
        })
      }
    })
  }

  probeHit(lx: number, ly: number, timeoutMs = 5000): Promise<OverlayProbeHitResult> {
    if (!this.isRunning()) {
      return Promise.resolve({
        ok: false,
        hit: false,
        alpha: 0,
        ignoresMouseEvents: true,
        windowId: null,
        error: 'Overlay process is not running'
      })
    }
    const requestId = `p-${++this.reqCounter}-${Date.now()}`
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pendingProbes.delete(requestId)
        reject(new Error('Overlay probeHit timed out'))
      }, timeoutMs)
      this.pendingProbes.set(requestId, { resolve: resolvePromise, reject, timer })
      if (!this.sendRaw({ type: 'probeHit', requestId, lx, ly })) {
        this.pendingProbes.delete(requestId)
        clearTimeout(timer)
        resolvePromise({
          ok: false,
          hit: false,
          alpha: 0,
          ignoresMouseEvents: true,
          windowId: null,
          error: 'Failed to write probeHit IPC message'
        })
      }
    })
  }

  stop(): void {
    this.stoppingIntentionally = true
    if (this.forceKillTimer) {
      clearTimeout(this.forceKillTimer)
      this.forceKillTimer = null
    }
    this.rejectAllPending(new Error('macOS overlay stopped'))

    const proc = this.child
    this.child = null
    this.parser = null
    this.status = createEmptyOverlayStatus()
    this.removePidFile()
    this.emitStatus()

    if (!proc) return
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(serializeNdjson({ type: 'quit' }))
        proc.stdin.end()
      }
    } catch {}

    try {
      proc.kill('SIGTERM')
    } catch {}

    const killTimer = setTimeout(() => {
      try {
        if (proc.exitCode === null && !proc.killed) {
          proc.kill('SIGKILL')
        }
      } catch {}
    }, 350)
    if (typeof killTimer.unref === 'function') {
      killTimer.unref()
    }
    this.forceKillTimer = killTimer
    proc.once('exit', () => {
      clearTimeout(killTimer)
      if (this.forceKillTimer === killTimer) {
        this.forceKillTimer = null
      }
    })
  }
}

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { RuntimeBootstrapManager } from './bootstrap-manager'
import {
  computeMacosShellSourceHash,
  downloadPrebuiltMacosShell,
  isMacosShellUpToDate,
  MacosOverlayManager,
  NdjsonLineParser,
  serializeNdjson
} from './macos-overlay'
import { resolveEffectiveDisplayMode, StateMapper } from './types'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')

function withTempDir(fn: (dir: string) => void | Promise<void>): void | Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orca-l2d-macos-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    const res = fn(dir)
    if (res && typeof (res as Promise<void>).then === 'function') {
      return (res as Promise<void>).finally(cleanup)
    }
    cleanup()
  } catch (err) {
    cleanup()
    throw err
  }
}

describe('macOS v0.3.0 displayMode resolution', () => {
  test('supports sidebar, desktop-all, and desktop-orca on darwin', () => {
    assert.equal(resolveEffectiveDisplayMode('sidebar', 'darwin'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('desktop-all', 'darwin'), 'desktop-all')
    assert.equal(resolveEffectiveDisplayMode('desktop-orca', 'darwin'), 'desktop-orca')
    assert.equal(resolveEffectiveDisplayMode('auto', 'darwin'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('overlay', 'darwin'), 'sidebar')
  })

  test('falls back cleanly on win32 and linux', () => {
    assert.equal(resolveEffectiveDisplayMode('desktop-all', 'win32'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('desktop-orca', 'win32'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('overlay', 'win32'), 'overlay')
    assert.equal(resolveEffectiveDisplayMode('auto', 'win32'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('desktop-all', 'linux'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('overlay', 'linux'), 'sidebar')
  })

  test('normalizes MacosOverlayPrefs with zoom clamping', () => {
    const p1 = StateMapper.normalizeMacosOverlayPrefs({ posX: 120.7, posY: 44.2, zoomPct: 300 })
    assert.equal(p1.posX, 121)
    assert.equal(p1.posY, 44)
    assert.equal(p1.zoomPct, 160)

    const p2 = StateMapper.normalizeMacosOverlayPrefs({ zoomPct: 10 })
    assert.equal(p2.posX, undefined)
    assert.equal(p2.posY, undefined)
    assert.equal(p2.zoomPct, 60)
  })
})

describe('NDJSON protocol parser', () => {
  test('handles chunk boundaries, CRLF, unicode, empty lines, and malformed JSON', () => {
    const received: Record<string, unknown>[] = []
    const malformed: string[] = []
    const parser = new NdjsonLineParser(
      (msg) => received.push(msg),
      (line) => malformed.push(line)
    )

    const msg1 = serializeNdjson({ type: 'ready', label: '大肥鱼', windowId: 42 })
    const msg2 = serializeNdjson({ type: 'position', x: 100, y: 200 })

    // Split mid-JSON and include blank/CRLF/invalid lines.
    parser.push(msg1.slice(0, 12))
    parser.push(`${msg1.slice(12).replace('\n', '\r\n')}\r\n{bad json\n`)
    parser.push(`123\n${msg2}`)

    assert.equal(received.length, 2)
    assert.deepEqual(received[0], { type: 'ready', label: '大肥鱼', windowId: 42 })
    assert.deepEqual(received[1], { type: 'position', x: 100, y: 200 })
    assert.equal(malformed.length, 2)
  })
})

describe('macOS shell SHA-256 source stamp', () => {
  test('detects matching stamp and invalidates on source edit', () => {
    withTempDir((dir) => {
      const srcDir = join(dir, 'Sources')
      const binPath = join(dir, 'orca-live2d-pet-macos')
      mkdirSync(srcDir, { recursive: true })
      writeFileSync(join(srcDir, 'A.swift'), 'let a = 1\n', 'utf8')
      writeFileSync(join(srcDir, 'B.swift'), 'let b = 2\n', 'utf8')
      writeFileSync(binPath, '#!/bin/sh\nexit 0\n', 'utf8')
      chmodSync(binPath, 0o755)

      const h1 = computeMacosShellSourceHash(srcDir)
      writeFileSync(`${binPath}.sha256`, `${h1}\n`, 'utf8')
      assert.equal(isMacosShellUpToDate(binPath, srcDir), true)

      writeFileSync(join(srcDir, 'B.swift'), 'let b = 3\n', 'utf8')
      const h2 = computeMacosShellSourceHash(srcDir)
      assert.notEqual(h1, h2)
      assert.equal(isMacosShellUpToDate(binPath, srcDir), false)
    })
  })
})

describe('MacosOverlayManager lifecycle & fail-closed prebuilt fallback', () => {
  test('fails closed when prebuilt macOS release SHA-256 is unset or mirror is non-HTTPS', async () => {
    const bootstrap = new RuntimeBootstrapManager(PLUGIN_ROOT, '0.3.0', () => {})
    await assert.rejects(
      downloadPrebuiltMacosShell(bootstrap, 'http://insecure.local/', () => {}),
      /https/i
    )
    await assert.rejects(
      downloadPrebuiltMacosShell(bootstrap, '', () => {}, {
        repo: 'TianJingyu/orca-live2d-pet-mac',
        tag: 'v0.3.0',
        archiveFile: 'orca-live2d-pet-macos-universal.zip',
        archiveSha256: '',
        executableSha256: ''
      }),
      /fail-closed|SHA-256/i
    )
  })

  test('starts single mock NDJSON process, answers health/probeHit, and exits cleanly', async () => {
    await withTempDir(async (dir) => {
      const mockBin = join(dir, 'mock-overlay.sh')
      const script = [
        '#!/bin/sh',
        `exec "${process.execPath}" -e '`,
        'const rl = require("readline").createInterface({ input: process.stdin });',
        'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'out({ type: "ready", pid: process.pid, windowId: 777, mode: "desktop-all", visible: true, ignoresMouseEvents: true, zoomPct: 100, frame: { x: 10, y: 20, w: 320, h: 390 } });',
        'rl.on("line", (line) => {',
        '  const m = JSON.parse(line);',
        '  if (m.type === "healthCheck") out({ type: "health", requestId: m.requestId, pid: process.pid, windowId: 777, mode: "desktop-all", visible: true, ignoresMouseEvents: true, modelId: "ds-h-v3", modelLoaded: true, webglActive: true, webglErrorCount: 0, zoomPct: 100, frame: { x: 10, y: 20, w: 320, h: 390 } });',
        '  if (m.type === "probeHit") out({ type: "probeHitResult", requestId: m.requestId, ok: true, hit: m.lx > 0.2, alpha: m.lx > 0.2 ? 255 : 0, ignoresMouseEvents: m.lx <= 0.2, windowId: 777 });',
        '  if (m.type === "quit") process.exit(0);',
        '});',
        "'"
      ].join('\n')
      writeFileSync(mockBin, script, 'utf8')
      chmodSync(mockBin, 0o755)

      const bootstrap = new RuntimeBootstrapManager(PLUGIN_ROOT, '0.3.0', () => {})
      const mgr = new MacosOverlayManager(bootstrap, () => {})
      const started = mgr.start({
        binPath: mockBin,
        webDir: join(PLUGIN_ROOT, 'web'),
        modelsDir: bootstrap.resolveModelsDir(),
        customModelDir: '',
        mode: 'desktop-all',
        zoomPct: 100
      })
      assert.equal(started, true)
      assert.equal(mgr.isRunning(), true)

      const health = await mgr.queryHealth(4000)
      assert.equal(health.windowId, 777)
      assert.equal(health.modelLoaded, true)
      assert.equal(health.webglErrorCount, 0)

      const miss = await mgr.probeHit(0.02, 0.02, 4000)
      assert.equal(miss.ok, true)
      assert.equal(miss.hit, false)
      assert.equal(miss.ignoresMouseEvents, true)

      const hit = await mgr.probeHit(0.5, 0.6, 4000)
      assert.equal(hit.ok, true)
      assert.equal(hit.hit, true)
      assert.equal(hit.ignoresMouseEvents, false)

      mgr.stop()
      assert.equal(mgr.isRunning(), false)
    })
  })

  test('forwards replyDismissed IPC callback and serializes interactBubble clickAt', async () => {
    await withTempDir(async (dir) => {
      const mockBin = join(dir, 'mock-overlay-click.sh')
      const script = [
        '#!/bin/sh',
        `exec "${process.execPath}" -e '`,
        'const rl = require("readline").createInterface({ input: process.stdin });',
        'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'out({ type: "ready", pid: process.pid, windowId: 778, mode: "desktop-all", visible: true, ignoresMouseEvents: true, zoomPct: 100 });',
        'rl.on("line", (line) => {',
        '  const m = JSON.parse(line);',
        '  if (m.type === "bubbleAction" && m.clickAt && m.clickAt.x === 358 && m.clickAt.y === 28) {',
        '    out({ type: "replyDismissed", id: "reply:demo:1:abcd", botName: "小助手" });',
        '  }',
        '  if (m.type === "healthCheck") {',
        '    out({ type: "health", requestId: m.requestId, pid: process.pid, windowId: 778, mode: "desktop-all", visible: true, ignoresMouseEvents: false, modelId: "ds-h-v3", modelLoaded: true, webglActive: true, webglErrorCount: 0, bubbleOpenBtnRect: { x: 260, y: 18, w: 80, h: 22 }, bubbleCloseBtnRect: { x: 348, y: 18, w: 22, h: 22 } });',
        '  }',
        '  if (m.type === "quit") process.exit(0);',
        '});',
        "'"
      ].join('\n')
      writeFileSync(mockBin, script, 'utf8')
      chmodSync(mockBin, 0o755)

      const dismissed: Array<{ id?: string; botName?: string }> = []
      const bootstrap = new RuntimeBootstrapManager(PLUGIN_ROOT, '0.3.1', () => {})
      const mgr = new MacosOverlayManager(bootstrap, () => {})
      mgr.start(
        {
          binPath: mockBin,
          webDir: join(PLUGIN_ROOT, 'web'),
          modelsDir: bootstrap.resolveModelsDir(),
          customModelDir: '',
          mode: 'desktop-all',
          zoomPct: 100
        },
        { onReplyDismissed: (payload) => dismissed.push(payload) }
      )

      const health = await mgr.queryHealth(4000)
      assert.deepEqual(health.bubbleOpenBtnRect, { x: 260, y: 18, w: 80, h: 22 })
      assert.deepEqual(health.bubbleCloseBtnRect, { x: 348, y: 18, w: 22, h: 22 })

      assert.equal(mgr.interactBubble({ clickAt: { x: 358, y: 28 } }), true)
      await new Promise((r) => setTimeout(r, 80))
      assert.deepEqual(dismissed, [{ id: 'reply:demo:1:abcd', botName: '小助手' }])

      mgr.stop()
      assert.equal(mgr.isRunning(), false)
    })
  })
})

describe('Swift PetWebView CSS coordinate parity', () => {
  test('compiled macOS binary preserves top-left CSS coordinates on flipped WKWebView', () => {
    const bootstrap = new RuntimeBootstrapManager(PLUGIN_ROOT, '0.3.1', () => {})
    const binPath = bootstrap.macosShellBinaryPath()
    if (process.platform !== 'darwin' || !existsSync(binPath)) {
      return
    }
    const raw = execFileSync(binPath, ['--test-css-point'], { encoding: 'utf8' }).trim()
    const parsed = JSON.parse(raw) as { isFlipped: boolean; x: number; y: number }
    assert.equal(parsed.isFlipped, true)
    assert.ok(Math.abs(parsed.x - 450) < 0.5, `expected x≈450, got ${parsed.x}`)
    assert.ok(Math.abs(parsed.y - 28) < 0.5, `expected y≈28, got ${parsed.y}`)
  })
})

describe('Swift PathSecurity containment parity', () => {
  test('compiled macOS binary rejects traversal, percent-encoded escapes, symlinks, and bad extensions', () => {
    const bootstrap = new RuntimeBootstrapManager(PLUGIN_ROOT, '0.3.0', () => {})
    const binPath = bootstrap.macosShellBinaryPath()
    if (process.platform !== 'darwin' || !existsSync(binPath)) {
      return
    }

    withTempDir((dir) => {
      const root = join(dir, 'models')
      const outside = join(dir, 'outside')
      mkdirSync(join(root, 'pet'), { recursive: true })
      mkdirSync(outside, { recursive: true })
      writeFileSync(join(root, 'pet', 'ok.model3.json'), '{}', 'utf8')
      writeFileSync(join(root, 'pet', 'secret.env'), 'TOKEN=x', 'utf8')
      const outsideFile = join(outside, 'leak.json')
      writeFileSync(outsideFile, '{}', 'utf8')
      symlinkSync(outsideFile, join(root, 'pet', 'sym.json'))

      // Allowed path must exit 0.
      const okOut = execFileSync(binPath, ['--test-path-security', root, 'pet/ok.model3.json'], {
        encoding: 'utf8'
      }).trim()
      assert.ok(okOut.endsWith('/models/pet/ok.model3.json'))

      const blocked = [
        '../outside/leak.json',
        'pet/../../outside/leak.json',
        '%2e%2e/outside/leak.json',
        '%252e%252e/outside/leak.json',
        '/etc/passwd.json',
        'pet/sym.json',
        'pet/secret.env',
        'pet/ok.model3.json?foo=1'
      ]
      for (const rel of blocked) {
        assert.throws(
          () => execFileSync(binPath, ['--test-path-security', root, rel], { stdio: 'ignore' })
        )
      }
    })
  })
})

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { SessionRegistry, WorkspaceBucket } from './session-registry'
import { resolveEffectiveDisplayMode, StateMapper } from './types'
import { WorkspaceRegistry } from './workspace-registry'
import * as workerModule from './worker'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')

describe('displayMode and state mapping', () => {
  test('supports macOS 3-mode switching, keeps sidebar on Linux, and allows overlay only on win32', () => {
    assert.equal(resolveEffectiveDisplayMode('auto', 'darwin'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('overlay', 'darwin'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('sidebar', 'darwin'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('desktop-all', 'darwin'), 'desktop-all')
    assert.equal(resolveEffectiveDisplayMode('desktop-orca', 'darwin'), 'desktop-orca')
    assert.equal(resolveEffectiveDisplayMode('auto', 'linux'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('desktop-all', 'linux'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('overlay', 'linux'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('auto', 'win32'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('sidebar', 'win32'), 'sidebar')
    assert.equal(resolveEffectiveDisplayMode('overlay', 'win32'), 'overlay')
  })

  test('normalizes settings including displayMode, panelBackground, and mirror alias', () => {
    const s = StateMapper.normalizeSettings({
      displayMode: 'overlay',
      modelPreset: 'ds-h-v3',
      persona: 'tsundere',
      panelBackground: 'stage',
      maxFps: 60,
      singDelaySec: 999,
      githubMirrorPrefix: 'https://ghfast.top/'
    })
    assert.equal(s.displayMode, 'overlay')
    assert.equal(s.modelPreset, 'ds-h-v3')
    assert.equal(s.persona, 'tsundere')
    assert.equal(s.panelBackground, 'stage')
    assert.equal(s.maxFps, 60)
    assert.equal(s.singDelaySec, 180)
    assert.equal(s.downloadMirror, 'https://ghfast.top/')
  })

  test('aggregates workspace pane priorities and reconciles dual workspace IDs', () => {
    const wsReg = new WorkspaceRegistry()
    wsReg.registerListRow({ id: 'identity:wt2:local:1', name: 'Home', path: '/Users/me/Home' })
    const resolved = wsReg.resolveCanonicalId('repo::/Users/me/Home/', 'Home')
    assert.equal(resolved, 'identity:wt2:local:1')

    const bucket = new WorkspaceBucket('identity:wt2:local:1')
    bucket.setPane('p1', 'thinking')
    assert.equal(bucket.computeAggregateState(), 'thinking')
    bucket.setPane('p2', 'error')
    assert.equal(bucket.computeAggregateState(), 'error')
    bucket.setPane('p3', 'waiting')
    assert.equal(bucket.computeAggregateState(), 'waiting')
    bucket.dispose()

    const sesReg = new SessionRegistry()
    sesReg.upsert({
      id: 's1',
      workspaceId: 'ws-a',
      workspaceName: 'A',
      agent: 'claude',
      title: 'Fix bug',
      state: 'thinking',
      updatedAt: 10
    })
    sesReg.upsert({
      id: 's2',
      workspaceId: 'ws-a',
      workspaceName: 'A',
      agent: 'codex',
      title: 'Review',
      state: 'waiting',
      updatedAt: 5
    })
    const ordered = sesReg.buildOrderedList('ws-a', 'A')
    assert.equal(ordered[0].id, 's2')
    assert.equal(ordered[1].id, 's1')
  })

  test('loads persona tables and parses CCGUI Working singing lyrics cues', () => {
    const sandbox = { window: {} as Record<string, unknown> }
    vm.createContext(sandbox)
    vm.runInContext(readFileSync(join(PLUGIN_ROOT, 'web', 'personas.js'), 'utf8'), sandbox)
    const ns = sandbox.window.Live2DPet as { PersonaCatalog: new (id: string) => { getStatePool: (s: string, i: number) => string[]; getTapPool: (p: string) => string[]; setPersona: (id: string) => boolean } }
    const catalog = new ns.PersonaCatalog('healing')
    assert.ok(catalog.getStatePool('thinking', 0).length > 0)
    assert.ok(catalog.getStatePool('thinking', 2).length > 0)
    assert.ok(catalog.getTapPool('head').length > 0)
    assert.equal(catalog.setPersona('kuudere'), true)
    assert.equal(catalog.getStatePool('idle', 0)[0], '在。')

    vm.runInContext(readFileSync(join(PLUGIN_ROOT, 'web', 'live2d-stage.js'), 'utf8'), sandbox)
    const stageNs = sandbox.window.Live2DPet as {
      MotionDirector: { parseScript: (def: unknown) => { loop: boolean; lyrics?: { duration: number; cues: { Time: number; Text: string }[] } } | null }
    }
    const parsed = stageNs.MotionDirector.parseScript({
      CCGUI: {
        Loop: true,
        Lyrics: { Duration: 12, Cues: [{ Time: 0, Text: '♪ 思考中~' }] }
      }
    })
    assert.equal(parsed?.loop, true)
    assert.equal(parsed?.lyrics?.duration, 12)
    assert.equal(parsed?.lyrics?.cues[0].Text, '♪ 思考中~')
  })
})

describe('web/panel-asset-bridge.js virtual offline proxy', () => {
  test('parses virtual URLs and reassembles multi-chunk assets via fetch and XHR', async () => {
    const payload = Buffer.alloc(1024 * 800)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17) & 0xff

    const requests: unknown[] = []
    class FakeXHR extends EventTarget {
      responseType = ''
      open() {}
      send() {}
      abort() {}
    }

    const fakeWindow: Record<string, unknown> = {
      fetch: async () => {
        throw new Error('real network forbidden')
      },
      XMLHttpRequest: FakeXHR,
      PIXI: { Texture: { fromURL: async () => ({}), from: () => ({}) } },
      addEventListener: () => {}
    }

    class FakeProgressEvent extends Event {}
    const sandbox: Record<string, unknown> = {
      window: fakeWindow,
      URL,
      Blob,
      Response,
      Event,
      EventTarget,
      ProgressEvent: FakeProgressEvent,
      TextDecoder,
      atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
      btoa: (bin: string) => Buffer.from(bin, 'binary').toString('base64'),
      Uint8Array,
      setTimeout,
      clearTimeout,
      HTMLImageElement: undefined
    }
    fakeWindow.window = fakeWindow
    vm.createContext(sandbox)
    vm.runInContext(readFileSync(join(PLUGIN_ROOT, 'web', 'panel-asset-bridge.js'), 'utf8'), sandbox)

    const PanelAssetBridge = (fakeWindow.Live2DPet as {
      PanelAssetBridge: {
        parseVirtualModelUrl: (u: string) => { slot: string; path: string } | null
        new (fn: (name: string, input: { slot: string; path: string; offset: number; length: number }) => Promise<unknown>): {
          install: () => void
          cache: Map<string, unknown>
          pruneExceptSlot: (slot: string) => void
          pruneSlot: (slot: string) => void
        }
      }
    }).PanelAssetBridge

    const p1 = PanelAssetBridge.parseVirtualModelUrl(
      'https://pet-model.orca.local/hiyori/Hiyori.2048/texture_00.png'
    )
    assert.deepEqual(
      p1 && { ...p1 },
      {
        slot: 'hiyori',
        path: 'Hiyori.2048/texture_00.png',
        key: 'https://pet-model.orca.local/hiyori/Hiyori.2048/texture_00.png'
      }
    )
    const p2 = PanelAssetBridge.parseVirtualModelUrl('pet-model://ds-h-v3/ds-h-v3.model3.json')
    assert.deepEqual(
      p2 && { ...p2 },
      {
        slot: 'ds-h-v3',
        path: 'ds-h-v3.model3.json',
        key: 'https://pet-model.orca.local/ds-h-v3/ds-h-v3.model3.json'
      }
    )
    assert.equal(PanelAssetBridge.parseVirtualModelUrl('https://example.com/a.png'), null)

    let simulatedRateLimit = true
    const bridge = new PanelAssetBridge(async (name, input) => {
      requests.push({ name, offset: input.offset, length: input.length })
      assert.equal(name, 'model.readAsset')
      if (simulatedRateLimit && input.offset > 0) {
        simulatedRateLimit = false
        const err = new Error('请求过多') as Error & { code: string; retryAfterMs: number }
        err.code = 'rate_limited'
        err.retryAfterMs = 10
        throw err
      }
      const chunkLen = Math.min(input.length, payload.length - input.offset)
      const slice = payload.subarray(input.offset, input.offset + chunkLen)
      return {
        mimeType: 'application/octet-stream',
        totalSize: payload.length,
        offset: input.offset,
        bytesRead: chunkLen,
        nextOffset: input.offset + chunkLen,
        done: input.offset + chunkLen >= payload.length,
        dataBase64: slice.toString('base64')
      }
    })
    bridge.install()

    const fetchFn = fakeWindow.fetch as (u: string) => Promise<Response>
    const resp = await fetchFn('https://pet-model.orca.local/ds-h-v3/ds-h-v3.moc3')
    assert.equal(resp.status, 200)
    const got = Buffer.from(await resp.arrayBuffer())
    assert.deepEqual(got, payload)
    assert.equal(requests.length, 3)

    const xhrData = await new Promise<Buffer>((resolvePromise, reject) => {
      const xhr = new FakeXHR() as FakeXHR & {
        open: (m: string, u: string) => void
        send: () => void
        status: number
        response: ArrayBuffer
      }
      xhr.responseType = 'arraybuffer'
      xhr.addEventListener('load', () => resolvePromise(Buffer.from(xhr.response)))
      xhr.addEventListener('error', () => reject(new Error('xhr error')))
      xhr.open('GET', 'https://pet-model.orca.local/ds-h-v3/ds-h-v3.moc3')
      xhr.send()
    })
    assert.deepEqual(xhrData, payload)
    // Served from cache on XHR call; no extra RPCs!
    assert.equal(requests.length, 3)

    // Generational pruning keeps the active slot intact while releasing other slots.
    bridge.cache.set('old-slot::a.png', { bytes: new Uint8Array([1]) })
    bridge.pruneExceptSlot('ds-h-v3')
    assert.equal(bridge.cache.has('old-slot::a.png'), false)
    assert.equal(bridge.cache.has('ds-h-v3::ds-h-v3.moc3'), true)
    bridge.pruneSlot('ds-h-v3')
    assert.equal(bridge.cache.has('ds-h-v3::ds-h-v3.moc3'), false)
  })

  test('retries plain "too many panel requests" errors with backoff', async () => {
    const fakeWindow: Record<string, unknown> = {
      fetch: async () => {
        throw new Error('real network forbidden')
      },
      PIXI: { Texture: { fromURL: async () => ({}), from: () => ({}) } },
      addEventListener: () => {}
    }
    const sandbox: Record<string, unknown> = {
      window: fakeWindow,
      URL,
      Blob,
      Response,
      Event,
      EventTarget,
      TextDecoder,
      atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
      btoa: (bin: string) => Buffer.from(bin, 'binary').toString('base64'),
      Uint8Array,
      setTimeout,
      clearTimeout,
      HTMLImageElement: undefined
    }
    fakeWindow.window = fakeWindow
    vm.createContext(sandbox)
    vm.runInContext(readFileSync(join(PLUGIN_ROOT, 'web', 'panel-asset-bridge.js'), 'utf8'), sandbox)

    const PanelAssetBridge = (fakeWindow.Live2DPet as {
      PanelAssetBridge: new (
        fn: (name: string, input: { slot: string; path: string; offset: number; length: number }) => Promise<unknown>
      ) => { install: () => void }
    }).PanelAssetBridge

    let attempts = 0
    const body = Buffer.from(JSON.stringify({ Version: 3 }))
    const bridge = new PanelAssetBridge(async () => {
      attempts++
      if (attempts === 1) {
        throw new Error('too many panel requests')
      }
      return {
        mimeType: 'application/json',
        totalSize: body.length,
        offset: 0,
        bytesRead: body.length,
        nextOffset: body.length,
        done: true,
        dataBase64: body.toString('base64')
      }
    })
    bridge.install()

    const fetchFn = fakeWindow.fetch as (u: string) => Promise<Response>
    const resp = await fetchFn('https://pet-model.orca.local/ds-h-v3/ds-h-v3.model3.json')
    assert.equal(resp.status, 200)
    assert.equal(attempts, 2)
    assert.deepEqual(JSON.parse(await resp.text()), { Version: 3 })
  })
})

describe('trusted-worker lifecycle and RPC contract', () => {
  test('activates cleanly with zero capability refusals and broadcasts state updates', async () => {
    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'Home',
          terminals: [{ id: 't1', title: 'Claude' }]
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'folder',
              name: 'Home',
              path: '/Users/jingyu/orca/projects/Home',
              branch: 'main',
              hostId: 'local',
              status: {
                state: 'inactive',
                unread: false,
                terminalCount: 1,
                lastActivityAt: 100
              }
            }
          ],
          truncated: false
        },
        'agents.list': {
          agents: [
            {
              terminalId: 't1',
              title: 'Claude',
              agent: 'claude',
              state: 'working',
              stateStartedAt: 100
            }
          ]
        }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    try {
      const initial = await worker.request('pet.getState', {})
      assert.equal(initial.state, 'thinking')
      assert.equal(initial.effective_display_mode, process.platform === 'win32' ? 'sidebar' : 'sidebar')
      assert.ok(initial.catalog.length >= 10)
      assert.ok(initial.catalog.some((c) => c.id === 'ds-h-v3' && c.supportsSinging))

      const updatedPrefs = await worker.request('pet.updatePanelPrefs', { zoomPct: 180, toolbarCollapsed: true })
      assert.equal(updatedPrefs.zoomPct, 160)
      assert.equal(updatedPrefs.toolbarCollapsed, true)

      const updatedSettings = await worker.request('pet.updateSettings', {
        persona: 'kuudere',
        panelBackground: 'stage',
        maxFps: 60
      })
      assert.equal(updatedSettings.settings.persona, 'kuudere')
      assert.equal(updatedSettings.settings.panelBackground, 'stage')
      assert.equal(updatedSettings.settings.maxFps, 60)

      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-1',
        paneKey: 'pane-1',
        terminalId: 't1',
        title: 'Claude',
        state: 'waiting',
        receivedAt: 200
      })
      const afterWait = await worker.request('pet.getState', {})
      assert.equal(afterWait.state, 'waiting')
      assert.ok(worker.posts.some((p) => p.event === 'pet.state'))
      assert.ok(worker.host.callsOf('statusBar.update').length > 0)

      await assert.rejects(
        worker.request('model.readAsset', { slot: 'hiyori', path: '../../etc/passwd' }),
        /unsafe|traversal|unauthorized|unavailable/i
      )

      const resetRes = await worker.request('pet.resetPosition', {})
      assert.equal(resetRes.ok, true)
      const healthRes = await worker.request('pet.getOverlayHealth', {})
      assert.equal(healthRes.running, false)

      const sidebarMsg = await worker.command('mode-sidebar')
      assert.equal(typeof sidebarMsg, 'string')
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('strictly isolates targetMode=bot from unrelated workspace status events', async () => {
    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-other',
          branch: 'main',
          displayName: 'OtherWorkspace',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-other',
              kind: 'folder',
              name: 'OtherWorkspace',
              path: '/tmp/other',
              branch: 'main',
              hostId: 'local',
              status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: 10 }
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] }
      }
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      await worker.request('pet.selectTarget', { mode: 'bot', botName: 'UnmatchedTestBot' })
      const postsBefore = worker.posts.length
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-other',
        paneKey: 'pane-unrelated',
        terminalId: 't-unrelated',
        title: 'Other Worker',
        state: 'working',
        receivedAt: 500
      })
      const after = await worker.request('pet.getState', {})
      assert.equal(after.target_mode, 'bot')
      assert.equal(after.pinned_bot_name, 'UnmatchedTestBot')
      assert.equal(after.state, 'idle')
      assert.equal(worker.posts.length, postsBefore)
    } finally {
      await worker.deactivate()
    }
  })
})

describe('web/overlay-macos.js bot follow mode suppresses self-talk', () => {
  test('silences chatter, lyrics, and tap lines while preserving real reply and confirm bubbles', () => {
    interface FakeEl {
      className: string
      textContent: string
      style: Record<string, string>
      children: FakeEl[]
      classList: {
        add: (...names: string[]) => void
        remove: (...names: string[]) => void
        toggle: (name: string, force?: boolean) => void
        contains: (name: string) => boolean
      }
      appendChild: (c: FakeEl) => FakeEl
      querySelector: () => FakeEl
      getBoundingClientRect: () => {
        left: number
        top: number
        right: number
        bottom: number
        width: number
        height: number
      }
    }

    function makeEl(): FakeEl {
      const classes = new Set<string>()
      const children: FakeEl[] = []
      const el: FakeEl = {
        className: '',
        textContent: '',
        style: {},
        children,
        classList: {
          add: (...names: string[]) => names.forEach((n) => classes.add(n)),
          remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
          toggle: (name: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(name)) classes.delete(name)
              else classes.add(name)
            } else if (force) classes.add(name)
            else classes.delete(name)
          },
          contains: (name: string) => classes.has(name)
        },
        appendChild: (c: FakeEl) => {
          children.push(c)
          el.textContent += c.textContent
          return c
        },
        querySelector: () => makeEl(),
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 })
      }
      return el
    }

    const elements = new Map<string, FakeEl>()
    const getEl = (id: string) => {
      let el = elements.get(id)
      if (!el) {
        el = makeEl()
        elements.set(id, el)
      }
      return el
    }

    const startedMotions: string[][] = []
    const lyricCallbacks: Array<(t: string) => void> = []
    const fakeWindow: Record<string, unknown> = {
      innerWidth: 320,
      innerHeight: 390,
      webkit: { messageHandlers: { orcaPet: { postMessage: () => {} } } },
      Live2DPet: {
        PersonaCatalog: class {
          setPersona() { return false }
          has() { return true }
          getStatePool() { return ['做好啦~'] }
          getTapPool() { return ['干嘛点我~'] }
          pickLine(pool: string[]) { return pool[0] }
        },
        WebGLRecoveryGuard: class { install() {} },
        MotionDirector: class {
          scriptedMotion = null
          focusSuppressed = false
          constructor(_bridge: unknown, opts: { onLyricCue: (t: string) => void }) {
            lyricCallbacks.push(opts.onLyricCue)
          }
          hasMotionGroup() { return true }
          isPlayingInteraction() { return false }
          hasActiveLyrics() { return false }
          clearScript() {}
          pauseScript() {}
          syncLyrics() {}
          async startGroup(groups: string[]) {
            startedMotions.push(groups)
          }
        },
        Live2DStage: class {
          isReady = true
          app = null
          static checkRuntimeCapabilities() {
            return { hasPIXI: true, hasLive2DModel: true, hasCubismCore: true }
          }
          initPixi() {}
          syncTickers() {}
          resizeToViewport() {}
          classifyTap() { return 'head' }
          computeSymmetricGaze() { return { x: 0, y: 0 } }
          applyGaze() {}
          probePixelAlphaAt() { return { hit: true, alpha: 255 } }
        }
      }
    }

    const sandbox: Record<string, unknown> = {
      window: fakeWindow,
      document: {
        getElementById: getEl,
        createElement: () => makeEl()
      },
      console: { error: () => {}, warn: () => {}, log: () => {} },
      performance: { now: () => 1000 },
      setTimeout: () => 1,
      clearTimeout: () => {}
    }
    vm.createContext(sandbox)
    vm.runInContext(readFileSync(join(PLUGIN_ROOT, 'web', 'overlay-macos.js'), 'utf8'), sandbox)

    const onOrcaState = fakeWindow.__onOrcaState as (p: Record<string, unknown>) => void
    const macTapAt = fakeWindow.__macTapAt as (x: number, y: number) => void
    const getHealth = fakeWindow.__macGetHealth as () => {
      bubbleVisible: boolean
      bubbleText: string
      bubbleKind: string
      effectiveState: string
      targetMode: string
      pinnedBotName: string
    }

    // Enter bot-follow mode in idle state: zero bubble.
    onOrcaState({ targetMode: 'bot', pinnedBotName: '小助手', state: 'idle', botMessage: null })
    assert.equal(getHealth().targetMode, 'bot')
    assert.equal(getHealth().pinnedBotName, '小助手')
    assert.equal(getHealth().bubbleVisible, false)
    assert.equal(getHealth().bubbleText, '')

    // Lyric cues and taps must not pop chatter in bot mode (motion still plays).
    assert.equal(lyricCallbacks.length, 1)
    lyricCallbacks[0]('♪ 哼歌歌词')
    assert.equal(getHealth().bubbleVisible, false)
    macTapAt(100, 100)
    assert.equal(getHealth().bubbleVisible, false)
    assert.ok(startedMotions.some((g) => g.includes('TapHead')))

    // Thinking shows compact status pill only (not persona chatter).
    onOrcaState({ targetMode: 'bot', pinnedBotName: '小助手', state: 'thinking', botMessage: null })
    assert.equal(getHealth().bubbleVisible, true)
    assert.equal(getHealth().bubbleKind, 'status')
    assert.equal(getHealth().bubbleText, '小助手 · 思考中…')

    // Real reply + state=done must keep the reply bubble intact (not overwritten by "做好啦~").
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'done',
      botMessage: {
        id: 'reply:小助手:1:abcd1234',
        kind: 'reply',
        botName: '小助手',
        text: '同步修复已完成',
        requiresAttention: false
      }
    })
    assert.equal(getHealth().bubbleVisible, true)
    assert.equal(getHealth().bubbleKind, 'reply')
    assert.ok(getHealth().bubbleText.includes('同步修复已完成'))
    assert.equal(getHealth().bubbleText.includes('做好啦'), false)

    // Confirmation bubble shows amber prompt, then clears cleanly on idle + null botMessage.
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'waiting',
      botMessage: {
        id: 'confirm:小助手:2',
        kind: 'confirm',
        botName: '小助手',
        text: '请确认继续',
        requiresAttention: true
      }
    })
    assert.equal(getHealth().bubbleVisible, true)
    assert.equal(getHealth().bubbleKind, 'confirm')
    assert.ok(getHealth().bubbleText.includes('请确认继续'))

    onOrcaState({ targetMode: 'bot', pinnedBotName: '小助手', state: 'idle', botMessage: null })
    assert.equal(getHealth().bubbleVisible, false)
    assert.equal(getHealth().bubbleText, '')
  })
})

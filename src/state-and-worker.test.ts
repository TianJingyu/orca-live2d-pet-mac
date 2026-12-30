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

describe('web/overlay-macos.js bot follow mode, scrollable bubble, and idle cute', () => {
  test('silences chatter, lyrics, and tap lines while preserving reply/confirm bubbles, hover pause, button isolation, and working state', () => {
    interface FakeEl {
      className: string
      textContent: string
      type: string
      scrollHeight: number
      clientHeight: number
      scrollTop: number
      style: Record<string, string>
      children: FakeEl[]
      listeners: Map<string, Array<(e?: { stopPropagation?: () => void }) => void>>
      classList: {
        add: (...names: string[]) => void
        remove: (...names: string[]) => void
        toggle: (name: string, force?: boolean) => void
        contains: (name: string) => boolean
      }
      appendChild: (c: FakeEl) => FakeEl
      addEventListener: (name: string, fn: (e?: { stopPropagation?: () => void }) => void) => void
      setAttribute: (k: string, v: string) => void
      dispatch: (name: string) => void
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

    const createdButtons: FakeEl[] = []
    function makeEl(tag = 'div'): FakeEl {
      const classes = new Set<string>()
      const children: FakeEl[] = []
      const listeners = new Map<string, Array<(e?: { stopPropagation?: () => void }) => void>>()
      const el: FakeEl = {
        className: '',
        textContent: '',
        type: '',
        scrollHeight: 200,
        clientHeight: 200,
        scrollTop: 0,
        style: {},
        children,
        listeners,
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
          if (c.className === 'bubble-body') {
            c.scrollHeight = 420
            c.clientHeight = 200
          }
          return c
        },
        addEventListener: (name, fn) => {
          const list = listeners.get(name) || []
          list.push(fn)
          listeners.set(name, list)
        },
        setAttribute: () => {},
        dispatch: (name) => {
          for (const fn of listeners.get(name) || []) {
            fn({ stopPropagation: () => {} })
          }
        },
        querySelector: () => makeEl(),
        getBoundingClientRect: () => {
          if (el.className.includes('b-open-btn')) {
            return { left: 260, top: 18, right: 340, bottom: 40, width: 80, height: 22 }
          }
          if (el.className.includes('b-close-btn')) {
            return { left: 348, top: 18, right: 368, bottom: 38, width: 20, height: 20 }
          }
          if (el.className.includes('bubble-body')) {
            return { left: 20, top: 50, right: 370, bottom: 240, width: 350, height: 190 }
          }
          if (classes.has('bot-confirm-pill')) {
            return { left: 120, top: 200, right: 300, bottom: 230, width: 180, height: 30 }
          }
          return { left: 14, top: 14, right: 380, bottom: 250, width: 366, height: 236 }
        }
      }
      if (tag === 'button') createdButtons.push(el)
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

    const swiftMessages: Array<Record<string, unknown>> = []
    const scheduledTimers: Array<{ id: number; ms: number; fn: () => void; cleared: boolean }> = []
    let nextTimerId = 1
    const startedMotions: string[][] = []
    const lyricCallbacks: Array<(t: string) => void> = []
    const cuteTriggers: string[] = []
    let workingActive = false

    const fakeWindow: Record<string, unknown> = {
      innerWidth: 420,
      innerHeight: 580,
      webkit: {
        messageHandlers: {
          orcaPet: {
            postMessage: (m: Record<string, unknown>) => swiftMessages.push(m)
          }
        }
      },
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
        IdleCuteController: class {
          syncEligibility() {}
          interrupt() {}
          tick() {}
          isActive() { return false }
          triggerNow(mode: string) {
            cuteTriggers.push(mode)
            return true
          }
          getStatus() {
            return { active: cuteTriggers.length > 0, act: 'roll360', count: cuteTriggers.length, rotationDeg: 0 }
          }
        },
        DafeiyuWorkingController: class {
          private getStateFn: () => string
          private getModelIdFn: () => string
          constructor(_stage: unknown, _svg: unknown, opts: { getState: () => string; getModelId: () => string }) {
            this.getStateFn = opts.getState
            this.getModelIdFn = opts.getModelId
          }
          tick() {
            workingActive = this.getModelIdFn() === 'ds-h-v3' && this.getStateFn() === 'working'
          }
          forceClear() {
            workingActive = false
          }
          isActive() { return workingActive }
          getStatus() {
            return {
              active: workingActive,
              phase: workingActive ? 'coding' : '',
              propsMounted: workingActive
            }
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
        documentElement: { style: { setProperty: () => {} } },
        getElementById: getEl,
        createElement: (tag: string) => makeEl(tag)
      },
      console: { error: () => {}, warn: () => {}, log: () => {} },
      performance: { now: () => 1000 },
      setTimeout: (fn: () => void, ms: number) => {
        const entry = { id: nextTimerId++, ms, fn, cleared: false }
        scheduledTimers.push(entry)
        return entry.id
      },
      clearTimeout: (id: number) => {
        const entry = scheduledTimers.find((t) => t.id === id)
        if (entry) entry.cleared = true
      }
    }
    vm.createContext(sandbox)
    vm.runInContext(readFileSync(join(PLUGIN_ROOT, 'web', 'overlay-macos.js'), 'utf8'), sandbox)

    const onOrcaState = fakeWindow.__onOrcaState as (p: Record<string, unknown>) => void
    const macTapAt = fakeWindow.__macTapAt as (x: number, y: number) => void
    const triggerDemo = fakeWindow.__macTriggerDemo as (s: string, t?: string, b?: string) => void
    const setBubbleHovered = fakeWindow.__setBubbleHovered as (h: boolean) => void
    const bubbleAction = fakeWindow.__macBubbleAction as (a: Record<string, unknown>) => void
    const getHealth = fakeWindow.__macGetHealth as () => {
      bubbleVisible: boolean
      bubbleText: string
      bubbleKind: string
      bubbleHasOverflow: boolean
      bubbleAutoHidePaused: boolean
      bubbleHovered: boolean
      bubbleScrollTop: number
      effectiveState: string
      targetMode: string
      pinnedBotName: string
      workingAnimActive: boolean
      workingPropsMounted: boolean
      needsConfirm: boolean
      needsYouCount: number
      confirmMinimized: boolean
      confirmKey: string
    }

    // Enter bot-follow mode in idle state: zero bubble.
    onOrcaState({ targetMode: 'bot', pinnedBotName: '小助手', state: 'idle', botMessage: null })
    assert.equal(getHealth().targetMode, 'bot')
    assert.equal(getHealth().pinnedBotName, '小助手')
    assert.equal(getHealth().bubbleVisible, false)
    assert.equal(getHealth().bubbleText, '')

    // Trigger playful / roll / cute in bot mode: strictly zero bubbles!
    triggerDemo('playful')
    triggerDemo('roll')
    triggerDemo('cute')
    assert.deepEqual(cuteTriggers, ['auto', 'roll', 'cute'])
    assert.equal(getHealth().bubbleVisible, false)

    // Lyric cues and taps outside bubble must not pop chatter in bot mode (motion still plays).
    assert.equal(lyricCallbacks.length, 1)
    lyricCallbacks[0]('♪ 哼歌歌词')
    assert.equal(getHealth().bubbleVisible, false)
    macTapAt(100, 420)
    assert.equal(getHealth().bubbleVisible, false)
    assert.ok(startedMotions.some((g) => g.includes('TapHead')))

    // Working state stays distinct from thinking and mounts ds-h-v3 props.
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'working',
      activeWorkerCount: 2,
      botMessage: null
    })
    assert.equal(getHealth().effectiveState, 'working')
    assert.equal(getHealth().bubbleVisible, true)
    assert.equal(getHealth().bubbleKind, 'status')
    assert.equal(getHealth().bubbleText, '小助手 · 工作中 (2)…')
    assert.equal(getHealth().workingAnimActive, true)
    assert.equal(getHealth().workingPropsMounted, true)

    // Thinking shows compact status pill only and unmounts working props.
    onOrcaState({ targetMode: 'bot', pinnedBotName: '小助手', state: 'thinking', botMessage: null })
    assert.equal(getHealth().bubbleVisible, true)
    assert.equal(getHealth().bubbleKind, 'status')
    assert.equal(getHealth().bubbleText, '小助手 · 思考中…')
    assert.equal(getHealth().workingAnimActive, false)

    // Real long reply + state=done keeps enlarged scrollable bubble (28s TTL), detects overflow.
    const longReply = '第一段\n\n' + '详细内容。'.repeat(160)
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'done',
      botMessage: {
        id: 'reply:小助手:1:abcd1234',
        kind: 'reply',
        botName: '小助手',
        text: longReply,
        requiresAttention: false
      }
    })
    assert.equal(getHealth().bubbleVisible, true)
    assert.equal(getHealth().bubbleKind, 'reply')
    assert.equal(getHealth().bubbleHasOverflow, true)
    assert.ok(scheduledTimers.some((t) => t.ms === 28000 && !t.cleared))

    // Hover pauses auto-hide; scroll moves scrollTop; leave schedules 5s resume.
    setBubbleHovered(true)
    assert.equal(getHealth().bubbleHovered, true)
    assert.equal(getHealth().bubbleAutoHidePaused, true)
    assert.ok(scheduledTimers.filter((t) => t.ms === 28000).every((t) => t.cleared))
    bubbleAction({ deltaY: 140 })
    assert.equal(getHealth().bubbleScrollTop, 140)
    setBubbleHovered(false)
    assert.equal(getHealth().bubbleAutoHidePaused, false)
    assert.ok(scheduledTimers.some((t) => t.ms === 5000 && !t.cleared))

    // Clicking inside .bubble-body must NOT open Orca or close bubble or tap pet.
    const openCountBefore = swiftMessages.filter((m) => m.type === 'openTarget').length
    const tapCountBefore = startedMotions.length
    macTapAt(120, 140)
    assert.equal(swiftMessages.filter((m) => m.type === 'openTarget').length, openCountBefore)
    assert.equal(startedMotions.length, tapCountBefore)
    assert.equal(getHealth().bubbleVisible, true)

    // Clicking the dedicated "前往 Orca ↗" button opens Orca and closes reply bubble.
    macTapAt(300, 28)
    assert.equal(swiftMessages.filter((m) => m.type === 'openTarget').length, openCountBefore + 1)
    assert.equal(getHealth().bubbleVisible, false)
    assert.ok(swiftMessages.some((m) => m.type === 'bubbleBounds' && m.visible === false))

    // Confirmation bubble: × minimizes to clickable compact amber pill while STAYING in waiting!
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'waiting',
      needsConfirmation: true,
      needsYouCount: 2,
      confirmKey: 'confirm:小助手:u1:e760',
      botMessage: {
        id: 'confirm:小助手:u1:e760',
        kind: 'confirm',
        botName: '小助手',
        text: '请确认继续',
        requiresAttention: true
      }
    })
    assert.equal(getHealth().bubbleVisible, true)
    assert.equal(getHealth().bubbleKind, 'confirm')
    assert.equal(getHealth().effectiveState, 'waiting')
    assert.equal(getHealth().needsConfirm, true)
    assert.equal(getHealth().needsYouCount, 2)
    assert.equal(getHealth().confirmMinimized, false)
    assert.ok(getHealth().bubbleText.includes('请确认继续'))
    assert.ok(getHealth().bubbleText.includes('(2)'))

    // Click × -> minimizes to compact amber pill, posts confirmDismissed=true, keeps waiting!
    macTapAt(358, 28)
    assert.equal(getHealth().bubbleVisible, true)
    assert.equal(getHealth().bubbleKind, 'confirm-pill')
    assert.equal(getHealth().confirmMinimized, true)
    assert.equal(getHealth().effectiveState, 'waiting')
    assert.equal(getHealth().workingAnimActive, false)
    assert.ok(getHealth().bubbleText.includes('小助手 · 需要你确认 (2)…'))
    assert.ok(
      swiftMessages.some(
        (m) =>
          m.type === 'confirmDismissed' &&
          m.dismissed === true &&
          m.key === 'confirm:小助手:u1:e760'
      )
    )

    // Repeated state push with SAME unchanged confirm key keeps pill minimized (never auto-reopens).
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'waiting',
      needsConfirmation: true,
      needsYouCount: 2,
      confirmKey: 'confirm:小助手:u1:e760',
      botMessage: {
        id: 'confirm:小助手:u1:e760',
        kind: 'confirm',
        botName: '小助手',
        text: '请确认继续',
        requiresAttention: true
      }
    })
    assert.equal(getHealth().bubbleKind, 'confirm-pill')
    assert.equal(getHealth().confirmMinimized, true)
    assert.equal(getHealth().effectiveState, 'waiting')

    // Clicking the compact amber pill re-expands the full confirm bubble.
    macTapAt(200, 215)
    assert.equal(getHealth().bubbleKind, 'confirm')
    assert.equal(getHealth().confirmMinimized, false)

    // Minimize via bubbleAction close, then re-expand via expand: true.
    bubbleAction({ close: true })
    assert.equal(getHealth().bubbleKind, 'confirm-pill')
    assert.equal(getHealth().confirmMinimized, true)
    bubbleAction({ expand: true })
    assert.equal(getHealth().bubbleKind, 'confirm')
    assert.equal(getHealth().confirmMinimized, false)

    // Minimize again, then receive a NEW confirm key -> auto-expands & resets confirmDismissed=false!
    bubbleAction({ close: true })
    assert.equal(getHealth().confirmMinimized, true)
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'waiting',
      needsConfirmation: true,
      needsYouCount: 1,
      confirmKey: 'confirm:小助手:u1:e765',
      botMessage: {
        id: 'confirm:小助手:u1:e765',
        kind: 'confirm',
        botName: '小助手',
        text: '新问题请拍板',
        requiresAttention: true
      }
    })
    assert.equal(getHealth().bubbleKind, 'confirm')
    assert.equal(getHealth().confirmMinimized, false)
    assert.ok(getHealth().bubbleText.includes('新问题请拍板'))
    assert.ok(
      swiftMessages.some(
        (m) =>
          m.type === 'confirmDismissed' &&
          m.dismissed === false &&
          m.key === 'confirm:小助手:u1:e765'
      )
    )

    // Clearing needs-you exits waiting and hides confirm bubble/pill completely.
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'idle',
      needsConfirmation: false,
      needsYouCount: 0,
      confirmKey: '',
      botMessage: null
    })
    assert.equal(getHealth().effectiveState, 'idle')
    assert.equal(getHealth().needsConfirm, false)
    assert.equal(getHealth().needsYouCount, 0)
    assert.equal(getHealth().confirmMinimized, false)
    assert.equal(getHealth().bubbleVisible, false)

    // Non-key panel click fallback: __macBubbleClickAt triggers open/close even without DOM click,
    // and firing DOM click + __macBubbleClickAt together deduplicates to exactly 1 IPC action.
    const bubbleClickAt = fakeWindow.__macBubbleClickAt as (x: number, y: number) => boolean
    const getOpenBtn = () => createdButtons.filter((b) => b.className.includes('b-open-btn')).pop()!
    const getCloseBtn = () => createdButtons.filter((b) => b.className.includes('b-close-btn')).pop()!

    // Push real reply #2, trigger BOTH DOM click AND __macBubbleClickAt on "前往 Orca ↗" -> single openTarget + replyDismissed.
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'done',
      botMessage: {
        id: 'reply:小助手:2:deadbeef',
        kind: 'reply',
        botName: '小助手',
        text: '第二条测试回复',
        workspaceId: 'ws-1',
        sessionId: 'chat:1',
        requiresAttention: false
      }
    })
    const openBeforeDedupe = swiftMessages.filter((m) => m.type === 'openTarget').length
    const dismissedBeforeDedupe = swiftMessages.filter((m) => m.type === 'replyDismissed').length
    assert.equal(bubbleClickAt(300, 28), true)
    getOpenBtn().dispatch('click')
    assert.equal(swiftMessages.filter((m) => m.type === 'openTarget').length, openBeforeDedupe + 1)
    assert.equal(
      swiftMessages.filter((m) => m.type === 'replyDismissed').length,
      dismissedBeforeDedupe + 1
    )
    assert.equal(
      swiftMessages.filter((m) => m.type === 'replyDismissed' && m.id === 'reply:小助手:2:deadbeef')
        .length,
      1
    )
    assert.equal(getHealth().bubbleVisible, false)

    // Confirm clearing lastDisplayedBotMsgId must NOT cause dismissed reply #2 to bounce back!
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'waiting',
      needsConfirmation: true,
      needsYouCount: 1,
      confirmKey: 'confirm:小助手:u2:e1',
      botMessage: {
        id: 'confirm:小助手:u2:e1',
        kind: 'confirm',
        botName: '小助手',
        text: '确认一次',
        requiresAttention: true
      }
    })
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'idle',
      needsConfirmation: false,
      needsYouCount: 0,
      confirmKey: '',
      botMessage: {
        id: 'reply:小助手:2:deadbeef',
        kind: 'reply',
        botName: '小助手',
        text: '第二条测试回复',
        workspaceId: 'ws-1',
        sessionId: 'chat:1',
        requiresAttention: false
      }
    })
    assert.equal(getHealth().bubbleVisible, false)

    // Demo reply: clicking × via __macBubbleClickAt closes bubble and clears demoState back to real idle!
    triggerDemo('reply', '演示长回复内容', '小助手')
    assert.equal(getHealth().bubbleVisible, true)
    assert.equal(getHealth().effectiveState, 'done')
    const demoDismissedBefore = swiftMessages.filter((m) => m.type === 'replyDismissed').length
    assert.equal(bubbleClickAt(358, 28), true)
    getCloseBtn().dispatch('click')
    assert.equal(getHealth().bubbleVisible, false)
    assert.equal(getHealth().effectiveState, 'idle')
    assert.equal(swiftMessages.filter((m) => m.type === 'replyDismissed').length, demoDismissedBefore)

    // Clicking inside .bubble-body via __macBubbleClickAt consumes click without opening or closing.
    triggerDemo('reply', '正文点击隔离测试', '小助手')
    const openBeforeBody = swiftMessages.filter((m) => m.type === 'openTarget').length
    assert.equal(bubbleClickAt(120, 140), true)
    assert.equal(swiftMessages.filter((m) => m.type === 'openTarget').length, openBeforeBody)
    assert.equal(getHealth().bubbleVisible, true)
    triggerDemo('clear')

    // Confirm pill re-expands via __macBubbleClickAt + exposes open/close button rects in health.
    onOrcaState({
      targetMode: 'bot',
      pinnedBotName: '小助手',
      state: 'waiting',
      needsConfirmation: true,
      needsYouCount: 1,
      confirmKey: 'confirm:小助手:u3:e9',
      botMessage: {
        id: 'confirm:小助手:u3:e9',
        kind: 'confirm',
        botName: '小助手',
        text: '等待确认',
        requiresAttention: true
      }
    })
    const healthWithBtns = getHealth() as Record<string, unknown>
    assert.deepEqual({ ...(healthWithBtns.bubbleOpenBtnRect as object) }, { x: 260, y: 18, w: 80, h: 22 })
    assert.deepEqual({ ...(healthWithBtns.bubbleCloseBtnRect as object) }, { x: 348, y: 18, w: 20, h: 20 })
    assert.equal(bubbleClickAt(358, 28), true)
    assert.equal(getHealth().bubbleKind, 'confirm-pill')
    assert.equal(bubbleClickAt(200, 215), true)
    assert.equal(getHealth().bubbleKind, 'confirm')
  })
})

describe('web/live2d-stage.js IdleCuteController & DafeiyuWorkingController', () => {
  test('IdleCuteController triggers only when idle+visible, alternates roll/cute, zero bubbles, and recovers smoothly in 180ms', () => {
    let clock = 0
    let state = 'idle'
    let visible = true
    let dragging = false
    let menuOpen = false
    let nextTimerId = 1
    const timers: Array<{ id: number; ms: number; fn: () => void; cleared: boolean }> = []
    const transforms: Array<{ offsetX: number; offsetY: number; rotation: number; scaleMult: number } | null> = []
    const paramOverlays: Array<Record<string, number> | null> = []
    const motionCalls: Array<{ groups: string[]; kind: string }> = []

    const fakeStage = {
      isReady: true,
      hasV3Rig: true,
      tryTriggerCuteExpression: () => true,
      resetExpression: () => {},
      getCurrentRotationDeg: () => {
        const last = transforms[transforms.length - 1]
        return last ? +(last.rotation * 180 / Math.PI).toFixed(2) : 0
      },
      setStageOverlayTransform: (_slot: string, tr: { offsetX: number; offsetY: number; rotation: number; scaleMult: number } | null) => {
        transforms.push(tr)
      },
      setCuteParamOverlay: (p: Record<string, number> | null) => {
        paramOverlays.push(p)
      }
    }
    const fakeDirector = {
      isPlayingInteraction: () => false,
      resolveCuteMotionGroups: () => [{ group: 'TapHead', count: 1 }],
      startGroup: async (groups: string[], opts: { kind: string }) => {
        motionCalls.push({ groups, kind: opts.kind })
        return true
      }
    }

    const sandbox: Record<string, unknown> = {
      window: {},
      performance: { now: () => clock },
      setTimeout: (fn: () => void, ms: number) => {
        const e = { id: nextTimerId++, ms, fn, cleared: false }
        timers.push(e)
        return e.id
      },
      clearTimeout: (id: number) => {
        const e = timers.find((t) => t.id === id)
        if (e) e.cleared = true
      }
    }
    vm.createContext(sandbox)
    vm.runInContext(readFileSync(join(PLUGIN_ROOT, 'web', 'live2d-stage.js'), 'utf8'), sandbox)
    const { IdleCuteController } = (sandbox.window as Record<string, unknown>).Live2DPet as {
      IdleCuteController: new (
        s: unknown,
        d: unknown,
        opts: Record<string, unknown>
      ) => {
        syncEligibility: () => void
        triggerNow: (mode?: string) => boolean
        interrupt: (ms?: number) => void
        tick: () => void
        getStatus: () => { active: boolean; recovering: boolean; act: string; count: number }
      }
    }

    const ctrl = new IdleCuteController(fakeStage, fakeDirector, {
      getState: () => state,
      isVisible: () => visible,
      isDragging: () => dragging,
      isMenuOpen: () => menuOpen,
      now: () => clock,
      wallNow: () => clock,
      rng: () => 0.25,
      minIntervalMs: 10000,
      maxIntervalMs: 18000,
      setTimeoutFn: sandbox.setTimeout,
      clearTimeoutFn: sandbox.clearTimeout
    })

    // Non-idle state must not schedule.
    state = 'thinking'
    ctrl.syncEligibility()
    assert.equal(timers.length, 0)

    // Back to idle + visible schedules random 10-18s timer.
    state = 'idle'
    ctrl.syncEligibility()
    assert.equal(timers.length, 1)
    assert.ok(timers[0].ms >= 10000 && timers[0].ms <= 18000)

    // Firing timer starts first roll360 act with inner safe scale < 1 and non-zero rotation.
    timers[0].fn()
    assert.equal(ctrl.getStatus().active, true)
    assert.equal(ctrl.getStatus().act, 'roll360')
    clock = 700
    ctrl.tick()
    const midRoll = transforms[transforms.length - 1]
    assert.ok(midRoll && Math.abs(midRoll.rotation) > 0.2)
    assert.ok(midRoll && midRoll.scaleMult < 0.95)

    // Interrupting on state change recovers smoothly to exact neutral within 180ms.
    state = 'thinking'
    ctrl.syncEligibility()
    assert.equal(ctrl.getStatus().active, false)
    assert.equal(ctrl.getStatus().recovering, true)
    clock = 790
    ctrl.tick()
    assert.equal(ctrl.getStatus().recovering, true)
    clock = 900
    ctrl.tick()
    assert.equal(ctrl.getStatus().recovering, false)
    assert.equal(transforms[transforms.length - 1], null)
    assert.equal(paramOverlays[paramOverlays.length - 1], null)

    // Alternate cute act invokes real model cute motion group with kind='idle_cute'.
    state = 'idle'
    assert.equal(ctrl.triggerNow('cute'), true)
    assert.ok(motionCalls.some((m) => m.groups.includes('TapHead') && m.kind === 'idle_cute'))

    // Dragging or menu open blocks triggering.
    dragging = true
    assert.equal(ctrl.triggerNow('roll'), false)
    dragging = false
    menuOpen = true
    assert.equal(ctrl.triggerNow('roll'), false)
    menuOpen = false
    visible = false
    assert.equal(ctrl.triggerNow('roll'), false)
  })

  test('DafeiyuWorkingController drives 4-frame sprite canvas ONLY for ds-h-v3 in working state and cross-fades cleanly', () => {
    let clock = 0
    let modelId = 'gemini-little'
    let state = 'working'
    let visible = true
    let dragging = false
    let suppressed = false
    const paramOverlays: Array<Record<string, number> | null> = []
    const stageTransforms: Array<Record<string, number> | null> = []
    const createdImgs: Array<{ src: string; complete: boolean; naturalWidth: number }> = []
    const live2dCanvas = { style: { opacity: '1' } }

    const fakeCtx = {
      setTransform: () => {},
      clearRect: () => {},
      save: () => {},
      restore: () => {},
      translate: () => {},
      rotate: () => {},
      scale: () => {},
      drawImage: () => {},
      beginPath: () => {},
      moveTo: () => {},
      quadraticCurveTo: () => {},
      stroke: () => {},
      fillText: () => {},
      getImageData: (x: number) => ({ data: new Uint8ClampedArray([0, 0, 0, x >= 150 ? 255 : 0]) })
    }
    const workCanvas = {
      width: 420,
      height: 580,
      style: { opacity: '0', display: 'none' },
      getContext: () => fakeCtx,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 420, height: 580 })
    }

    const fakeStage = {
      isReady: true,
      canvas: live2dCanvas,
      getCssSize: () => ({ width: 420, height: 580 }),
      setWorkingParamOverlay: (p: Record<string, number> | null) => { paramOverlays.push(p) },
      setStageOverlayTransform: (_slot: string, tr: Record<string, number> | null) => { stageTransforms.push(tr) }
    }

    class FakeImage {
      src = ''
      decoding = ''
      complete = true
      naturalWidth = 420
      constructor() {
        createdImgs.push(this)
      }
    }

    const sandbox: Record<string, unknown> = {
      window: { devicePixelRatio: 1 },
      Image: FakeImage,
      performance: { now: () => clock }
    }
    vm.createContext(sandbox)
    vm.runInContext(readFileSync(join(PLUGIN_ROOT, 'web', 'live2d-stage.js'), 'utf8'), sandbox)
    const { DafeiyuWorkingController } = (sandbox.window as Record<string, unknown>).Live2DPet as {
      DafeiyuWorkingController: new (
        s: unknown,
        canvas: unknown,
        opts: Record<string, unknown>
      ) => {
        tick: () => void
        forceClear: () => void
        probePixelAlphaAt: (vx: number, vy: number) => { hit: boolean; alpha: number } | null
        getStatus: () => { active: boolean; phase: string; frame: string; propsMounted: boolean; blend: number }
      }
    }

    const ctrl = new DafeiyuWorkingController(fakeStage, workCanvas, {
      getModelId: () => modelId,
      getState: () => state,
      isVisible: () => visible,
      isDragging: () => dragging,
      isSuppressed: () => suppressed,
      now: () => clock
    })

    // Non-ds-h-v3 models must NEVER activate or fade Live2D canvas.
    ctrl.tick()
    assert.equal(ctrl.getStatus().active, false)
    assert.equal(ctrl.getStatus().propsMounted, false)
    assert.equal(createdImgs.length, 0)
    assert.equal(live2dCanvas.style.opacity, '1')

    // Switch to ds-h-v3 in working -> preloads all 4 frames & cross-fades cleanly.
    modelId = 'ds-h-v3'
    ctrl.tick()
    assert.equal(ctrl.getStatus().active, true)
    assert.equal(ctrl.getStatus().propsMounted, true)
    assert.equal(ctrl.getStatus().phase, 'eating')
    assert.equal(ctrl.getStatus().frame, 'eat-1')
    assert.equal(createdImgs.length, 4)
    assert.deepEqual(
      createdImgs.map((i) => i.src),
      [
        './assets/dafeiyu-work/eat-1.webp',
        './assets/dafeiyu-work/eat-2.webp',
        './assets/dafeiyu-work/code-1.webp',
        './assets/dafeiyu-work/code-2.webp'
      ]
    )

    // Advance to eat-2 (~900ms): fully blended, Live2D canvas faded to 0, work canvas opaque=1.
    for (let t = 50; t <= 900; t += 50) {
      clock = t
      ctrl.tick()
    }
    assert.equal(ctrl.getStatus().phase, 'eating')
    assert.equal(ctrl.getStatus().frame, 'eat-2')
    assert.equal(ctrl.getStatus().blend, 1)
    assert.equal(live2dCanvas.style.opacity, '0.000')
    assert.equal(workCanvas.style.opacity, '1.000')
    assert.equal(workCanvas.style.display, 'block')

    // Pixel alpha hit-testing delegates accurately to work-stage canvas.
    const missHit = ctrl.probePixelAlphaAt(20, 20)
    assert.deepEqual(missHit && { ...missHit }, { hit: false, alpha: 0 })
    const opaqueHit = ctrl.probePixelAlphaAt(220, 320)
    assert.deepEqual(opaqueHit && { ...opaqueHit }, { hit: true, alpha: 255 })

    // Advance into coding burst (~2700ms & ~2900ms) -> alternates code-1 <-> code-2!
    for (let t = 950; t <= 2700; t += 50) {
      clock = t
      ctrl.tick()
    }
    assert.equal(ctrl.getStatus().phase, 'coding')
    const codeFrameA = ctrl.getStatus().frame
    assert.ok(codeFrameA === 'code-1' || codeFrameA === 'code-2')
    clock = 2860
    ctrl.tick()
    const codeFrameB = ctrl.getStatus().frame
    assert.ok(codeFrameB === 'code-1' || codeFrameB === 'code-2')
    assert.notEqual(codeFrameB, codeFrameA)

    // Leaving working smoothly fades back to Live2D opacity=1 and hides work-stage.
    state = 'idle'
    for (let t = 2910; t <= 3300; t += 50) {
      clock = t
      ctrl.tick()
    }
    assert.equal(ctrl.getStatus().active, false)
    assert.equal(ctrl.getStatus().propsMounted, false)
    assert.equal(live2dCanvas.style.opacity, '1')
    assert.equal(workCanvas.style.opacity, '0')
    assert.equal(workCanvas.style.display, 'none')

    // Suppressing (idle cute roll) or switching away from ds-h-v3 immediately clears.
    state = 'working'
    clock = 3350
    ctrl.tick()
    assert.equal(ctrl.getStatus().propsMounted, true)
    suppressed = true
    clock = 3370
    ctrl.tick()
    assert.equal(ctrl.getStatus().propsMounted, false)
    assert.equal(live2dCanvas.style.opacity, '1')
    suppressed = false
    clock = 3380
    ctrl.tick()
    assert.equal(ctrl.getStatus().propsMounted, true)
    modelId = 'hiyori'
    clock = 3400
    ctrl.tick()
    assert.equal(ctrl.getStatus().propsMounted, false)
    assert.equal(live2dCanvas.style.opacity, '1')
    assert.equal(paramOverlays[paramOverlays.length - 1], null)
    assert.equal(stageTransforms[stageTransforms.length - 1], null)
    void dragging
    void visible
  })
})

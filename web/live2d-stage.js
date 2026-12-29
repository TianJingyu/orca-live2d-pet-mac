(() => {
  const ns = (window.Live2DPet = window.Live2DPet || {});

  const ALPHA_VISIBLE = 16;
  const HIT_PROBE_RADIUS = 8;
  const SPATIAL_TAP = { headMaxNy: 0.32, legMinNy: 0.82, armMinNy: 0.28 };
  const RECOVERY_STORAGE_KEY = "orca_live2d_webgl_recoveries";
  const RECOVERY_WINDOW_MS = 20000;
  const RECOVERY_MAX_ATTEMPTS = 2;

  /**
   * Self-heals transient WebGL context losses (GPU driver reset / sleep-wake) with a
   * bounded reload budget so permanent GPU failures degrade gracefully instead of looping.
   */
  class WebGLRecoveryGuard {
    constructor(canvas, bridge, onPermanentFailure) {
      this.canvas = canvas;
      this.bridge = bridge;
      this.onPermanentFailure = onPermanentFailure;
      this.recoverTimer = 0;
    }

    readRecentAttempts(now) {
      try {
        const raw = window.sessionStorage.getItem(RECOVERY_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((ts) => typeof ts === "number" && now - ts < RECOVERY_WINDOW_MS);
      } catch {
        return [];
      }
    }

    recordAttempt(attempts) {
      try {
        window.sessionStorage.setItem(RECOVERY_STORAGE_KEY, JSON.stringify(attempts));
      } catch {
        // Ignore private/disabled storage errors.
      }
    }

    install() {
      if (!this.canvas) return;
      this.canvas.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        const now = Date.now();
        const recent = this.readRecentAttempts(now);
        if (recent.length >= RECOVERY_MAX_ATTEMPTS) {
          this.bridge.log("error", "webglcontextlost exceeded retry budget; showing fallback card");
          this.onPermanentFailure("WebGL 渲染上下文多次丢失，已停止自动重载");
          return;
        }
        recent.push(now);
        this.recordAttempt(recent);
        this.bridge.log(
          "warn",
          `webglcontextlost detected (attempt ${recent.length}/${RECOVERY_MAX_ATTEMPTS}); reloading stage`
        );
        if (!this.recoverTimer) {
          this.recoverTimer = setTimeout(() => {
            window.location.reload();
          }, 800);
        }
      });
    }
  }

  /**
   * Coordinates Live2D motion group resolution, priority interruption, singing clip looping,
   * and CCGUI lyric cue synchronization.
   */
  class MotionDirector {
    constructor(bridge, callbacks) {
      this.bridge = bridge;
      this.callbacks = callbacks;
      this.model = null;
      this.motionDefs = {};
      this.motionSeq = 0;
      this.lastRequest = null;
      this.currentMotion = null;
      this.scriptedMotion = null;
      this.focusSuppressed = false;
    }

    static parseScript(def) {
      const ext = def && typeof def === "object" ? def.CCGUI : null;
      if (!ext || typeof ext !== "object") return null;
      const loop = ext.Loop === true;
      const lyrics = ext.Lyrics;
      if (
        lyrics &&
        typeof lyrics.Duration === "number" &&
        lyrics.Duration > 0 &&
        Array.isArray(lyrics.Cues) &&
        lyrics.Cues.length > 0
      ) {
        return { loop, lyrics: { duration: lyrics.Duration, cues: lyrics.Cues } };
      }
      return loop ? { loop } : null;
    }

    bindModel(model, motionDefs) {
      this.model = model;
      this.motionDefs = motionDefs || {};
      const mm = model?.internalModel?.motionManager;
      if (mm && typeof mm.on === "function") {
        mm.on("motionStart", (group, index) => this.handleMotionStart(group, index));
        mm.on("motionFinish", () => this.handleMotionFinish());
      }
    }

    resolveMotion(candidates) {
      const defs =
        this.model?.internalModel?.motionManager?.definitions || this.motionDefs || {};
      const keys = Object.keys(defs);
      const norm = (s) => s.replace(/[_\s-]/g, "").toLowerCase();
      for (const c of candidates) {
        const k = keys.find((x) => norm(x) === norm(c));
        if (k && Array.isArray(defs[k]) && defs[k].length > 0) {
          return { group: k, count: defs[k].length };
        }
      }
      return null;
    }

    hasMotionGroup(candidates) {
      return Boolean(this.resolveMotion(candidates));
    }

    hasActiveLyrics() {
      return Boolean(this.scriptedMotion?.script?.lyrics);
    }

    isPlayingInteraction() {
      return Boolean(
        (this.lastRequest?.kind === "interaction" || this.lastRequest?.kind === "idle_cute") &&
          this.lastRequest.phase === "playing"
      );
    }

    resolveCuteMotionGroups() {
      const defs =
        this.model?.internalModel?.motionManager?.definitions || this.motionDefs || {};
      const out = [];
      const candidates = ["TapHead", "TapJump", "TapArm", "TapBody", "SourceIdle"];
      for (const c of candidates) {
        const found = this.resolveMotion([c]);
        if (found) {
          out.push({ group: found.group, count: found.count });
        }
      }
      const idle = this.resolveMotion(["Idle"]);
      if (idle && idle.count > 1) {
        out.push({ group: idle.group, count: idle.count, alternateIdle: true });
      }
      return out;
    }

    pauseScript() {
      if (!this.scriptedMotion || this.scriptedMotion.tickAt === null) return;
      this.scriptedMotion.elapsedMs += performance.now() - this.scriptedMotion.tickAt;
      this.scriptedMotion.tickAt = null;
    }

    clearScript() {
      this.scriptedMotion = null;
      this.callbacks.onClearLyricBubble();
    }

    syncLyrics(isActive) {
      const pb = this.scriptedMotion;
      if (!pb) return;
      const playingSame =
        isActive &&
        this.currentMotion &&
        this.currentMotion.phase === "playing" &&
        this.currentMotion.req === this.lastRequest &&
        this.currentMotion.group === pb.group &&
        this.currentMotion.index === pb.index;
      if (!playingSame) {
        this.pauseScript();
        return;
      }
      const now = performance.now();
      if (pb.tickAt !== null) {
        pb.elapsedMs += now - pb.tickAt;
      }
      pb.tickAt = now;
      const lyrics = pb.script?.lyrics;
      if (!lyrics) return;
      const sec = (pb.elapsedMs / 1000) % lyrics.duration;
      let idx = pb.cueIndex;
      if (idx < 0 || lyrics.cues[idx].Time > sec) idx = 0;
      while (idx + 1 < lyrics.cues.length && lyrics.cues[idx + 1].Time <= sec) {
        idx += 1;
      }
      if (idx !== pb.cueIndex) {
        pb.cueIndex = idx;
        this.callbacks.onLyricCue(lyrics.cues[idx].Text);
      }
    }

    async startGroup(
      candidates,
      { index, kind = "state", slot = "", resume = false } = {}
    ) {
      if (!this.model) return false;
      const found = this.resolveMotion(candidates);
      if (!found) return false;
      const pickedIndex =
        typeof index === "number" && index >= 0 && index < found.count
          ? index
          : Math.floor(Math.random() * found.count);
      this.pauseScript();
      if (kind !== "interaction" && kind !== "idle_cute" && !resume) {
        this.clearScript();
      }
      const req = {
        seq: ++this.motionSeq,
        kind,
        slot,
        group: found.group,
        index: pickedIndex,
        resume,
        phase: "pending",
      };
      this.lastRequest = req;
      this.currentMotion = null;
      try {
        const mm = this.model.internalModel?.motionManager;
        if (mm && typeof mm.stopAllMotions === "function") {
          mm.stopAllMotions();
        }
        const isSingingClip = /^working$/i.test(found.group);
        this.focusSuppressed = kind === "interaction" || kind === "idle_cute" || isSingingClip;
        if (this.focusSuppressed) {
          this.model.internalModel?.focusController?.focus?.(0, 0, true);
        }
        const ok = await this.model.motion(found.group, pickedIndex, 3);
        if (req.seq !== this.motionSeq) return false;
        if (!ok) {
          req.phase = "failed";
          this.focusSuppressed = false;
          if (kind === "interaction" && this.scriptedMotion) {
            void this.startGroup([this.scriptedMotion.group], {
              index: this.scriptedMotion.index,
              kind: "state",
              slot: this.callbacks.getCurrentState() || "",
              resume: true,
            });
          }
        }
        return Boolean(ok);
      } catch (err) {
        if (req.seq === this.motionSeq) {
          req.phase = "failed";
          this.focusSuppressed = false;
        }
        this.bridge.log("warn", `motion play failed (${found.group}[${pickedIndex}]): ${err}`);
        return false;
      }
    }

    handleMotionStart(group, index) {
      const pending = this.lastRequest;
      const matched =
        pending &&
        pending.phase === "pending" &&
        pending.group === group &&
        pending.index === index
          ? pending
          : null;
      if (matched) matched.phase = "playing";
      this.currentMotion = { group, index, phase: "playing", req: matched };
      if (matched && matched.kind === "state") {
        if (!matched.resume) {
          const rawList = this.motionDefs[group] || [];
          const script = MotionDirector.parseScript(rawList[index]);
          this.scriptedMotion = script
            ? {
                group,
                index,
                script,
                elapsedMs: 0,
                tickAt: null,
                cueIndex: -1,
              }
            : null;
        }
        if (this.scriptedMotion) {
          this.scriptedMotion.cueIndex = -1;
          this.syncLyrics(this.callbacks.isActive());
        }
      }
    }

    handleMotionFinish() {
      const finished = this.currentMotion;
      if (!finished || finished.phase !== "playing") return;
      this.pauseScript();
      finished.phase = "finished";
      const req = finished.req;
      if (!req || req !== this.lastRequest || req.phase !== "playing") return;
      req.phase = "finished";
      // Defer past pixi-live2d-display's synchronous post-finish auto-Idle reservation.
      queueMicrotask(() => {
        if (!this.model || req.seq !== this.motionSeq || req !== this.lastRequest) return;
        this.focusSuppressed = false;
        this.callbacks.onMotionFinished(req);
      });
    }
  }

  /**
   * Encapsulates the PixiJS WebGL2 renderer, Live2D model framing, ticker throttling,
   * alpha-channel hit probing, and spatial tap classification.
   */
  class Live2DStage {
    constructor(canvas, bridge) {
      this.canvas = canvas;
      this.bridge = bridge;
      this.app = null;
      this.model = null;
      this.motionDefs = {};
      this.artBoundsLocal = null;
      this.visualCenterLocal = null;
      this.mouthLocalPos = null;
      this.baseTransform = null;
      this.modelRawSize = null;
      this.transformSlots = { idleCute: null, working: null };
      this.paramOverlaySlots = { idleCute: null, working: null };
      this.currentRotationRad = 0;
      this.cuteParamIds = {};
      this.hasV3Rig = false;
      this.cuteExpressionNames = [];
      this.gazeAnchorNdc = { x: 0.5, y: 0.48 };
      this.gazeParameterIds = null;
      this.resizeTimer = 0;
      this.userZoom = 1;
      this.bottomPadding = 8;
      this.fitWidthRatio = 0.86;
      this.fitHeightRatio = 0.82;
      this.getViewportSize = () => ({
        width: Math.max(120, Math.round(window.innerWidth)),
        height: Math.max(140, Math.round(window.innerHeight)),
      });
    }

    getCssSize() {
      const sw = Number(this.app?.screen?.width) || 0;
      const sh = Number(this.app?.screen?.height) || 0;
      if (sw > 0 && sh > 0) {
        return { width: sw, height: sh };
      }
      const res = Number(this.app?.renderer?.resolution) || 1;
      return {
        width: (this.canvas?.width || 1) / res,
        height: (this.canvas?.height || 1) / res,
      };
    }

    setZoomFactor(factor) {
      const next =
        typeof factor === "number" && Number.isFinite(factor)
          ? Math.max(0.6, Math.min(1.6, factor))
          : 1;
      if (Math.abs(next - this.userZoom) < 0.001) return;
      this.userZoom = next;
      this.fitModelToCanvas();
    }

    get isReady() {
      return Boolean(this.app && this.model && this.canvas);
    }

    static checkRuntimeCapabilities() {
      const checks = {
        hasPIXI: typeof window.PIXI === "object",
        hasLive2DModel: Boolean(window.PIXI?.live2d?.Live2DModel),
        hasCubismCore: typeof window.Live2DCubismCore === "object",
        hasLive2D2: typeof window.Live2D === "function",
        hasWebGL2: false,
      };
      try {
        const probeCanvas = document.createElement("canvas");
        const gl = probeCanvas.getContext("webgl2");
        checks.hasWebGL2 = Boolean(gl);
      } catch {
        checks.hasWebGL2 = false;
      }
      return checks;
    }

    initPixi(onFrameTick, opts = {}) {
      if (window.PIXI.settings && window.PIXI.ENV?.WEBGL2 !== undefined) {
        window.PIXI.settings.PREFER_ENV = window.PIXI.ENV.WEBGL2;
      }
      if (typeof opts.getViewportSize === "function") {
        this.getViewportSize = opts.getViewportSize;
      }
      if (typeof opts.bottomPadding === "number" && Number.isFinite(opts.bottomPadding)) {
        this.bottomPadding = opts.bottomPadding;
      }
      if (typeof opts.fitWidthRatio === "number" && Number.isFinite(opts.fitWidthRatio)) {
        this.fitWidthRatio = Math.max(0.3, Math.min(1.0, opts.fitWidthRatio));
      }
      if (typeof opts.fitHeightRatio === "number" && Number.isFinite(opts.fitHeightRatio)) {
        this.fitHeightRatio = Math.max(0.3, Math.min(1.0, opts.fitHeightRatio));
      }
      const vp = this.getViewportSize();
      const useRetina = opts.retina === true;
      const resolution = useRetina ? Math.min(window.devicePixelRatio || 1, 2) : 1;
      this.app = new window.PIXI.Application({
        view: this.canvas,
        width: Math.max(120, Math.round(vp.width || this.canvas.width || 320)),
        height: Math.max(140, Math.round(vp.height || this.canvas.height || 390)),
        backgroundAlpha: 0,
        antialias: useRetina,
        resolution,
        autoDensity: useRetina,
        powerPreference: "low-power",
        preserveDrawingBuffer: true,
      });
      this.app.ticker.maxFPS = 30;
      this.app.ticker.add(onFrameTick);

      window.addEventListener("resize", () => {
        if (this.resizeTimer) clearTimeout(this.resizeTimer);
        this.resizeTimer = setTimeout(() => this.resizeToViewport(), 24);
      });
    }

    async loadModel(modelUrl, director) {
      const resp = await fetch(modelUrl);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} loading ${modelUrl}`);
      }
      const json = await resp.json();
      this.motionDefs = (json.FileReferences && json.FileReferences.Motions) || {};
      const Live2DModel = window.PIXI.live2d.Live2DModel;
      const loaded = await new Promise((resolve, reject) => {
        const pending = Live2DModel.fromSync(modelUrl, {
          autoInteract: false,
          autoUpdate: true,
          onLoad: () => resolve(pending),
          onError: (err) => reject(err),
        });
      });
      if (this.model) {
        try {
          this.app.stage.removeChild(this.model);
          this.model.destroy();
        } catch {}
        this.model = null;
      }
      this.artBoundsLocal = null;
      this.visualCenterLocal = null;
      this.mouthLocalPos = null;
      this.baseTransform = null;
      this.transformSlots = { idleCute: null, working: null };
      this.paramOverlaySlots = { idleCute: null, working: null };
      this.currentRotationRad = 0;
      this.cuteExpressionNames = [];
      this.model = loaded;
      const sx0 = loaded.scale?.x || 1;
      this.modelRawSize = {
        w: (loaded.width || 1) / sx0,
        h: (loaded.height || 1) / sx0,
      };
      this.app.stage.addChild(loaded);

      // Probe happy / cute expressions declared by the model manifest or expression manager.
      try {
        const manifestExprs = Array.isArray(json.FileReferences?.Expressions)
          ? json.FileReferences.Expressions
          : [];
        const cuteRe = /happy|smile|joy|blush|shy|wink|cute|love|star|excited|cheer/i;
        for (const entry of manifestExprs) {
          const name = String(entry?.Name || entry?.name || "").trim();
          if (name && cuteRe.test(name)) this.cuteExpressionNames.push(name);
        }
        if (this.cuteExpressionNames.length === 0) {
          const emDefs = loaded?.internalModel?.motionManager?.expressionManager?.definitions;
          if (Array.isArray(emDefs)) {
            for (const entry of emDefs) {
              const name = String(entry?.Name || entry?.name || "").trim();
              if (name && cuteRe.test(name)) this.cuteExpressionNames.push(name);
            }
          }
        }
      } catch {}

      const vp = this.getViewportSize();
      const vw = Math.max(120, Math.round(vp.width));
      const vh = Math.max(140, Math.round(vp.height));
      try {
        this.app.renderer.resize(vw, vh);
      } catch {}
      this.fitModelToCanvas();
      setTimeout(() => this.measureAndRefitVisibleArt(), 250);

      director.bindModel(loaded, this.motionDefs);
      this.installModelGazeBridge(loaded);
      this.computeGazeAnchorFromModel(loaded);
      return this.motionDefs;
    }

    tryTriggerCuteExpression() {
      if (!this.model || this.cuteExpressionNames.length === 0) return false;
      if (typeof this.model.expression !== "function") return false;
      try {
        const name =
          this.cuteExpressionNames[Math.floor(Math.random() * this.cuteExpressionNames.length)];
        void this.model.expression(name);
        return true;
      } catch {
        return false;
      }
    }

    resetExpression() {
      if (!this.model || this.cuteExpressionNames.length === 0) return;
      try {
        const em = this.model.internalModel?.motionManager?.expressionManager;
        if (em && typeof em.resetExpression === "function") {
          em.resetExpression();
        }
      } catch {}
    }

    setStageOverlayTransform(slotOrTransform, maybeTransform) {
      let slot = "idleCute";
      let tr = null;
      if (typeof slotOrTransform === "string") {
        slot = slotOrTransform;
        tr = maybeTransform || null;
      } else {
        tr = slotOrTransform || null;
      }
      if (tr) {
        this.transformSlots[slot] = {
          offsetX: Number(tr.offsetX) || 0,
          offsetY: Number(tr.offsetY) || 0,
          rotation: Number(tr.rotation) || 0,
          scaleMult:
            typeof tr.scaleMult === "number" && Number.isFinite(tr.scaleMult)
              ? Math.max(0.65, Math.min(1.25, tr.scaleMult))
              : 1,
        };
      } else {
        this.transformSlots[slot] = null;
      }
      this.applyStageTransform();
    }

    applyStageTransform() {
      if (!this.model || !this.baseTransform) return;
      const bt = this.baseTransform;
      const a = this.transformSlots.idleCute;
      const b = this.transformSlots.working;
      const offsetX = (a?.offsetX || 0) + (b?.offsetX || 0);
      const offsetY = (a?.offsetY || 0) + (b?.offsetY || 0);
      const rotation = (a?.rotation || 0) + (b?.rotation || 0);
      const scaleMult = (a?.scaleMult ?? 1) * (b?.scaleMult ?? 1);
      this.currentRotationRad = rotation;

      const s = bt.scale * scaleMult;
      const cos = Math.cos(rotation);
      const sin = Math.sin(rotation);
      this.model.scale.set(s);
      this.model.rotation = rotation;
      this.model.x = bt.vcx + offsetX - s * (bt.cx * cos - bt.cy * sin);
      this.model.y = bt.vcy + offsetY - s * (bt.cx * sin + bt.cy * cos);
      this.refreshGazeAnchorNdc();
    }

    getCurrentRotationDeg() {
      return +(this.currentRotationRad * (180 / Math.PI)).toFixed(2);
    }

    getArtScreenBounds() {
      if (this.baseTransform) {
        return {
          left: this.baseTransform.artLeft,
          top: this.baseTransform.artTop,
          width: this.baseTransform.artW,
          height: this.baseTransform.artH,
          bottom: this.baseTransform.artBottom,
          cx: this.baseTransform.vcx,
          cy: this.baseTransform.vcy,
        };
      }
      const { width, height } = this.getCssSize();
      return {
        left: width * 0.16,
        top: height * 0.35,
        width: width * 0.68,
        height: height * 0.62,
        bottom: height - this.bottomPadding,
        cx: width * 0.5,
        cy: height * 0.66,
      };
    }

    setCuteParamOverlay(params) {
      this.paramOverlaySlots.idleCute = params ? { ...params } : null;
    }

    setWorkingParamOverlay(params) {
      this.paramOverlaySlots.working = params ? { ...params } : null;
    }

    applyParamOverlaysToCore(core) {
      const a = this.paramOverlaySlots.idleCute;
      const b = this.paramOverlaySlots.working;
      if (!a && !b) return;
      const ids = this.cuteParamIds || {};
      const addVal = (key, amount) => {
        const id = ids[key];
        if (!id || !amount || !Number.isFinite(amount)) return;
        core.addParameterValueById(id, amount);
      };
      const setVal = (key, value) => {
        const id = ids[key];
        if (!id || typeof value !== "number" || !Number.isFinite(value)) return;
        if (typeof core.setParameterValueById === "function") {
          core.setParameterValueById(id, value);
        } else {
          core.addParameterValueById(id, value);
        }
      };

      const sum = (k) => (Number(a?.[k]) || 0) + (Number(b?.[k]) || 0);
      addVal("angleX", sum("angleX"));
      addVal("angleY", sum("angleY"));
      addVal("angleZ", sum("angleZ"));
      addVal("bodyX", sum("bodyX"));
      addVal("bodyZ", sum("bodyZ"));
      addVal("v3HeadTilt", sum("v3HeadTilt"));
      addVal("v3BodyTilt", sum("v3BodyTilt"));
      addVal("eyeBallX", sum("eyeBallX"));
      addVal("eyeBallY", sum("eyeBallY"));
      addVal("browLY", sum("browLY"));
      addVal("browRY", sum("browRY"));
      addVal("armL", sum("armL"));
      addVal("armR", sum("armR"));
      addVal("wristL", sum("wristL"));
      addVal("wristR", sum("wristR"));
      addVal("earPoseL", sum("earPoseL"));
      addVal("earPoseR", sum("earPoseR"));
      addVal("earL", sum("earL"));
      addVal("earR", sum("earR"));
      addVal("tailSwing", sum("tailSwing"));
      addVal("wingFlap", sum("wingFlap"));
      addVal("starGlow", sum("starGlow"));
      addVal("jumpY", sum("jumpY"));
      addVal("celebrate", sum("celebrate"));

      const pickDefined = (k) =>
        typeof b?.[k] === "number" ? b[k] : typeof a?.[k] === "number" ? a[k] : null;
      const cheek = pickDefined("cheek");
      if (cheek !== null) setVal("cheek", Math.max(0, Math.min(1, cheek)));
      const eyeSmile = pickDefined("eyeSmile");
      if (eyeSmile !== null) setVal("eyeSmile", Math.max(0, Math.min(1, eyeSmile)));
      const eyeLSmile = pickDefined("eyeLSmile");
      if (eyeLSmile !== null) setVal("eyeLSmile", Math.max(0, Math.min(1, eyeLSmile)));
      const eyeRSmile = pickDefined("eyeRSmile");
      if (eyeRSmile !== null) setVal("eyeRSmile", Math.max(0, Math.min(1, eyeRSmile)));
      const eyeLOpen = pickDefined("eyeLOpen");
      if (eyeLOpen !== null) setVal("eyeLOpen", Math.max(0, Math.min(1.2, eyeLOpen)));
      const eyeROpen = pickDefined("eyeROpen");
      if (eyeROpen !== null) setVal("eyeROpen", Math.max(0, Math.min(1.2, eyeROpen)));
      const mouthOpenY = pickDefined("mouthOpenY");
      if (mouthOpenY !== null) setVal("mouthOpenY", Math.max(0, Math.min(1, mouthOpenY)));
      const mouthForm = pickDefined("mouthForm");
      if (mouthForm !== null) setVal("mouthForm", Math.max(-1, Math.min(1, mouthForm)));
      const mouthEmote = pickDefined("mouthEmote");
      if (mouthEmote !== null) setVal("mouthEmote", Math.max(-1, Math.min(1, mouthEmote)));
    }

    /**
     * Locates the true screen-space normalized anchor `(nx, ny)` in `[0..1]` of the character's
     * irises/face so left/right/up/down cursor tracking is centered on the eyes rather than
     * the outer window border (eliminating left/right asymmetry when docked at corners).
     */
    computeGazeAnchorFromModel(model) {
      try {
        const internal = model?.internalModel;
        const core = internal?.coreModel;
        const raw = core?.getModel?.();
        const d = raw?.drawables;
        const ppu = Number(internal?.pixelsPerUnit) || 0;
        const origW = Number(internal?.originalWidth) || 0;
        const origH = Number(internal?.originalHeight) || 0;
        if (!d || !(ppu > 0) || !(origW > 0) || !(origH > 0)) return;

        let sx = 0;
        let sy = 0;
        let count = 0;
        const matchOrder = [
          /eye.*iris|pupil|eyeball/i,
          /head_face|face/i,
        ];
        for (const re of matchOrder) {
          for (let i = 0; i < d.count; i++) {
            if (d.opacities[i] <= 0.01 || !re.test(d.ids[i])) continue;
            const vp = d.vertexPositions[i];
            for (let j = 0; j < vp.length; j += 2) {
              sx += vp[j] * ppu + origW * 0.5;
              sy += -vp[j + 1] * ppu + origH * 0.5;
              count += 1;
            }
          }
          if (count > 0) break;
        }
        if (count > 0) {
          this.eyeLocalPos = { x: sx / count, y: sy / count };
          this.refreshGazeAnchorNdc();
        }

        // Also locate mouth center in local model space so foreground feeding spoon
        // and mouth-corner rice grains track head lean/sway/zoom accurately.
        const mouthPatterns = [
          /v3_mouth_happy|v3_mouth_neutral/i,
          /mouth_happy|mouth_neutral|mouth_smile/i,
          /mouth/i,
        ];
        for (const mre of mouthPatterns) {
          let mx = 0;
          let my = 0;
          let mcount = 0;
          for (let i = 0; i < d.count; i++) {
            if (d.opacities[i] <= 0.01 || !mre.test(d.ids[i])) continue;
            const vp = d.vertexPositions[i];
            for (let j = 0; j < vp.length; j += 2) {
              mx += vp[j] * ppu + origW * 0.5;
              my += -vp[j + 1] * ppu + origH * 0.5;
              mcount += 1;
            }
          }
          if (mcount > 0) {
            this.mouthLocalPos = { x: mx / mcount, y: my / mcount };
            break;
          }
        }
      } catch {}
    }

    getMouthScreenPos() {
      if (this.model && this.mouthLocalPos) {
        const s = this.model.scale?.x || 1;
        const rot = Number(this.model.rotation) || 0;
        const cos = Math.cos(rot);
        const sin = Math.sin(rot);
        const lx = this.mouthLocalPos.x;
        const ly = this.mouthLocalPos.y;
        const x = this.model.x + s * (lx * cos - ly * sin);
        const y = this.model.y + s * (lx * sin + ly * cos);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          return { x, y };
        }
      }
      const art = this.getArtScreenBounds();
      const wt = this.transformSlots?.working || {};
      const it = this.transformSlots?.idleCute || {};
      const ox = (Number(wt.offsetX) || 0) + (Number(it.offsetX) || 0);
      const oy = (Number(wt.offsetY) || 0) + (Number(it.offsetY) || 0);
      return {
        x: art.left + art.width * 0.485 + ox,
        y: art.top + art.height * 0.48 + oy,
      };
    }

    refreshGazeAnchorNdc() {
      if (!this.model || !this.canvas || !this.eyeLocalPos) return;
      const { width: w, height: h } = this.getCssSize();
      const scale = this.model.scale?.x || 1;
      const ex = (this.model.x + this.eyeLocalPos.x * scale) / (w || 1);
      const ey = (this.model.y + this.eyeLocalPos.y * scale) / (h || 1);
      if (Number.isFinite(ex) && Number.isFinite(ey)) {
        this.gazeAnchorNdc = {
          x: Math.max(0.15, Math.min(0.85, ex)),
          y: Math.max(0.15, Math.min(0.85, ey)),
        };
      }
    }

    /**
     * Converts window-relative cursor coordinates `(lx, ly)` into proximity-gated, gentle
     * `[-1..1]` gaze inputs centered on the character's eyes.
     *
     * When the cursor moves outside the near-field halo around the pet (`distNorm >= 1`),
     * `atten` smoothly decays to `0` so the pet returns to facing straight ahead instead
     * of staring sideways while you work elsewhere on screen.
     */
    computeSymmetricGaze(fallbackGx, fallbackGy, lx, ly) {
      if (
        typeof lx !== "number" ||
        typeof ly !== "number" ||
        !Number.isFinite(lx) ||
        !Number.isFinite(ly)
      ) {
        return { x: fallbackGx, y: fallbackGy };
      }
      const ax = this.gazeAnchorNdc?.x ?? 0.5;
      const ay = this.gazeAnchorNdc?.y ?? 0.48;
      const dx = lx - ax;
      const dy = ay - ly;

      // Outer proximity halo (~1.35x window width, ~1.25x window height from eyes):
      // beyond this ellipse the pet ignores the cursor and faces forward (0, 0).
      const outerRx = 1.35;
      const outerRy = 1.25;
      const distNorm = Math.hypot(dx / outerRx, dy / outerRy);
      if (distNorm >= 1.0) {
        return { x: 0, y: 0 };
      }

      // Inner full-attention zone (`distNorm <= 0.48`), then smoothstep fade-out to `0` at `1.0`.
      let atten = 1.0;
      if (distNorm > 0.48) {
        const t = (distNorm - 0.48) / (1.0 - 0.48);
        atten = 1.0 - t * t * (3.0 - 2.0 * t);
      }

      const rawX = Math.max(-1, Math.min(1, dx / 0.72));
      const rawY = Math.max(-1, Math.min(1, dy / 0.68));
      return { x: rawX * atten, y: rawY * atten };
    }

    /**
     * Bridges models that omit standard `ParamAngleX`/`ParamAngleY` (such as `ds-h-v3`,
     * which rigs `ParamAngleZ`, `ParamBodyAngleZ`, `ParamV3HeadTilt`, `ParamV3BodyTilt`)
     * so `focusController` produces visible head, body, hair-physics, and eye tracking.
     */
    installModelGazeBridge(model) {
      const internal = model?.internalModel;
      const core = internal?.coreModel;
      const rawParams = core?.getModel?.()?.parameters;
      if (!internal || !core || !rawParams || typeof internal.updateFocus !== "function") {
        this.bridge.log("warn", "gaze bridge skipped: internalModel/coreModel missing");
        return;
      }
      const existingIds = new Set(Array.isArray(rawParams.ids) ? rawParams.ids : []);
      // Note: `core.getParameterIndex()` expects a `CubismId` handle, NOT a plain string!
      const resolveId = (name) => {
        if (!Array.isArray(rawParams.ids)) return null;
        const idx = rawParams.ids.indexOf(name);
        if (idx < 0 || idx >= rawParams.count) return null;
        return typeof core.getParameterId === "function" ? core.getParameterId(idx) : null;
      };

      this.cuteParamIds = {
        angleX: resolveId("ParamAngleX"),
        angleY: resolveId("ParamAngleY"),
        angleZ: resolveId("ParamAngleZ"),
        bodyX: resolveId("ParamBodyAngleX"),
        bodyZ: resolveId("ParamBodyAngleZ"),
        v3HeadTilt: resolveId("ParamV3HeadTilt"),
        v3BodyTilt: resolveId("ParamV3BodyTilt"),
        eyeLOpen: resolveId("ParamEyeLOpen"),
        eyeROpen: resolveId("ParamEyeROpen"),
        eyeBallX: resolveId("ParamEyeBallX"),
        eyeBallY: resolveId("ParamEyeBallY"),
        eyeSmile: resolveId("ParamEyeSmile"),
        eyeLSmile: resolveId("ParamEyeLSmile"),
        eyeRSmile: resolveId("ParamEyeRSmile"),
        browLY: resolveId("ParamBrowLY"),
        browRY: resolveId("ParamBrowRY"),
        cheek: resolveId("ParamCheek"),
        mouthForm: resolveId("ParamMouthForm"),
        mouthEmote: resolveId("ParamMouthEmote"),
        mouthOpenY: resolveId("ParamMouthOpenY"),
        armL: resolveId("ParamArmL"),
        armR: resolveId("ParamArmR"),
        wristL: resolveId("ParamWristL"),
        wristR: resolveId("ParamWristR"),
        earPoseL: resolveId("ParamEarPoseL"),
        earPoseR: resolveId("ParamEarPoseR"),
        earL: resolveId("ParamEarL"),
        earR: resolveId("ParamEarR"),
        tailSwing: resolveId("ParamTailSwing"),
        wingFlap: resolveId("ParamWingFlap"),
        starGlow: resolveId("ParamStarGlow"),
        jumpY: resolveId("ParamJumpY"),
        celebrate: resolveId("ParamCelebrate"),
      };
      this.hasV3Rig = Boolean(this.cuteParamIds.v3HeadTilt || this.cuteParamIds.v3BodyTilt);

      const hasStandardXY =
        existingIds.has("ParamAngleX") && existingIds.has("ParamAngleY");
      if (hasStandardXY) {
        const origUpdateFocus = internal.updateFocus.bind(internal);
        internal.updateFocus = () => {
          const fc = internal.focusController;
          if (fc) {
            const savedX = fc.x;
            const savedY = fc.y;
            // Tone down default +/-30 deg swing to a gentler +/-13.5 deg.
            fc.x = savedX * 0.45;
            fc.y = savedY * 0.45;
            try {
              origUpdateFocus();
            } finally {
              fc.x = savedX;
              fc.y = savedY;
            }
          }
          this.applyParamOverlaysToCore(core);
        };
        this.bridge.log("info", "gaze bridge: damped standard ParamAngleX/Y + cute/working overlays");
        return;
      }

      const idEyeX = this.cuteParamIds.eyeBallX;
      const idEyeY = this.cuteParamIds.eyeBallY;
      const idAngleX = this.cuteParamIds.angleX;
      const idAngleY = this.cuteParamIds.angleY;
      const idAngleZ = this.cuteParamIds.angleZ;
      const idBodyX = this.cuteParamIds.bodyX;
      const idBodyZ = this.cuteParamIds.bodyZ;
      const idV3HeadTilt = this.cuteParamIds.v3HeadTilt;
      const idV3BodyTilt = this.cuteParamIds.v3BodyTilt;
      const idV3Wait = resolveId("ParamV3Wait");
      const idV3ThinkB = resolveId("ParamV3ThinkB");
      const hasV3Rig = this.hasV3Rig;

      // Vertex deformation ground truth measured from `ds-h-v3.moc3`:
      //   +ParamEyeBallX  -> iris moves RIGHT (+dx)
      //   +ParamAngleZ    -> head tilts RIGHT (+dx)
      //   +ParamBodyAngleZ-> upper body leans RIGHT (+dx)
      //   +ParamV3HeadTilt-> head moves LEFT (-dx = -0.112) & DOWN (-dy)! (inverted sign!)
      //   +ParamV3BodyTilt-> body leans LEFT (-dx = -0.062)! (inverted sign!)
      //   Waiting motion sets ParamV3HeadTilt = +17.3 (tilts head LEFT); dampen gaze tilt when active.
      this.bridge.log(
        "info",
        `gaze bridge bound: eyeX=${Boolean(idEyeX)} eyeY=${Boolean(idEyeY)} angleZ=${Boolean(idAngleZ)} headTilt=${Boolean(idV3HeadTilt)} bodyZ=${Boolean(idBodyZ)}`
      );

      internal.updateFocus = () => {
        const fc = internal.focusController;
        const fx = fc ? Number(fc.x) || 0 : 0;
        const fy = fc ? Number(fc.y) || 0 : 0;
        if (Math.abs(fx) >= 0.001 || Math.abs(fy) >= 0.001) {
          const waitWeight = idV3Wait ? Number(core.getParameterValueById?.(idV3Wait)) || 0 : 0;
          const thinkWeight = idV3ThinkB ? Number(core.getParameterValueById?.(idV3ThinkB)) || 0 : 0;
          const poseDamp = waitWeight > 0.2 ? 0.35 : thinkWeight > 0.2 ? 0.65 : 1.0;

          if (idEyeX) core.addParameterValueById(idEyeX, fx * 0.72);
          if (idEyeY) core.addParameterValueById(idEyeY, fy * 0.72);

          if (idAngleX) {
            core.addParameterValueById(idAngleX, fx * 12);
          } else if (idAngleZ) {
            core.addParameterValueById(idAngleZ, fx * 5.5 * poseDamp);
          }

          if (idAngleY) {
            core.addParameterValueById(idAngleY, fy * 10);
          } else if (idV3HeadTilt) {
            core.addParameterValueById(idV3HeadTilt, (-fx * 3.0 - fy * 1.8) * poseDamp);
          }

          if (idBodyX) {
            core.addParameterValueById(idBodyX, fx * 4);
          } else if (idBodyZ) {
            core.addParameterValueById(idBodyZ, fx * 1.8 * poseDamp);
          }

          if (hasV3Rig && idV3BodyTilt && !idBodyX) {
            core.addParameterValueById(idV3BodyTilt, -fx * 0.8 * poseDamp);
          }
        }
        this.applyParamOverlaysToCore(core);
      };
    }

    syncTickers(isActive, maxFps) {
      const fps = maxFps === 60 ? 60 : 30;
      const shared = window.PIXI?.Ticker?.shared;
      if (this.app?.ticker) {
        try {
          this.app.ticker.maxFPS = fps;
        } catch {}
      }
      if (shared) {
        try {
          shared.maxFPS = fps;
        } catch {}
      }
      if (this.model && this.model.autoUpdate !== isActive) {
        this.model.autoUpdate = isActive;
      }
      if (this.app?.ticker) {
        try {
          if (isActive) this.app.ticker.start();
          else this.app.ticker.stop();
        } catch {}
      }
      if (shared) {
        try {
          if (isActive) shared.start();
          else shared.stop();
        } catch {}
      }
    }

    resizeToViewport() {
      if (!this.isReady) return;
      const vp = this.getViewportSize();
      const w = Math.max(120, Math.round(vp.width));
      const h = Math.max(140, Math.round(vp.height));
      const cur = this.getCssSize();
      if (Math.round(cur.width) === w && Math.round(cur.height) === h) return;
      try {
        this.app.renderer.resize(w, h);
      } catch {}
      this.fitModelToCanvas();
    }

    fitModelToCanvas() {
      if (!this.isReady) return;
      const { width: cssW, height: cssH } = this.getCssSize();
      const zoom = this.userZoom || 1;
      if (this.artBoundsLocal) {
        const newScale =
          Math.min(
            (cssW * this.fitWidthRatio) / this.artBoundsLocal.w,
            (cssH * this.fitHeightRatio) / this.artBoundsLocal.h
          ) * zoom;
        const baseX = cssW * 0.5 - this.artBoundsLocal.centerX * newScale;
        const baseY = cssH - this.bottomPadding - this.artBoundsLocal.bottomY * newScale;
        const cx = this.visualCenterLocal?.cx ?? this.artBoundsLocal.centerX;
        const cy =
          this.visualCenterLocal?.cy ??
          this.artBoundsLocal.bottomY - this.artBoundsLocal.h * 0.5;
        const artW = this.artBoundsLocal.w * newScale;
        const artH = this.artBoundsLocal.h * newScale;
        const artLeft = baseX + (this.artBoundsLocal.centerX - this.artBoundsLocal.w * 0.5) * newScale;
        const artBottom = baseY + this.artBoundsLocal.bottomY * newScale;
        this.baseTransform = {
          x: baseX,
          y: baseY,
          scale: newScale,
          cx,
          cy,
          vcx: baseX + newScale * cx,
          vcy: baseY + newScale * cy,
          artLeft,
          artTop: artBottom - artH,
          artW,
          artH,
          artBottom,
        };
        this.applyStageTransform();
        this.app.render();
        return;
      }
      const rawScaleX = this.model.scale?.x || 1;
      const rawW = this.modelRawSize?.w || (this.model.width || 1) / rawScaleX;
      const rawH = this.modelRawSize?.h || (this.model.height || 1) / rawScaleX;
      const targetScale =
        Math.min((cssW * this.fitWidthRatio) / rawW, (cssH * this.fitHeightRatio) / rawH) * zoom;
      const baseX = (cssW - rawW * targetScale) / 2;
      const baseY = cssH - this.bottomPadding - rawH * targetScale;
      const cx = this.visualCenterLocal?.cx ?? rawW * 0.5;
      const cy = this.visualCenterLocal?.cy ?? rawH * 0.5;
      const artW = rawW * targetScale;
      const artH = rawH * targetScale;
      this.baseTransform = {
        x: baseX,
        y: baseY,
        scale: targetScale,
        cx,
        cy,
        vcx: baseX + targetScale * cx,
        vcy: baseY + targetScale * cy,
        artLeft: baseX,
        artTop: baseY,
        artW,
        artH,
        artBottom: baseY + artH,
      };
      this.applyStageTransform();
      this.app.render();
    }

    measureAndRefitVisibleArt() {
      if (!this.isReady) return;
      if (Math.abs(this.currentRotationRad) > 0.01) return;
      const gl = this.app.renderer?.gl;
      if (!gl || typeof gl.readPixels !== "function") return;
      try {
        const bw = this.canvas.width;
        const bh = this.canvas.height;
        const res = Number(this.app?.renderer?.resolution) || 1;
        const cssW = bw / res;
        const cssH = bh / res;
        const px = new Uint8Array(bw * bh * 4);
        gl.readPixels(0, 0, bw, bh, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let minX = bw,
          minY = bh,
          maxX = -1,
          maxY = -1;
        for (let y = 0; y < bh; y++) {
          for (let x = 0; x < bw; x++) {
            const a = px[(y * bw + x) * 4 + 3];
            if (a > ALPHA_VISIBLE) {
              const cy = bh - 1 - y;
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (cy < minY) minY = cy;
              if (cy > maxY) maxY = cy;
            }
          }
        }
        if (maxX <= minX || maxY <= minY) return;
        const artW = (maxX - minX + 1) / res;
        const artH = (maxY - minY + 1) / res;
        const curFullScale = this.baseTransform?.scale || this.model.scale.x || 1;
        const curBaseX = this.baseTransform?.x ?? this.model.x;
        const curBaseY = this.baseTransform?.y ?? this.model.y;
        const centerLocalX = (((minX + maxX) * 0.5) / res - curBaseX) / curFullScale;
        const centerLocalY = (((minY + maxY) * 0.5) / res - curBaseY) / curFullScale;
        const bottomLocalY = (maxY / res - curBaseY) / curFullScale;

        // Always record true opaque visual center for center-anchored tumbling/rolling.
        this.visualCenterLocal = {
          cx: centerLocalX,
          cy: centerLocalY,
          w: artW / curFullScale,
          h: artH / curFullScale,
        };

        const fitZoom = Math.min((cssW * this.fitWidthRatio) / artW, (cssH * this.fitHeightRatio) / artH);
        const curScale = curFullScale / (this.userZoom || 1);
        if ((fitZoom > 1.08 || fitZoom < 0.95) && fitZoom > 0.35 && fitZoom < 3.0 && curScale > 0) {
          this.artBoundsLocal = {
            w: artW / curScale,
            h: artH / curScale,
            centerX: centerLocalX,
            bottomY: bottomLocalY,
          };
          this.fitModelToCanvas();
        } else if (this.baseTransform) {
          this.baseTransform.cx = centerLocalX;
          this.baseTransform.cy = centerLocalY;
          this.baseTransform.vcx = curBaseX + curFullScale * centerLocalX;
          this.baseTransform.vcy = curBaseY + curFullScale * centerLocalY;
          this.baseTransform.artLeft = minX / res;
          this.baseTransform.artTop = minY / res;
          this.baseTransform.artW = artW;
          this.baseTransform.artH = artH;
          this.baseTransform.artBottom = maxY / res;
        }
      } catch (err) {
        this.bridge.log("warn", `refit failed: ${err}`);
      }
    }

    applyGaze(nx, ny) {
      if (!this.model) return;
      try {
        const fc = this.model.internalModel?.focusController;
        if (fc && typeof fc.focus === "function") {
          fc.focus(nx, ny, false);
        }
      } catch {}
    }

    probePixelAlphaAt(vx, vy) {
      if (!this.isReady) return { hit: false, alpha: 0 };
      const gl = this.app.renderer?.gl;
      if (!gl || typeof gl.readPixels !== "function") return { hit: false, alpha: 0 };
      const rect = this.canvas.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return { hit: false, alpha: 0 };
      const cx = Math.floor(((vx - rect.left) / rect.width) * this.canvas.width);
      const cy = Math.floor(((vy - rect.top) / rect.height) * this.canvas.height);
      if (cx < 0 || cy < 0 || cx >= this.canvas.width || cy >= this.canvas.height) {
        return { hit: false, alpha: 0 };
      }
      const py = this.canvas.height - 1 - cy;
      if (!this._hitPixel) {
        this._hitPixel = new Uint8Array(4);
      }
      try {
        gl.readPixels(cx, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this._hitPixel);
        const alpha = this._hitPixel[3] || 0;
        return { hit: alpha > ALPHA_VISIBLE, alpha };
      } catch {
        return { hit: false, alpha: 0 };
      }
    }

    probeAlphaAt(vx, vy) {
      if (!this.isReady) return false;
      const gl = this.app.renderer?.gl;
      if (!gl || typeof gl.readPixels !== "function") return false;
      const rect = this.canvas.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return false;
      const cx = ((vx - rect.left) / rect.width) * this.canvas.width;
      const cy = ((vy - rect.top) / rect.height) * this.canvas.height;
      if (cx < 0 || cy < 0 || cx >= this.canvas.width || cy >= this.canvas.height) {
        return false;
      }
      const py = this.canvas.height - 1 - cy;
      const x0 = Math.max(0, Math.min(this.canvas.width - 1, Math.floor(cx) - HIT_PROBE_RADIUS));
      const y0 = Math.max(0, Math.min(this.canvas.height - 1, Math.floor(py) - HIT_PROBE_RADIUS));
      const w = Math.min(HIT_PROBE_RADIUS * 2 + 1, this.canvas.width - x0);
      const h = Math.min(HIT_PROBE_RADIUS * 2 + 1, this.canvas.height - y0);
      if (!(w > 0 && h > 0)) return false;
      try {
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        for (let i = 3; i < px.length; i += 4) {
          if (px[i] > ALPHA_VISIBLE) return true;
        }
      } catch {}
      return false;
    }

    classifyTap(localX, localY) {
      if (!this.model) return "body";
      try {
        const internal = this.model.internalModel;
        const core = internal?.coreModel;
        const getOpacity = core?.getDrawableOpacity || core?.getDrawOpacity;
        const hits = (this.model.hitTest ? this.model.hitTest(localX, localY) : []).filter(
          (name) => {
            const idx = internal?.hitAreas?.[name]?.index;
            return !getOpacity || idx === undefined || getOpacity.call(core, idx) > 0;
          }
        );
        for (const name of hits) {
          if (/head/i.test(name)) return "head";
          if (/leg/i.test(name)) return "leg";
          if (/arm|hand/i.test(name)) return "arm";
          if (/body/i.test(name)) return "body";
        }
        const b = this.model.getBounds && this.model.getBounds();
        if (b && b.width > 0 && b.height > 0) {
          const nx = (localX - b.x) / b.width;
          const ny = (localY - b.y) / b.height;
          if (ny < SPATIAL_TAP.headMaxNy && nx >= 0.25 && nx <= 0.75) return "head";
          if (ny >= SPATIAL_TAP.legMinNy) return "leg";
          if (ny >= SPATIAL_TAP.armMinNy && (nx < 0.34 || nx > 0.66)) return "arm";
        }
      } catch {}
      return "body";
    }

    measureAlphaDiagnostics() {
      let alphaReadbackOk = false;
      let transparentRatio = -1;
      try {
        const gl = this.app?.renderer?.gl;
        if (gl && typeof gl.readPixels === "function") {
          const px = new Uint8Array(this.canvas.width * this.canvas.height * 4);
          gl.readPixels(0, 0, this.canvas.width, this.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
          let transparent = 0;
          for (let i = 3; i < px.length; i += 4) {
            if (px[i] <= ALPHA_VISIBLE) transparent++;
          }
          transparentRatio = +(
            transparent /
            (this.canvas.width * this.canvas.height)
          ).toFixed(3);
          alphaReadbackOk = true;
        }
      } catch (err) {
        this.bridge.log("warn", `readPixels failed: ${err}`);
      }
      return {
        alphaReadbackOk,
        transparentRatio,
        renderer: this.app?.renderer?.type ?? 0,
        webglVersion: this.app?.renderer?.gl?.getParameter?.(this.app.renderer.gl.VERSION) ?? null,
      };
    }
  }

  const TAU = Math.PI * 2;
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
  const easeOutBack = (t) => {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  };
  const normalizeAngleRad = (rad) => {
    let a = rad % TAU;
    if (a > Math.PI) a -= TAU;
    if (a < -Math.PI) a += TAU;
    return a;
  };

  /**
   * Schedules strictly silent (zero-bubble) playful roll / tumble and cute idle animations
   * while the pet is idle, visible, not dragging, and not in a menu or tap reaction.
   * Supports ~180ms smooth shortest-path recovery to neutral when interrupted.
   */
  class IdleCuteController {
    constructor(stage, director, opts = {}) {
      this.stage = stage;
      this.director = director;
      this.getState = opts.getState || (() => "idle");
      this.isVisible = opts.isVisible || (() => true);
      this.isDragging = opts.isDragging || (() => false);
      this.isMenuOpen = opts.isMenuOpen || (() => false);
      this.getSuppressUntil = opts.getSuppressUntil || (() => 0);
      this.minIntervalMs =
        typeof opts.minIntervalMs === "number" ? opts.minIntervalMs : 10000;
      this.maxIntervalMs =
        typeof opts.maxIntervalMs === "number" ? opts.maxIntervalMs : 18000;
      this.recoverMs = typeof opts.recoverMs === "number" ? opts.recoverMs : 180;
      this.now = opts.now || (() => performance.now());
      this.wallNow = opts.wallNow || (() => Date.now());
      this.rng = opts.rng || Math.random;
      this.setTimeoutFn = opts.setTimeoutFn || ((fn, ms) => setTimeout(fn, ms));
      this.clearTimeoutFn = opts.clearTimeoutFn || ((id) => clearTimeout(id));

      this.timer = 0;
      this.currentAct = null;
      this.recovery = null;
      this.nextCategory = "roll";
      this.rollIdx = 0;
      this.cuteIdx = 0;
      this.playCount = 0;
      this.lastTransform = { offsetX: 0, offsetY: 0, rotation: 0, scaleMult: 1 };
      this.lastParams = null;
    }

    canSchedule() {
      return Boolean(
        this.getState() === "idle" &&
          this.isVisible() &&
          this.stage?.isReady &&
          !this.isDragging() &&
          !this.isMenuOpen()
      );
    }

    canFireNow() {
      if (!this.canSchedule()) return false;
      if (this.director?.isPlayingInteraction?.()) return false;
      if (this.wallNow() < this.getSuppressUntil()) return false;
      return true;
    }

    isActive() {
      return Boolean(this.currentAct || this.recovery);
    }

    getStatus() {
      return {
        active: Boolean(this.currentAct),
        recovering: Boolean(this.recovery),
        act: this.currentAct?.name || "",
        count: this.playCount,
        rotationDeg: this.stage?.getCurrentRotationDeg?.() ?? 0,
      };
    }

    clearTimer() {
      if (this.timer) {
        this.clearTimeoutFn(this.timer);
        this.timer = 0;
      }
    }

    scheduleNext() {
      this.clearTimer();
      if (!this.canSchedule() || this.currentAct) return;
      const span = Math.max(0, this.maxIntervalMs - this.minIntervalMs);
      const delay = Math.round(this.minIntervalMs + this.rng() * span);
      this.timer = this.setTimeoutFn(() => {
        this.timer = 0;
        if (this.canFireNow() && !this.currentAct) {
          this.triggerNow("auto");
        } else {
          this.scheduleNext();
        }
      }, delay);
    }

    syncEligibility() {
      if (!this.canSchedule()) {
        this.clearTimer();
        if (this.currentAct || this.recovery) {
          this.interrupt(this.isVisible() ? this.recoverMs : 0);
        }
        return;
      }
      if (!this.currentAct && !this.timer) {
        this.scheduleNext();
      }
    }

    pickAct(mode = "auto") {
      let category = mode;
      if (category === "auto") {
        category = this.nextCategory;
        this.nextCategory = this.nextCategory === "roll" ? "cute" : "roll";
      } else {
        this.nextCategory = category === "roll" ? "cute" : "roll";
      }
      if (category === "roll") {
        const rolls = ["roll360", "rockRoll"];
        const name = rolls[this.rollIdx % rolls.length];
        this.rollIdx += 1;
        const dir = this.rng() < 0.5 ? 1 : -1;
        return {
          category: "roll",
          name,
          dir,
          durationMs: name === "roll360" ? 1650 : 1900,
        };
      }
      const cutes = ["headTiltWink", "happyBounce", "peekSway"];
      const name = cutes[this.cuteIdx % cutes.length];
      this.cuteIdx += 1;
      const dir = this.rng() < 0.5 ? 1 : -1;
      return {
        category: "cute",
        name,
        dir,
        durationMs: name === "happyBounce" ? 2350 : name === "headTiltWink" ? 2150 : 2050,
      };
    }

    triggerNow(mode = "auto") {
      if (!this.stage?.isReady || !this.isVisible() || this.isDragging() || this.isMenuOpen()) {
        return false;
      }
      if (mode === "auto" && this.getState() !== "idle") return false;
      this.clearTimer();
      this.recovery = null;
      const picked = this.pickAct(mode);
      const startAt = this.now();
      this.currentAct = { ...picked, startAt };
      this.playCount += 1;

      if (picked.category === "roll") {
        this.stage.tryTriggerCuteExpression?.();
      } else {
        this.stage.tryTriggerCuteExpression?.();
        const cuteGroups = this.director?.resolveCuteMotionGroups?.() || [];
        if (cuteGroups.length > 0 && typeof this.director?.startGroup === "function") {
          const g = cuteGroups[Math.floor(this.rng() * cuteGroups.length)];
          const idx =
            g.alternateIdle && g.count > 1
              ? 1 + Math.floor(this.rng() * (g.count - 1))
              : undefined;
          void this.director.startGroup([g.group], {
            index: idx,
            kind: "idle_cute",
            slot: picked.name,
          });
        }
      }
      return true;
    }

    applyNeutral() {
      this.lastTransform = { offsetX: 0, offsetY: 0, rotation: 0, scaleMult: 1 };
      this.lastParams = null;
      this.stage?.setStageOverlayTransform?.("idleCute", null);
      this.stage?.setCuteParamOverlay?.(null);
      this.stage?.resetExpression?.();
    }

    interrupt(durationMs = this.recoverMs) {
      this.clearTimer();
      const hadAct = Boolean(this.currentAct);
      this.currentAct = null;
      if (!hadAct && !this.recovery) return;
      if (!durationMs || durationMs <= 0 || !this.stage?.isReady) {
        this.recovery = null;
        this.applyNeutral();
        return;
      }
      this.recovery = {
        startAt: this.now(),
        durationMs,
        fromTransform: {
          offsetX: this.lastTransform.offsetX,
          offsetY: this.lastTransform.offsetY,
          rotation: normalizeAngleRad(this.lastTransform.rotation),
          scaleMult: this.lastTransform.scaleMult,
        },
        fromParams: this.lastParams ? { ...this.lastParams } : null,
      };
    }

    evaluateAct(act, p) {
      const dir = act.dir || 1;
      const isV3 = Boolean(this.stage?.hasV3Rig);
      let tr = { offsetX: 0, offsetY: 0, rotation: 0, scaleMult: 1 };
      let params = null;

      if (act.name === "roll360") {
        // Anticipation crouch -> smooth 360° hop-roll -> Q-bounce landing.
        const env = Math.sin(Math.PI * p);
        let rot = 0;
        let offsetY = 0;
        let offsetX = 0;
        let scaleMult = 1;
        if (p < 0.14) {
          const u = p / 0.14;
          scaleMult = 1 - 0.06 * Math.sin(Math.PI * u * 0.5);
          offsetY = 6 * easeOutCubic(u);
          rot = -dir * 0.14 * Math.sin(Math.PI * u * 0.5);
        } else if (p < 0.80) {
          const u = (p - 0.14) / 0.66;
          rot = dir * TAU * easeInOutCubic(u);
          const arc = Math.sin(Math.PI * u);
          offsetY = 6 * (1 - u) - 28 * arc;
          offsetX = dir * 24 * Math.sin(Math.PI * u * 2) * (1 - 0.25 * u);
          scaleMult = 1 - 0.14 * arc;
        } else {
          const u = (p - 0.80) / 0.20;
          rot = 0;
          const bounce = Math.sin(Math.PI * u) * (1 - u * 0.35);
          offsetY = -9 * bounce;
          scaleMult = 0.96 + 0.04 * easeOutBack(u);
        }
        tr = { offsetX, offsetY, rotation: rot, scaleMult };
        params = {
          cheek: env,
          eyeSmile: env * 0.95,
          eyeLSmile: env * 0.95,
          eyeRSmile: env * 0.95,
          eyeLOpen: Math.max(0.14, 1 - env * 0.86),
          eyeROpen: Math.max(0.14, 1 - env * 0.86),
          mouthOpenY: env * 0.44,
          mouthForm: env * 0.6,
          mouthEmote: env,
          earPoseL: env * 0.65,
          earPoseR: env * 0.65,
          earL: env * 0.6,
          earR: env * 0.6,
          tailSwing: Math.sin(p * TAU * 3) * env * 1.1,
          celebrate: env * 0.6,
        };
      } else if (act.name === "rockRoll") {
        // Playful side-to-side tumble wobble with happy hops.
        const env = Math.sin(Math.PI * p);
        const swing = Math.sin(p * TAU * 2.5);
        tr = {
          offsetX: dir * 20 * swing * env,
          offsetY: -16 * Math.abs(Math.sin(p * Math.PI * 3)) * env,
          rotation: dir * (28 * Math.PI / 180) * swing * env,
          scaleMult: 1 - 0.08 * env,
        };
        params = {
          angleZ: isV3 ? dir * 3.8 * swing * env : dir * 11 * swing * env,
          v3HeadTilt: isV3 ? -dir * 3.2 * swing * env : 0,
          cheek: env,
          eyeSmile: env * 0.9,
          eyeLSmile: env * 0.9,
          eyeRSmile: env * 0.9,
          eyeLOpen: 1 - env * 0.68,
          eyeROpen: 1 - env * 0.68,
          mouthOpenY: env * 0.28,
          mouthEmote: env,
          tailSwing: swing * env * 1.25,
          earPoseL: swing * env * 0.6,
          earPoseR: -swing * env * 0.6,
        };
      } else if (act.name === "headTiltWink") {
        const env = Math.sin(Math.PI * p);
        const wink = p > 0.24 && p < 0.72 ? Math.sin(Math.PI * ((p - 0.24) / 0.48)) : 0;
        tr = {
          offsetX: dir * 7 * env,
          offsetY: -5 * Math.sin(Math.PI * p * 2) * env,
          rotation: dir * 0.09 * env,
          scaleMult: 1,
        };
        params = {
          angleZ: isV3 ? dir * 4.5 * env : dir * 14 * env,
          v3HeadTilt: isV3 ? -dir * 4.2 * env : 0,
          bodyZ: isV3 ? dir * 1.8 * env : dir * 3.5 * env,
          cheek: env * 0.9,
          eyeLOpen: dir > 0 ? 1 - wink * 0.92 : 1 - env * 0.12,
          eyeROpen: dir < 0 ? 1 - wink * 0.92 : 1 - env * 0.12,
          eyeLSmile: dir > 0 ? wink : env * 0.4,
          eyeRSmile: dir < 0 ? wink : env * 0.4,
          mouthOpenY: env * 0.22,
          mouthEmote: env,
          earPoseL: env * 0.55,
          earPoseR: -env * 0.25,
          tailSwing: Math.sin(p * TAU * 2) * env * 0.9,
        };
      } else if (act.name === "happyBounce") {
        const env = Math.sin(Math.PI * p);
        const hop = Math.abs(Math.sin(p * Math.PI * 3));
        tr = {
          offsetX: Math.sin(p * TAU) * 8 * env,
          offsetY: -18 * hop * env,
          rotation: Math.sin(p * TAU * 2) * 0.07 * env,
          scaleMult: 1 - 0.03 * hop * env,
        };
        params = {
          jumpY: hop * env * 1.1,
          celebrate: env * 0.75,
          cheek: env,
          eyeSmile: env,
          eyeLSmile: env,
          eyeRSmile: env,
          eyeLOpen: 1 - env * 0.8,
          eyeROpen: 1 - env * 0.8,
          mouthOpenY: env * 0.42,
          mouthEmote: env,
          earPoseL: env * 0.7,
          earPoseR: env * 0.7,
          wingFlap: Math.sin(p * TAU * 3) * env * 0.8,
          starGlow: env,
          tailSwing: Math.sin(p * TAU * 3) * env * 1.15,
        };
      } else {
        // peekSway
        const env = Math.sin(Math.PI * p);
        const sway = Math.sin(p * TAU * 1.5);
        tr = {
          offsetX: dir * 12 * sway * env,
          offsetY: -6 * env,
          rotation: dir * 0.11 * sway * env,
          scaleMult: 1,
        };
        params = {
          angleZ: isV3 ? dir * 3.2 * sway * env : dir * 10 * sway * env,
          v3HeadTilt: isV3 ? -dir * 2.8 * sway * env : 0,
          eyeBallX: dir * 0.45 * sway * env,
          cheek: env * 0.8,
          eyeLOpen: 1 - env * 0.35,
          eyeROpen: 1 - env * 0.35,
          eyeSmile: env * 0.65,
          mouthEmote: env * 0.9,
          earL: sway * env * 0.55,
          earR: -sway * env * 0.55,
          tailSwing: sway * env * 1.0,
        };
      }
      return { tr, params };
    }

    tick() {
      const tNow = this.now();
      if (this.recovery) {
        const u = clamp01((tNow - this.recovery.startAt) / Math.max(1, this.recovery.durationMs));
        const k = 1 - easeOutCubic(u);
        const f = this.recovery.fromTransform;
        const tr = {
          offsetX: f.offsetX * k,
          offsetY: f.offsetY * k,
          rotation: f.rotation * k,
          scaleMult: 1 + (f.scaleMult - 1) * k,
        };
        let params = null;
        if (this.recovery.fromParams) {
          params = {};
          for (const [key, val] of Object.entries(this.recovery.fromParams)) {
            if (typeof val === "number") {
              params[key] = key === "eyeLOpen" || key === "eyeROpen" ? 1 + (val - 1) * k : val * k;
            }
          }
        }
        this.lastTransform = tr;
        this.lastParams = params;
        this.stage?.setStageOverlayTransform?.("idleCute", tr);
        this.stage?.setCuteParamOverlay?.(params);
        if (u >= 1) {
          this.recovery = null;
          this.applyNeutral();
          if (this.canSchedule()) this.scheduleNext();
        }
        return;
      }

      if (!this.currentAct) return;
      if (!this.isVisible() || this.isDragging() || this.isMenuOpen()) {
        this.interrupt(this.isVisible() ? this.recoverMs : 0);
        return;
      }

      const p = clamp01((tNow - this.currentAct.startAt) / Math.max(1, this.currentAct.durationMs));
      const { tr, params } = this.evaluateAct(this.currentAct, p);
      this.lastTransform = tr;
      this.lastParams = params;
      this.stage?.setStageOverlayTransform?.("idleCute", tr);
      this.stage?.setCuteParamOverlay?.(params);

      if (p >= 1) {
        this.currentAct = null;
        this.applyNeutral();
        if (this.canSchedule()) this.scheduleNext();
      }
    }
  }

  const WORK_FRAME_IDS = ["eat-1", "eat-2", "code-1", "code-2"];
  const WORK_CODE_PARTICLES = [
    { text: "<>", color: "rgba(56, 189, 248, 0.92)", xRatio: 0.24, baseYRatio: 0.44 },
    { text: "{}", color: "rgba(129, 140, 248, 0.90)", xRatio: 0.34, baseYRatio: 0.38 },
    { text: "⚡", color: "rgba(251, 191, 36, 0.92)", xRatio: 0.16, baseYRatio: 0.50 },
  ];

  /**
   * Drives the ds-h-v3 ("大肥鱼") exclusive `working` animation using a 4-frame
   * transparent hand-drawn sprite sheet (MIT-licensed `keleus/deepseek-pet` art,
   * drop-in replaceable via `./assets/dafeiyu-work/{eat-1,eat-2,code-1,code-2}.webp`):
   *   - Eating phase: lifts towering rice bowl (`eat-1`) & stuffs rice with stray
   *     rice grains at mouth corner (`eat-2`), with gentle steam wisps.
   *   - Coding phase: rapidly alternates 2-frame typing hands (`code-1` <-> `code-2`)
   *     behind the laptop desk with floating subtle code particles.
   * Smoothly cross-fades the standing Live2D canvas to 0 opacity while active so
   * there are never duplicate bodies or extra hands, and supports 1x1 alpha hit-testing.
   */
  class DafeiyuWorkingController {
    constructor(stage, workCanvasEl, opts = {}) {
      this.stage = stage;
      this.canvasEl = workCanvasEl || null;
      this.ctx =
        this.canvasEl && typeof this.canvasEl.getContext === "function"
          ? this.canvasEl.getContext("2d")
          : null;
      this.assetBaseUrl = opts.assetBaseUrl || "./assets/dafeiyu-work";
      this.getModelId = opts.getModelId || (() => "");
      this.getState = opts.getState || (() => "idle");
      this.isVisible = opts.isVisible || (() => true);
      this.isDragging = opts.isDragging || (() => false);
      this.isSuppressed = opts.isSuppressed || (() => false);
      this.now = opts.now || (() => performance.now());
      this.fadeInMs = typeof opts.fadeInMs === "number" ? opts.fadeInMs : 240;
      this.fadeOutMs = typeof opts.fadeOutMs === "number" ? opts.fadeOutMs : 220;
      this.cycleMs = typeof opts.cycleMs === "number" ? opts.cycleMs : 5400;

      this.mounted = false;
      this.active = false;
      this.blend = 0;
      this.phase = "";
      this.currentFrameId = "";
      this.startAt = 0;
      this.lastTickAt = 0;
      this.lastSpriteBounds = null;
      this.frames = {};
      this.framesLoaded = false;
    }

    preloadFrames() {
      if (this.framesLoaded) return;
      this.framesLoaded = true;
      if (typeof Image !== "function") return;
      for (const id of WORK_FRAME_IDS) {
        const img = new Image();
        img.decoding = "async";
        img.src = `${this.assetBaseUrl}/${id}.webp`;
        this.frames[id] = img;
      }
    }

    shouldBeActive() {
      return Boolean(
        this.getModelId() === "ds-h-v3" &&
          this.getState() === "working" &&
          this.isVisible() &&
          !this.isDragging() &&
          !this.isSuppressed() &&
          this.stage?.isReady
      );
    }

    isActive() {
      return Boolean(this.active || this.blend > 0.005);
    }

    getSpriteScreenBounds() {
      return this.lastSpriteBounds;
    }

    getStatus() {
      return {
        active: this.active,
        phase: this.active ? this.phase : "",
        frame: this.active ? this.currentFrameId : "",
        propsMounted: this.mounted,
        blend: +this.blend.toFixed(2),
      };
    }

    selectFrame(elapsed) {
      const cyclePos = Math.max(0, elapsed) % this.cycleMs;
      const eatEndMs = this.cycleMs * 0.48;
      if (cyclePos < eatEndMs) {
        this.phase = "eating";
        if (cyclePos < 680) return "eat-1";
        if (cyclePos < 1520) return "eat-2";
        if (cyclePos < 1960) return "eat-1";
        return "eat-2";
      }
      this.phase = "coding";
      const codeMs = cyclePos - eatEndMs;
      return Math.floor(codeMs / 155) % 2 === 0 ? "code-1" : "code-2";
    }

    setLive2dCanvasOpacity(opacityStr) {
      const c = this.stage?.canvas;
      if (c && c.style) {
        c.style.opacity = opacityStr;
      }
    }

    probePixelAlphaAt(vx, vy) {
      if (this.blend <= 0.25 || !this.canvasEl || !this.ctx) return null;
      if (typeof this.canvasEl.getBoundingClientRect !== "function") return null;
      const rect = this.canvasEl.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return null;
      const bw = Number(this.canvasEl.width) || 0;
      const bh = Number(this.canvasEl.height) || 0;
      if (!(bw > 0 && bh > 0)) return null;
      const px = Math.floor(((vx - rect.left) / rect.width) * bw);
      const py = Math.floor(((vy - rect.top) / rect.height) * bh);
      if (px < 0 || py < 0 || px >= bw || py >= bh) {
        return { hit: false, alpha: 0 };
      }
      try {
        const data = this.ctx.getImageData(px, py, 1, 1).data;
        const alpha = data ? Number(data[3]) || 0 : 0;
        return { hit: alpha > 16, alpha };
      } catch {
        return null;
      }
    }

    clearCanvas() {
      if (this.ctx && this.canvasEl) {
        try {
          this.ctx.setTransform?.(1, 0, 0, 1, 0, 0);
          this.ctx.clearRect(0, 0, this.canvasEl.width || 0, this.canvasEl.height || 0);
        } catch {}
      }
    }

    forceClear() {
      this.active = false;
      this.mounted = false;
      this.blend = 0;
      this.phase = "";
      this.currentFrameId = "";
      this.lastTickAt = 0;
      this.lastSpriteBounds = null;
      this.setLive2dCanvasOpacity("1");
      this.clearCanvas();
      if (this.canvasEl && this.canvasEl.style) {
        this.canvasEl.style.opacity = "0";
        this.canvasEl.style.display = "none";
      }
      this.stage?.setWorkingParamOverlay?.(null);
      this.stage?.setStageOverlayTransform?.("working", null);
    }

    renderFrame(elapsed) {
      const vp = this.stage?.getCssSize?.() || { width: 420, height: 580 };
      const cssW = Math.max(120, Math.round(vp.width));
      const cssH = Math.max(160, Math.round(vp.height));
      const drawSize = Math.round(Math.min(cssW * 0.88, cssH * 0.54));
      const left = Math.round((cssW - drawSize) * 0.5);
      const bottom = cssH - 10;
      const top = bottom - drawSize;
      this.lastSpriteBounds = { left, top, width: drawSize, height: drawSize, bottom };

      if (!this.canvasEl) return;
      if (this.canvasEl.style) {
        this.canvasEl.style.display = "block";
        this.canvasEl.style.opacity = this.blend.toFixed(3);
      }
      if (!this.ctx) return;

      const dpr = Math.max(1, Math.min(2, Number(window.devicePixelRatio) || 1));
      const targetW = Math.round(cssW * dpr);
      const targetH = Math.round(cssH * dpr);
      if (this.canvasEl.width !== targetW || this.canvasEl.height !== targetH) {
        this.canvasEl.width = targetW;
        this.canvasEl.height = targetH;
      }

      const ctx = this.ctx;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      const img = this.frames[this.currentFrameId];
      const isReady = Boolean(img && img.complete && img.naturalWidth > 0);
      const cx = left + drawSize * 0.5;
      const cy = bottom - drawSize * 0.04;

      if (isReady) {
        let sx = 1;
        let sy = 1;
        let rot = 0;
        let dy = 0;
        if (this.phase === "eating") {
          const bounce = Math.sin(elapsed * 0.011);
          sx = 1 + 0.014 * bounce;
          sy = 1 - 0.014 * bounce;
          rot = 0.019 * Math.sin(elapsed * 0.0055);
          dy = -1.6 * Math.abs(Math.sin(elapsed * 0.008));
        } else {
          const tap = Math.abs(Math.sin(elapsed * 0.022));
          dy = -1.5 * tap;
          sx = 1 + 0.006 * tap;
          sy = 1 - 0.006 * tap;
        }
        ctx.save();
        ctx.translate(cx, cy + dy);
        ctx.rotate(rot);
        ctx.scale(sx, sy);
        ctx.drawImage(img, -drawSize * 0.5, -drawSize * 0.96, drawSize, drawSize);
        ctx.restore();
      }

      if (this.phase === "eating") {
        ctx.save();
        ctx.lineCap = "round";
        for (let i = 0; i < 3; i++) {
          const p = (elapsed / 1200 + i * 0.33) % 1;
          const alpha = Math.sin(p * Math.PI) * 0.42;
          const x = left + drawSize * (0.28 + i * 0.07) + Math.sin(p * TAU + i) * 3.5;
          const y = top + drawSize * 0.28 - p * 22;
          ctx.strokeStyle = `rgba(186, 230, 253, ${alpha.toFixed(2)})`;
          ctx.lineWidth = 2.0;
          ctx.beginPath();
          ctx.moveTo(x, y + 9);
          ctx.quadraticCurveTo(x - 3.5, y + 4.5, x, y);
          ctx.stroke();
        }
        ctx.restore();
      } else {
        ctx.save();
        ctx.font = `700 ${Math.max(10, Math.round(drawSize * 0.048))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (let i = 0; i < WORK_CODE_PARTICLES.length; i++) {
          const pt = WORK_CODE_PARTICLES[i];
          const p = (elapsed / 980 + i * 0.34) % 1;
          const alpha = Math.sin(p * Math.PI) * 0.72;
          const x = left + drawSize * pt.xRatio + Math.sin(p * TAU + i) * 4;
          const y = top + drawSize * pt.baseYRatio - p * 26;
          ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
          ctx.fillStyle = pt.color;
          ctx.fillText(pt.text, x, y);
        }
        ctx.restore();
      }
    }

    tick() {
      const tNow = this.now();
      const dt = this.lastTickAt > 0 ? Math.min(80, Math.max(0, tNow - this.lastTickAt)) : 16;
      this.lastTickAt = tNow;

      const wantActive = this.shouldBeActive();
      if (this.getModelId() !== "ds-h-v3" || !this.isVisible() || this.isSuppressed()) {
        if (this.mounted || this.blend > 0 || this.active) {
          this.forceClear();
        }
        return;
      }

      if (wantActive) {
        if (!this.active) {
          this.active = true;
          this.mounted = true;
          this.startAt = tNow;
          this.preloadFrames();
        }
        this.blend = Math.min(1, this.blend + dt / Math.max(1, this.fadeInMs));
      } else {
        this.active = false;
        if (this.blend > 0) {
          this.blend = Math.max(0, this.blend - dt / Math.max(1, this.fadeOutMs));
        }
        if (this.blend <= 0.005) {
          this.forceClear();
          return;
        }
      }

      const elapsed = Math.max(0, tNow - this.startAt);
      this.currentFrameId = this.selectFrame(elapsed);
      this.setLive2dCanvasOpacity((1 - this.blend).toFixed(3));
      this.stage?.setWorkingParamOverlay?.(null);
      this.stage?.setStageOverlayTransform?.("working", null);
      this.renderFrame(elapsed);
    }
  }

  ns.WebGLRecoveryGuard = WebGLRecoveryGuard;
  ns.MotionDirector = MotionDirector;
  ns.Live2DStage = Live2DStage;
  ns.IdleCuteController = IdleCuteController;
  ns.DafeiyuWorkingController = DafeiyuWorkingController;
})();

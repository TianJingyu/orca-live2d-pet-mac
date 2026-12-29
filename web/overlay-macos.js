(() => {
  const { PersonaCatalog, WebGLRecoveryGuard, MotionDirector, Live2DStage } = window.Live2DPet;

  const STATE_MOTION_MAP = {
    idle: ["Idle"],
    thinking: ["Thinking", "Idle"],
    waiting: ["Waiting", "Idle"],
    done: ["Done", "Idle"],
    error: ["Failed", "Idle"],
  };

  const TAP_MOTION_MAP = {
    head: ["TapHead", "TapBody"],
    arm: ["TapArm", "TapBody"],
    leg: ["TapLeg", "TapBody"],
    body: ["TapJump", "TapBody"],
  };

  const HIT_PROBE_MIN_INTERVAL_MS = 32;

  function postToSwift(payload) {
    try {
      const handler = window.webkit?.messageHandlers?.orcaPet;
      if (handler && typeof handler.postMessage === "function") {
        handler.postMessage(payload);
      }
    } catch {
      // Ignore bridge teardown errors.
    }
  }

  class MacosOverlayPetApp {
    constructor() {
      this.canvas = document.getElementById("stage");
      this.bubbleEl = document.getElementById("bubble");
      this.zoomTipEl = document.getElementById("zoom-tip");
      this.fallbackCardEl = document.getElementById("fallback-card");
      this.fbTitleEl = this.fallbackCardEl.querySelector(".fb-title");
      this.fbHintEl = this.fallbackCardEl.querySelector(".fb-hint");
      this.fbDetailEl = this.fallbackCardEl.querySelector(".fb-detail");

      this.webglErrorCount = 0;
      const origConsoleError = console.error.bind(console);
      console.error = (...args) => {
        const msg = args.map((a) => String(a)).join(" ");
        if (/webgl|gl_|invalid_operation|bindtexture|shader/i.test(msg)) {
          this.webglErrorCount += 1;
          postToSwift({ type: "log", level: "error", message: msg });
        }
        origConsoleError(...args);
      };

      this.bridge = {
        log: (level, message) => {
          const text = String(message);
          if (level === "error" && /webgl/i.test(text)) {
            this.webglErrorCount += 1;
          }
          postToSwift({ type: "log", level, message: text });
        },
      };

      this.personas = new PersonaCatalog("healing");
      this.stage = new Live2DStage(this.canvas, this.bridge);
      this.director = new MotionDirector(this.bridge, {
        isActive: () => this.isActive,
        getCurrentState: () => this.effectiveState(),
        onLyricCue: (text) => {
          if (!this.isBotFollowMode()) this.showBubble(text, 0, { isLyric: true });
        },
        onClearLyricBubble: () => {
          if (this.bubbleLyric) this.hideBubble();
        },
        onMotionFinished: (req) => this.handleMotionFinished(req),
      });

      this.webglGuard = new WebGLRecoveryGuard(this.canvas, this.bridge, (reason) => {
        this.webglErrorCount += 1;
        this.showFallback("WebGL 渲染上下文丢失", "显卡驱动重置后未能恢复渲染", reason);
      });

      this.isActive = true;
      this.lastHit = null;
      this.pendingProbe = null;
      this.lastProbeAt = 0;
      this.bubbleTimer = 0;
      this.bubbleLyric = false;
      this.zoomTipTimer = 0;
      this.stageTimers = [];
      this.currentStageIdx = 0;
      this.thinkingSingTimer = 0;
      this.thinkingSingActive = false;
      this.thinkingSingPending = false;
      this.suppressFocusUntil = 0;

      this.gazeX = 0;
      this.gazeY = 0;
      this.hasGaze = false;

      this.currentModelUrl = "";
      this.currentModelId = "ds-h-v3";
      this.modelLoadSeq = 0;
      this.modelReloadBusy = false;
      this.pendingModel = null;
      this.modelLoaded = false;

      this.realState = "idle";
      this.demoState = null;
      this.lastAppliedState = null;
      this.targetMode = "workspace";
      this.pinnedBotName = "";
      this.activeBotMsg = null;
      this.lastDisplayedBotMsgId = "";
      this.bubbleInteractive = false;
      this.bubbleKind = "";

      this.settings = {
        persona: "healing",
        maxFps: 30,
        enableSing: true,
        singDelaySec: 15,
      };
      this.currentZoomPct = 100;
    }

    effectiveState() {
      if (this.demoState === "working") return "thinking";
      return this.demoState || this.realState || "idle";
    }

    isBotFollowMode() {
      return this.targetMode === "bot" && !this.demoState;
    }

    hideBubble() {
      if (this.bubbleTimer) {
        clearTimeout(this.bubbleTimer);
        this.bubbleTimer = 0;
      }
      this.bubbleLyric = false;
      this.bubbleInteractive = false;
      this.activeBotMsg = null;
      this.bubbleKind = "";
      this.bubbleEl.classList.remove("visible", "lyric", "bot-reply", "bot-confirm", "bot-status", "interactive");
    }

    showBotStatusPill(state) {
      if (this.activeBotMsg?.kind === "confirm" || this.activeBotMsg?.kind === "reply") {
        return;
      }
      const botLabel = this.pinnedBotName ? this.pinnedBotName : "Bot";
      const text =
        state === "thinking"
          ? `${botLabel} · 思考中…`
          : state === "error"
            ? `${botLabel} · 执行异常`
            : "";
      if (!text) {
        if (this.bubbleKind === "status") this.hideBubble();
        return;
      }
      this.bubbleLyric = false;
      this.bubbleInteractive = false;
      this.activeBotMsg = null;
      this.bubbleKind = "status";
      this.bubbleEl.textContent = text;
      this.bubbleEl.classList.remove("lyric", "bot-reply", "bot-confirm", "interactive");
      this.bubbleEl.classList.add("visible", "bot-status");
      if (this.bubbleTimer) {
        clearTimeout(this.bubbleTimer);
        this.bubbleTimer = 0;
      }
    }

    showBubble(text, durationMs = 3200, { isLyric = false } = {}) {
      if (!text) return;
      if (this.isBotFollowMode()) return;
      if (this.activeBotMsg?.kind === "confirm" && !isLyric) {
        return;
      }
      this.bubbleLyric = Boolean(isLyric);
      this.bubbleInteractive = false;
      this.activeBotMsg = null;
      this.bubbleKind = isLyric ? "lyric" : "chatter";
      this.bubbleEl.textContent = text;
      this.bubbleEl.classList.remove("bot-reply", "bot-confirm", "bot-status", "interactive");
      this.bubbleEl.classList.toggle("lyric", this.bubbleLyric);
      this.bubbleEl.classList.add("visible");
      if (this.bubbleTimer) {
        clearTimeout(this.bubbleTimer);
        this.bubbleTimer = 0;
      }
      if (durationMs > 0) {
        this.bubbleTimer = setTimeout(() => {
          this.bubbleTimer = 0;
          this.bubbleLyric = false;
          this.bubbleKind = "";
          this.bubbleEl.classList.remove("visible", "lyric");
        }, durationMs);
      }
    }

    showConversationBubble(msg, durationMs = 12000) {
      if (!msg || !msg.text) return;
      this.bubbleLyric = false;
      this.activeBotMsg = msg;
      this.bubbleInteractive = true;
      this.bubbleKind = msg.kind === "confirm" ? "confirm" : "reply";
      this.bubbleEl.textContent = "";

      const header = document.createElement("div");
      header.className = "b-header";
      if (msg.kind === "confirm") {
        const dot = document.createElement("span");
        dot.className = "b-dot";
        header.appendChild(dot);
        const title = document.createElement("span");
        title.textContent = `需要确认 · ${msg.botName || "Bot"}`;
        header.appendChild(title);
      } else {
        const title = document.createElement("span");
        title.textContent = `💬 ${msg.botName || "Bot"} 回复`;
        header.appendChild(title);
      }
      this.bubbleEl.appendChild(header);

      const body = document.createElement("div");
      body.className = "b-body";
      body.textContent = msg.text;
      this.bubbleEl.appendChild(body);

      if (msg.kind === "confirm") {
        const cta = document.createElement("div");
        cta.className = "b-cta";
        cta.textContent = "点击前往 Orca 确认 →";
        this.bubbleEl.appendChild(cta);
      }

      this.bubbleEl.classList.remove("lyric", "bot-reply", "bot-confirm", "bot-status");
      this.bubbleEl.classList.add(
        "visible",
        "interactive",
        msg.kind === "confirm" ? "bot-confirm" : "bot-reply"
      );

      if (this.bubbleTimer) {
        clearTimeout(this.bubbleTimer);
        this.bubbleTimer = 0;
      }
      const ttl = msg.kind === "confirm" ? 0 : durationMs;
      if (ttl > 0) {
        this.bubbleTimer = setTimeout(() => {
          this.bubbleTimer = 0;
          this.bubbleInteractive = false;
          this.activeBotMsg = null;
          this.bubbleKind = "";
          this.bubbleEl.classList.remove("visible", "bot-reply", "bot-confirm", "interactive");
        }, ttl);
      }
    }

    showZoomToast(pct) {
      this.zoomTipEl.textContent = `${pct}%`;
      this.zoomTipEl.classList.add("visible");
      if (this.zoomTipTimer) clearTimeout(this.zoomTipTimer);
      this.zoomTipTimer = setTimeout(() => {
        this.zoomTipTimer = 0;
        this.zoomTipEl.classList.remove("visible");
      }, 750);
    }

    showFallback(title, hint, detail = "") {
      this.fbTitleEl.textContent = title;
      this.fbHintEl.textContent = hint;
      this.fbDetailEl.textContent = detail;
      this.canvas.style.display = "none";
      this.fallbackCardEl.classList.add("visible");
    }

    hideFallback() {
      this.fallbackCardEl.classList.remove("visible");
      this.canvas.style.display = "block";
    }

    isFallbackVisible() {
      return this.fallbackCardEl.classList.contains("visible");
    }

    pointInRect(el, vx, vy) {
      const rect = el.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        vx >= rect.left &&
        vx <= rect.right &&
        vy >= rect.top &&
        vy <= rect.bottom
      );
    }

    clearThinkingTimers() {
      if (this.thinkingSingTimer) {
        clearTimeout(this.thinkingSingTimer);
        this.thinkingSingTimer = 0;
      }
      for (const t of this.stageTimers) clearTimeout(t);
      this.stageTimers = [];
      this.currentStageIdx = 0;
      this.thinkingSingActive = false;
      this.thinkingSingPending = false;
    }

    showResidentStateLine(state, stageIdx = 0) {
      if (this.isBotFollowMode()) {
        if (state === "thinking" || state === "error") {
          this.showBotStatusPill(state);
        } else if (this.bubbleKind === "status") {
          this.hideBubble();
        }
        return;
      }
      const pool = this.personas.getStatePool(state, stageIdx);
      if (pool) {
        this.showBubble(this.personas.pickLine(pool), 0);
      }
    }

    scheduleSingIfEnabled({ forceImmediate = false } = {}) {
      if (this.thinkingSingTimer) {
        clearTimeout(this.thinkingSingTimer);
        this.thinkingSingTimer = 0;
      }
      if (this.isBotFollowMode() && !forceImmediate) {
        return;
      }
      const eff = this.effectiveState();
      if (
        eff !== "thinking" ||
        (!forceImmediate && !this.settings.enableSing) ||
        !this.director.hasMotionGroup(["Working"])
      ) {
        return;
      }
      const delayMs = forceImmediate
        ? 0
        : Math.max(0, (Number(this.settings.singDelaySec) || 0) * 1000);
      const triggerSing = () => {
        this.thinkingSingTimer = 0;
        if (this.effectiveState() !== "thinking" || !this.stage.isReady) {
          return;
        }
        if (!forceImmediate && !this.settings.enableSing) return;
        if (this.director.isPlayingInteraction()) {
          this.thinkingSingPending = true;
          return;
        }
        this.thinkingSingActive = true;
        void this.director.startGroup(["Working", "Thinking"], {
          kind: "state",
          slot: "thinking",
        });
      };
      if (delayMs === 0) triggerSing();
      else this.thinkingSingTimer = setTimeout(triggerSing, delayMs);
    }

    enterStateBehavior(state, { forceWorking = false } = {}) {
      this.clearThinkingTimers();
      this.director.clearScript();

      if (this.isBotFollowMode()) {
        if (this.bubbleKind === "chatter" || this.bubbleKind === "lyric") {
          this.hideBubble();
        }
        if (state === "thinking" || state === "error") {
          this.showBotStatusPill(state);
        } else if (this.bubbleKind === "status") {
          this.hideBubble();
        }
        void this.director.startGroup(STATE_MOTION_MAP[state] || ["Idle"], {
          kind: "state",
          slot: state,
        });
        return;
      }

      if (state === "thinking") {
        this.showResidentStateLine("thinking", 0);
        if (
          (forceWorking ||
            (this.settings.enableSing && Number(this.settings.singDelaySec) === 0)) &&
          this.director.hasMotionGroup(["Working"])
        ) {
          this.scheduleSingIfEnabled({ forceImmediate: forceWorking });
          return;
        }
        void this.director.startGroup(["Thinking", "Idle"], {
          kind: "state",
          slot: "thinking",
        });
        this.stageTimers.push(
          setTimeout(() => {
            if (this.effectiveState() !== "thinking" || this.thinkingSingActive) return;
            this.currentStageIdx = 1;
            this.showResidentStateLine("thinking", 1);
          }, 28000),
          setTimeout(() => {
            if (this.effectiveState() !== "thinking" || this.thinkingSingActive) return;
            this.currentStageIdx = 2;
            this.showResidentStateLine("thinking", 2);
          }, 55000)
        );
        this.scheduleSingIfEnabled();
        return;
      }

      if (state === "waiting") {
        this.showResidentStateLine("waiting", 0);
        this.stageTimers.push(
          setTimeout(() => {
            if (this.effectiveState() !== "waiting") return;
            this.currentStageIdx = 1;
            this.showResidentStateLine("waiting", 1);
          }, 30000),
          setTimeout(() => {
            if (this.effectiveState() !== "waiting") return;
            this.currentStageIdx = 2;
            this.showResidentStateLine("waiting", 2);
          }, 90000)
        );
        void this.director.startGroup(STATE_MOTION_MAP.waiting, {
          kind: "state",
          slot: "waiting",
        });
        return;
      }

      const pool = this.personas.getStatePool(state, 0);
      if (pool) {
        this.showBubble(this.personas.pickLine(pool), 3200);
      }
      void this.director.startGroup(STATE_MOTION_MAP[state] || ["Idle"], {
        kind: "state",
        slot: state,
      });
    }

    handleMotionFinished(req) {
      const eff = this.effectiveState();
      if (this.thinkingSingPending && eff === "thinking") {
        this.thinkingSingPending = false;
        this.thinkingSingActive = true;
        void this.director.startGroup(["Working", "Thinking"], {
          kind: "state",
          slot: "thinking",
        });
        return;
      }
      const sm = this.director.scriptedMotion;
      if (sm && (req.kind === "interaction" || sm.script?.loop)) {
        if (
          req.kind === "interaction" &&
          !sm.script?.lyrics &&
          (eff === "thinking" || eff === "waiting")
        ) {
          this.showResidentStateLine(eff, this.currentStageIdx);
        }
        void this.director.startGroup([sm.group], {
          index: sm.index,
          kind: "state",
          slot: eff,
          resume: true,
        });
        return;
      }
      if (req.kind === "interaction") {
        if (eff === "thinking" || eff === "waiting") {
          this.showResidentStateLine(eff, this.currentStageIdx);
        }
        if (eff !== "idle") {
          void this.director.startGroup(STATE_MOTION_MAP[eff] || ["Idle"], {
            kind: "state",
            slot: eff,
          });
        }
      }
    }

    async switchModel(modelUrl, modelId) {
      if (!modelUrl) {
        this.modelLoaded = false;
        this.currentModelId = modelId || this.currentModelId;
        this.showFallback(
          "模型尚未缓存",
          "请回到 Orca 右侧栏选中该模型完成下载校验，或右键切换已缓存模型。",
          modelId || ""
        );
        postToSwift({
          type: "modelLoaded",
          ok: false,
          modelId: this.currentModelId,
          webglErrorCount: this.webglErrorCount,
          error: "Model URL missing",
        });
        return;
      }
      if (modelUrl === this.currentModelUrl && this.stage.isReady) {
        this.hideFallback();
        return;
      }
      if (this.modelReloadBusy) {
        this.pendingModel = { modelUrl, modelId };
        return;
      }

      const mySeq = ++this.modelLoadSeq;
      this.modelReloadBusy = true;
      try {
        await this.stage.loadModel(modelUrl, this.director);
        if (mySeq !== this.modelLoadSeq) return;
        this.currentModelUrl = modelUrl;
        this.currentModelId = modelId || this.currentModelId;
        this.modelLoaded = true;
        this.hideFallback();
        this.stage.syncTickers(this.isActive, this.settings.maxFps);
        this.stage.resizeToViewport();

        const gl = this.stage.app?.renderer?.gl;
        if (gl && typeof gl.getError === "function") {
          const errCode = gl.getError();
          if (errCode !== 0 && errCode !== gl.NO_ERROR) {
            this.webglErrorCount += 1;
            postToSwift({
              type: "log",
              level: "error",
              message: `WebGL gl.getError()=${errCode} after loading ${this.currentModelId}`,
            });
          }
        }

        const eff = this.effectiveState();
        this.lastAppliedState = eff;
        if (this.demoState === "working") {
          this.enterStateBehavior("thinking", { forceWorking: true });
        } else if (eff === "idle") {
          if (!this.isBotFollowMode()) {
            this.showBubble("桌宠上线啦~ 右键可切换模式与模型", 3000);
          }
        } else {
          this.enterStateBehavior(eff);
        }
        postToSwift({
          type: "modelLoaded",
          ok: true,
          modelId: this.currentModelId,
          webglErrorCount: this.webglErrorCount,
          error: "",
        });
      } catch (err) {
        if (mySeq !== this.modelLoadSeq) return;
        const msg = String(err?.message || err);
        this.modelLoaded = false;
        this.bridge.log("warn", `overlay model load failed (${modelUrl}): ${msg}`);
        this.showFallback(
          "Live2D 模型加载失败",
          "请检查本地缓存是否完整，或右键切换其他模型。",
          msg
        );
        postToSwift({
          type: "modelLoaded",
          ok: false,
          modelId: modelId || this.currentModelId,
          webglErrorCount: this.webglErrorCount,
          error: msg,
        });
      } finally {
        this.modelReloadBusy = false;
        if (this.pendingModel) {
          const next = this.pendingModel;
          this.pendingModel = null;
          if (next.modelUrl !== this.currentModelUrl) {
            void this.switchModel(next.modelUrl, next.modelId);
          }
        }
      }
    }

    applyState(payload) {
      if (!payload || typeof payload !== "object") return;

      const prevTargetMode = this.targetMode;
      const prevBotName = this.pinnedBotName;
      if (typeof payload.targetMode === "string" && payload.targetMode) {
        this.targetMode = payload.targetMode;
      }
      if (typeof payload.pinnedBotName === "string") {
        this.pinnedBotName = payload.pinnedBotName;
      }
      const switchedTarget =
        this.targetMode !== prevTargetMode || this.pinnedBotName !== prevBotName;
      if (switchedTarget && this.targetMode === "bot") {
        this.clearThinkingTimers();
        this.director.clearScript();
        if (this.pinnedBotName !== prevBotName) {
          this.lastDisplayedBotMsgId = "";
        }
        if (
          this.bubbleKind === "chatter" ||
          this.bubbleKind === "lyric" ||
          this.bubbleKind === "status" ||
          this.pinnedBotName !== prevBotName
        ) {
          this.hideBubble();
        }
      }

      const prevFps = this.settings.maxFps;
      const prevEnableSing = this.settings.enableSing;
      const prevSingDelay = this.settings.singDelaySec;
      let personaChanged = false;

      if (payload.settings && typeof payload.settings === "object") {
        const s = payload.settings;
        if (typeof s.persona === "string" && this.personas.has(s.persona)) {
          personaChanged = this.personas.setPersona(s.persona);
          this.settings.persona = s.persona;
        }
        if (s.maxFps === 60 || s.maxFps === 30) this.settings.maxFps = s.maxFps;
        if (typeof s.enableSing === "boolean") this.settings.enableSing = s.enableSing;
        if (typeof s.singDelaySec === "number" && Number.isFinite(s.singDelaySec)) {
          this.settings.singDelaySec = Math.max(0, Math.min(180, Math.round(s.singDelaySec)));
        }
      }

      if (this.settings.maxFps !== prevFps) {
        this.stage.syncTickers(this.isActive, this.settings.maxFps);
      }

      if (typeof payload.state === "string" && payload.state) {
        this.realState = payload.state;
      }

      if (typeof payload.modelUrl === "string") {
        const nextUrl = payload.modelUrl.trim();
        const nextId = (payload.modelId || this.currentModelId).trim();
        if (nextUrl !== this.currentModelUrl || (!nextUrl && !this.isFallbackVisible())) {
          void this.switchModel(nextUrl, nextId);
        }
      }

      if (this.stage.isReady) {
        const eff = this.effectiveState();
        if (!this.demoState && (eff !== this.lastAppliedState || (switchedTarget && this.isBotFollowMode()))) {
          this.lastAppliedState = eff;
          this.enterStateBehavior(eff);
        } else if (
          !this.isBotFollowMode() &&
          personaChanged &&
          (eff === "thinking" || eff === "waiting") &&
          !this.thinkingSingActive &&
          !this.director.hasActiveLyrics()
        ) {
          this.showResidentStateLine(eff, this.currentStageIdx);
        } else if (
          !this.isBotFollowMode() &&
          eff === "thinking" &&
          !this.demoState &&
          (this.settings.enableSing !== prevEnableSing ||
            this.settings.singDelaySec !== prevSingDelay)
        ) {
          if (!this.settings.enableSing && this.thinkingSingActive) {
            this.thinkingSingActive = false;
            this.director.clearScript();
            this.showResidentStateLine("thinking", this.currentStageIdx);
            void this.director.startGroup(["Thinking", "Idle"], {
              kind: "state",
              slot: "thinking",
            });
          } else if (this.settings.enableSing && !this.thinkingSingActive) {
            this.scheduleSingIfEnabled();
          }
        }
      }

      // Apply real Bot reply/confirm bubble LAST so state transitions can never overwrite it.
      const incomingBotMsg = payload.botMessage && typeof payload.botMessage === "object"
        ? payload.botMessage
        : null;
      if (!this.demoState && incomingBotMsg && incomingBotMsg.id !== this.lastDisplayedBotMsgId) {
        this.lastDisplayedBotMsgId = incomingBotMsg.id;
        this.showConversationBubble(
          incomingBotMsg,
          incomingBotMsg.kind === "confirm" ? 0 : 12000
        );
      } else if (!this.demoState && !incomingBotMsg && this.activeBotMsg?.kind === "confirm") {
        this.lastDisplayedBotMsgId = "";
        this.hideBubble();
        if (this.isBotFollowMode() && (this.effectiveState() === "thinking" || this.effectiveState() === "error")) {
          this.showBotStatusPill(this.effectiveState());
        }
      }
    }

    evaluateHitAtNormalized(lx, ly) {
      const vx = lx * window.innerWidth;
      const vy = ly * window.innerHeight;
      if (
        this.bubbleInteractive &&
        this.bubbleEl.classList.contains("visible") &&
        this.pointInRect(this.bubbleEl, vx, vy)
      ) {
        return { hit: true, alpha: 255 };
      }
      if (this.isFallbackVisible()) {
        const hit = this.pointInRect(this.fallbackCardEl, vx, vy);
        return { hit, alpha: hit ? 255 : 0 };
      }
      if (!this.stage.isReady) {
        return { hit: false, alpha: 0 };
      }
      return this.stage.probePixelAlphaAt(vx, vy);
    }

    bindWindowHooks() {
      window.__onOrcaState = (data) => this.applyState(data);
      window.__setPetActive = (active) => {
        this.isActive = Boolean(active);
        if (!this.isActive) {
          this.director.pauseScript();
          this.pendingProbe = null;
        }
        this.stage.syncTickers(this.isActive, this.settings.maxFps);
      };
      window.__macPointerTick = (gx, gy, lx, ly, inside) => {
        const sym = this.stage.computeSymmetricGaze(gx, gy, lx, ly);
        this.gazeX = sym.x;
        this.gazeY = sym.y;
        this.hasGaze = true;
        if (
          this.isActive &&
          this.stage.isReady &&
          !this.director.focusSuppressed &&
          Date.now() >= this.suppressFocusUntil
        ) {
          this.stage.applyGaze(this.gazeX, this.gazeY);
        }
        if (inside) {
          this.pendingProbe = { lx, ly };
          const now = performance.now();
          if (now - this.lastProbeAt >= HIT_PROBE_MIN_INTERVAL_MS) {
            this.lastProbeAt = now;
            const res = this.evaluateHitAtNormalized(lx, ly);
            if (res.hit !== this.lastHit) {
              this.lastHit = res.hit;
              postToSwift({ type: "hit", hit: res.hit, alpha: res.alpha });
            }
            this.pendingProbe = null;
          }
        } else {
          this.pendingProbe = null;
        }
      };
      window.__onCursorLeave = () => {
        this.pendingProbe = null;
        if (this.lastHit !== false) {
          this.lastHit = false;
          postToSwift({ type: "hit", hit: false, alpha: 0 });
        }
      };
      window.__onZoomChanged = (_zoom, pct) => {
        if (typeof pct === "number" && Number.isFinite(pct)) {
          this.currentZoomPct = Math.round(pct);
          this.showZoomToast(this.currentZoomPct);
        }
        this.stage.resizeToViewport();
      };
      window.__syncZoomPct = (pct) => {
        if (typeof pct === "number" && Number.isFinite(pct)) {
          this.currentZoomPct = Math.round(pct);
        }
      };
      window.__macTapAt = (x, y) => {
        if (
          this.bubbleInteractive &&
          this.bubbleEl.classList.contains("visible") &&
          this.pointInRect(this.bubbleEl, x, y)
        ) {
          const msg = this.activeBotMsg;
          postToSwift({
            type: "openTarget",
            workspaceId: msg?.workspaceId || "",
            sessionId: msg?.sessionId || "",
            botName: msg?.botName || "",
          });
          if (msg?.kind === "reply") {
            this.hideBubble();
          }
          return;
        }
        if (!this.stage.isReady) return;
        const rect = this.canvas.getBoundingClientRect();
        const part = this.stage.classifyTap(x - rect.left, y - rect.top);
        if (!this.isBotFollowMode()) {
          const pool = this.personas.getTapPool(part);
          this.showBubble(this.personas.pickLine(pool), 2800);
        }
        this.suppressFocusUntil = Date.now() + 1800;
        void this.director.startGroup(TAP_MOTION_MAP[part] || ["TapBody"], {
          kind: "interaction",
          slot: part,
        });
      };
      window.__macTriggerDemo = (state, text, botName) => {
        if (!state || state === "clear") {
          this.demoState = null;
          if (this.activeBotMsg?.kind === "confirm" || this.activeBotMsg?.kind === "reply") {
            this.hideBubble();
          }
          this.lastDisplayedBotMsgId = "";
          const next = this.realState || "idle";
          this.lastAppliedState = next;
          if (this.stage.isReady) this.enterStateBehavior(next);
          return;
        }
        if (state === "confirm") {
          this.demoState = "waiting";
          this.lastAppliedState = "waiting";
          if (this.stage.isReady) {
            this.clearThinkingTimers();
            this.director.clearScript();
            void this.director.startGroup(STATE_MOTION_MAP.waiting, {
              kind: "state",
              slot: "waiting",
            });
          }
          this.showConversationBubble(
            {
              id: `demo-confirm-${Date.now()}`,
              kind: "confirm",
              botName: botName || "小助手",
              text:
                text ||
                "v0.3.0 检查全部通过，请确认是否继续发布？点击气泡前往 Orca 拍板 →",
              requiresAttention: true,
              workspaceId: "",
              sessionId: "",
            },
            0
          );
          return;
        }
        if (state === "reply") {
          this.demoState = "done";
          this.lastAppliedState = "done";
          if (this.stage.isReady) {
            this.clearThinkingTimers();
            this.director.clearScript();
            void this.director.startGroup(STATE_MOTION_MAP.done, {
              kind: "state",
              slot: "done",
            });
          }
          this.showConversationBubble(
            {
              id: `demo-reply-${Date.now()}`,
              kind: "reply",
              botName: botName || "小助手",
              text:
                text ||
                "哥哥，macOS 原生透明悬浮壳已完成编译，三模式切换与像素穿透全部自测通过啦！",
              requiresAttention: false,
              workspaceId: "",
              sessionId: "",
            },
            12000
          );
          return;
        }
        this.demoState = state;
        const eff = this.effectiveState();
        this.lastAppliedState = eff;
        if (this.stage.isReady) {
          this.enterStateBehavior(eff, { forceWorking: state === "working" });
        }
      };
      window.__macProbePoint = (lx, ly) => {
        const res = this.evaluateHitAtNormalized(lx, ly);
        this.lastHit = res.hit;
        return {
          hit: res.hit,
          alpha: res.alpha,
          canvasW: this.canvas.width,
          canvasH: this.canvas.height,
          modelLoaded: this.modelLoaded,
          webglErrorCount: this.webglErrorCount,
        };
      };
      window.__macGetHealth = () => {
        const visible = this.bubbleEl.classList.contains("visible");
        return {
          modelId: this.currentModelId,
          modelLoaded: this.modelLoaded,
          webglActive: this.isActive,
          webglErrorCount: this.webglErrorCount,
          effectiveState: this.effectiveState(),
          zoomPct: this.currentZoomPct,
          targetMode: this.targetMode,
          pinnedBotName: this.pinnedBotName,
          bubbleVisible: visible,
          bubbleText: visible ? (this.bubbleEl.textContent || "") : "",
          bubbleKind: visible ? this.bubbleKind : "",
        };
      };
    }

    boot() {
      this.bindWindowHooks();
      this.webglGuard.install();

      const checks = Live2DStage.checkRuntimeCapabilities();
      if (!checks.hasPIXI || !checks.hasLive2DModel || !checks.hasCubismCore) {
        this.showFallback(
          "Live2D 运行时缺失",
          "请检查插件 web/vendor/ 目录是否完整。",
          JSON.stringify(checks)
        );
        return;
      }

      try {
        this.stage.initPixi(
          () => {
            if (!this.isActive || !this.stage.isReady) {
              this.director.pauseScript();
              return;
            }
            if (
              this.hasGaze &&
              !this.director.focusSuppressed &&
              Date.now() >= this.suppressFocusUntil
            ) {
              this.stage.applyGaze(this.gazeX, this.gazeY);
            }
            this.director.syncLyrics(this.isActive);

            // Post-render throttled 1x1 alpha hit probe
            if (this.pendingProbe) {
              const now = performance.now();
              if (now - this.lastProbeAt >= HIT_PROBE_MIN_INTERVAL_MS) {
                this.lastProbeAt = now;
                const { lx, ly } = this.pendingProbe;
                this.pendingProbe = null;
                const res = this.evaluateHitAtNormalized(lx, ly);
                if (res.hit !== this.lastHit) {
                  this.lastHit = res.hit;
                  postToSwift({ type: "hit", hit: res.hit, alpha: res.alpha });
                }
              }
            }
          },
          {
            retina: true,
            bottomPadding: 8,
            getViewportSize: () => ({
              width: Math.max(160, Math.round(window.innerWidth)),
              height: Math.max(180, Math.round(window.innerHeight)),
            }),
          }
        );
      } catch (err) {
        this.webglErrorCount += 1;
        this.showFallback(
          "WebGL 初始化失败",
          "当前环境无法创建透明 WebGL 画布。",
          String(err?.message || err)
        );
        return;
      }

      postToSwift({ type: "ready" });
    }
  }

  window.Live2DPet.MacosOverlayPetApp = MacosOverlayPetApp;
  const app = new MacosOverlayPetApp();
  app.boot();
})();

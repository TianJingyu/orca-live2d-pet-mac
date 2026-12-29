(() => {
  const {
    PersonaCatalog,
    PanelAssetBridge,
    WebGLRecoveryGuard,
    MotionDirector,
    Live2DStage,
    IdleCuteController,
    DafeiyuWorkingController,
  } = window.Live2DPet;

  const STATE_MOTION_MAP = {
    idle: ["Idle"],
    working: ["Working", "Thinking", "Idle"],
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

  const STATE_LABELS = {
    idle: "待机中",
    working: "工作中",
    thinking: "思考中",
    waiting: "等待你",
    done: "已完成",
    error: "出错了",
  };

  const REPLY_DEFAULT_TTL_MS = 28000;
  const BUBBLE_RESUME_DELAY_MS = 5000;

  class SidebarPetApp {
    constructor() {
      this.orca = window.orca;
      this.canvas = document.getElementById("stage");
      this.workCanvasEl = document.getElementById("work-stage");
      this.stageWrap = document.getElementById("stage-wrap");
      this.bubbleEl = document.getElementById("bubble");
      this.bubbleBodyEl = null;
      this.zoomTipEl = document.getElementById("zoom-tip");
      this.statusDotEl = document.getElementById("status-dot");
      this.targetLabelEl = document.getElementById("target-label");
      this.statePillEl = document.getElementById("state-pill");
      this.modelBadgeEl = document.getElementById("model-badge");
      this.drawerEl = document.getElementById("control-drawer");
      this.btnDrawerToggle = document.getElementById("btn-drawer-toggle");

      this.overlayCardEl = document.getElementById("overlay-card");
      this.ocTitleEl = document.getElementById("oc-title");
      this.ocDescEl = document.getElementById("oc-desc");
      this.ocProgressWrapEl = document.getElementById("oc-progress-wrap");
      this.ocProgressBarEl = document.getElementById("oc-progress-bar");
      this.ocDetailEl = document.getElementById("oc-detail");
      this.btnRetry = document.getElementById("btn-retry");
      this.btnSwitchHiyori = document.getElementById("btn-switch-hiyori");

      this.desktopCardEl = document.getElementById("desktop-control-card");
      this.dcDotEl = document.getElementById("dc-dot");
      this.dcTitleEl = document.getElementById("dc-title");
      this.dcDescEl = document.getElementById("dc-desc");
      this.dcMetaEl = document.getElementById("dc-meta");
      this.dcBotMsgEl = document.getElementById("dc-bot-msg");
      this.btnDcResetPos = document.getElementById("btn-dc-reset-pos");
      this.btnDcPlayful = document.getElementById("btn-dc-playful");
      this.displayModeRowEl = document.getElementById("display-mode-row");

      this.selectModel = document.getElementById("select-model");
      this.btnRedownload = document.getElementById("btn-redownload");
      this.customPathRow = document.getElementById("custom-path-row");
      this.inputCustomPath = document.getElementById("input-custom-path");
      this.btnApplyCustom = document.getElementById("btn-apply-custom");
      this.selectPersona = document.getElementById("select-persona");
      this.selectTarget = document.getElementById("select-target");
      this.btnRefreshSessions = document.getElementById("btn-refresh-sessions");
      this.btnZoomOut = document.getElementById("btn-zoom-out");
      this.btnZoomReset = document.getElementById("btn-zoom-reset");
      this.btnZoomIn = document.getElementById("btn-zoom-in");
      this.btnFps = document.getElementById("btn-fps");
      this.btnBg = document.getElementById("btn-bg");
      this.btnSing = document.getElementById("btn-sing");
      this.btnPlayful = document.getElementById("btn-playful");

      this.personas = new PersonaCatalog("healing");
      this.bridge = {
        log: (level, message) => {
          if (level === "error") console.error(`[live2d-pet] ${message}`);
          else if (level === "warn") console.warn(`[live2d-pet] ${message}`);
          else console.log(`[live2d-pet] ${message}`);
        },
      };

      this.assetBridge = new PanelAssetBridge(
        (name, input) => this.orca.plugin.request(name, input),
        {
          onLog: (msg) => this.bridge.log("warn", msg),
        }
      );

      this.stage = new Live2DStage(this.canvas, this.bridge);
      this.director = new MotionDirector(this.bridge, {
        isActive: () => this.isActive,
        getCurrentState: () => this.lastState,
        onLyricCue: (text) => {
          if (!this.isBotFollowMode()) this.showBubble(text, 0, { isLyric: true });
        },
        onClearLyricBubble: () => {
          if (this.bubbleLyric) this.hideBubble();
        },
        onMotionFinished: (req) => this.handleMotionFinished(req),
      });

      this.webglGuard = new WebGLRecoveryGuard(this.canvas, this.bridge, (reason) => {
        this.showOverlay({
          title: "WebGL 渲染上下文丢失",
          desc: "可点击重试重新初始化画布，或重新打开右侧栏。",
          detail: reason,
          showRetry: true,
        });
      });

      this.isActive = true;
      this.bubbleTimer = 0;
      this.bubbleScrollTimer = 0;
      this.bubbleHovered = false;
      this.bubbleLyric = false;
      this.zoomTipTimer = 0;
      this.stageTimers = [];
      this.currentStageIdx = 0;
      this.thinkingSingTimer = 0;
      this.thinkingSingActive = false;
      this.thinkingSingPending = false;
      this.suppressFocusUntil = 0;

      this.currentStatePayload = null;
      this.currentModelUrl = "";
      this.currentModelId = "hiyori";
      this.loadingModelUrl = "";
      this.modelLoadSeq = 0;
      this.downloadTriggeredFor = "";
      this.lastState = null;
      this.targetMode = "workspace";
      this.pinnedBotName = "";
      this.activeWorkerCount = 0;
      this.needsYouCount = 0;
      this.activeConfirmMsg = null;
      this.dismissedConfirmKey = "";
      this.confirmMinimized = false;
      this.activeBotMsg = null;
      this.bubbleKind = "";
      this.lastTargetKey = "";
      this.lastCatalogSig = "";
      this.lastSessionsSig = "";
      this.lastBotMsgId = "";
      this.gazeX = 0;
      this.gazeY = 0;
      this.hasGaze = false;

      this.settings = {
        displayMode: "sidebar",
        modelPreset: "hiyori",
        persona: "healing",
        panelBackground: "theme",
        maxFps: 30,
        enableSing: true,
        singDelaySec: 15,
        customModelPath: "",
      };
      this.effectiveDisplayMode = "sidebar";
      this.panelPrefs = {
        zoomPct: 100,
        toolbarCollapsed: false,
      };

      this.idleCute = IdleCuteController
        ? new IdleCuteController(this.stage, this.director, {
            getState: () => this.lastState || "idle",
            isVisible: () => this.isActive && !this.isDesktopFloatingMode(),
            isDragging: () => false,
            isMenuOpen: () => false,
            getSuppressUntil: () => this.suppressFocusUntil,
          })
        : null;

      this.dafeiyuWorking = DafeiyuWorkingController
        ? new DafeiyuWorkingController(this.stage, this.workCanvasEl, {
            getModelId: () => this.currentModelId,
            getState: () => this.lastState || "idle",
            isVisible: () => this.isActive && !this.isDesktopFloatingMode(),
            isDragging: () => false,
            isSuppressed: () => Boolean(this.idleCute?.isActive()),
          })
        : null;
    }

    isBotFollowMode() {
      return this.targetMode === "bot";
    }

    isDesktopFloatingMode() {
      return (
        this.effectiveDisplayMode === "desktop-all" ||
        this.effectiveDisplayMode === "desktop-orca"
      );
    }

    showConfirmStatusPill(msg) {
      if (!msg) return;
      this.clearBubbleTimers();
      this.bubbleLyric = false;
      this.bubbleHovered = false;
      this.activeBotMsg = msg;
      this.activeConfirmMsg = msg;
      this.bubbleBodyEl = null;
      this.bubbleKind = "confirm-pill";
      this.bubbleEl.textContent = "";
      const dot = document.createElement("span");
      dot.className = "b-dot";
      this.bubbleEl.appendChild(dot);
      const label = document.createElement("span");
      const botLabel = msg.botName || this.pinnedBotName || "Bot";
      const countSuffix = this.needsYouCount > 1 ? ` (${this.needsYouCount})` : "";
      label.textContent = `${botLabel} · 需要你确认${countSuffix}…`;
      this.bubbleEl.appendChild(label);
      this.bubbleEl.classList.remove("lyric", "bot-reply", "bot-confirm", "bot-status", "working", "has-overflow");
      this.bubbleEl.classList.add("visible", "bot-confirm-pill");
    }

    minimizeConfirmBubble() {
      if (!this.activeConfirmMsg && this.activeBotMsg?.kind === "confirm") {
        this.activeConfirmMsg = this.activeBotMsg;
      }
      if (!this.activeConfirmMsg) {
        this.hideBubble();
        return;
      }
      this.dismissedConfirmKey = this.activeConfirmMsg.id;
      this.confirmMinimized = true;
      this.showConfirmStatusPill(this.activeConfirmMsg);
    }

    expandConfirmBubble() {
      if (!this.activeConfirmMsg) return false;
      this.confirmMinimized = false;
      this.showBotBubble(this.activeConfirmMsg, 0);
      return true;
    }

    showBotStatusPill(state) {
      if (
        this.activeBotMsg?.kind === "confirm" ||
        this.bubbleKind === "confirm-pill" ||
        this.activeBotMsg?.kind === "reply"
      ) {
        return;
      }
      const botLabel = this.pinnedBotName ? this.pinnedBotName : "Bot";
      const workerSuffix = this.activeWorkerCount > 1 ? ` (${this.activeWorkerCount})` : "";
      const text =
        state === "thinking"
          ? `${botLabel} · 思考中…`
          : state === "working"
            ? `${botLabel} · 工作中${workerSuffix}…`
            : state === "error"
              ? `${botLabel} · 执行异常`
              : "";
      if (!text) {
        if (this.bubbleKind === "status") this.hideBubble();
        return;
      }
      this.bubbleLyric = false;
      this.activeBotMsg = null;
      this.bubbleBodyEl = null;
      this.bubbleKind = "status";
      this.bubbleEl.textContent = text;
      this.bubbleEl.classList.remove("lyric", "bot-reply", "bot-confirm", "bot-confirm-pill", "has-overflow");
      this.bubbleEl.classList.toggle("working", state === "working");
      this.bubbleEl.classList.add("visible", "bot-status");
      if (this.bubbleTimer) {
        clearTimeout(this.bubbleTimer);
        this.bubbleTimer = 0;
      }
    }

    updateBubbleOverflow() {
      const body = this.bubbleBodyEl;
      if (!body) {
        this.bubbleEl.classList.remove("has-overflow");
        return;
      }
      const hasOverflow =
        body.scrollHeight > body.clientHeight + 2 &&
        body.scrollTop + body.clientHeight < body.scrollHeight - 4;
      this.bubbleEl.classList.toggle("has-overflow", hasOverflow);
    }

    clearBubbleTimers() {
      if (this.bubbleTimer) {
        clearTimeout(this.bubbleTimer);
        this.bubbleTimer = 0;
      }
      if (this.bubbleScrollTimer) {
        clearTimeout(this.bubbleScrollTimer);
        this.bubbleScrollTimer = 0;
      }
    }

    showBotBubble(msg, durationMs = REPLY_DEFAULT_TTL_MS) {
      if (!msg || !msg.text) return;
      this.clearBubbleTimers();
      this.bubbleLyric = false;
      this.bubbleHovered = false;
      this.activeBotMsg = msg;
      this.bubbleKind = msg.kind === "confirm" ? "confirm" : "reply";
      if (msg.kind === "confirm") {
        this.activeConfirmMsg = msg;
      }
      this.bubbleEl.textContent = "";

      const header = document.createElement("div");
      header.className = "b-header";
      const title = document.createElement("span");
      const countSuffix = msg.kind === "confirm" && this.needsYouCount > 1 ? ` (${this.needsYouCount})` : "";
      title.textContent = msg.kind === "confirm"
        ? `⚠ 需要确认 · ${msg.botName || "Bot"}${countSuffix}`
        : `💬 ${msg.botName || "Bot"} 回复`;
      header.appendChild(title);
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "b-close-btn";
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (msg.kind === "confirm") this.minimizeConfirmBubble();
        else this.hideBubble();
      });
      header.appendChild(closeBtn);
      this.bubbleEl.appendChild(header);

      const bodyWrap = document.createElement("div");
      bodyWrap.className = "b-body-wrap";
      const body = document.createElement("div");
      body.className = "bubble-body";
      body.textContent = msg.text;
      body.addEventListener("scroll", () => {
        this.updateBubbleOverflow();
        if (this.activeBotMsg?.kind === "confirm") return;
        this.clearBubbleTimers();
        if (!this.bubbleHovered) {
          this.bubbleScrollTimer = setTimeout(() => {
            this.bubbleScrollTimer = 0;
            if (!this.bubbleHovered && this.activeBotMsg?.kind === "reply") {
              this.bubbleTimer = setTimeout(() => this.hideBubble(), BUBBLE_RESUME_DELAY_MS);
            }
          }, 600);
        }
      });
      bodyWrap.appendChild(body);
      const fadeHint = document.createElement("div");
      fadeHint.className = "b-fade-hint";
      bodyWrap.appendChild(fadeHint);
      this.bubbleEl.appendChild(bodyWrap);
      this.bubbleBodyEl = body;

      this.bubbleEl.classList.remove("lyric", "bot-reply", "bot-confirm", "bot-confirm-pill", "bot-status", "working");
      this.bubbleEl.classList.add("visible", msg.kind === "confirm" ? "bot-confirm" : "bot-reply");
      setTimeout(() => this.updateBubbleOverflow(), 20);

      const ttl = msg.kind === "confirm" ? 0 : durationMs;
      if (ttl > 0) {
        this.bubbleTimer = setTimeout(() => {
          this.hideBubble();
        }, ttl);
      }
    }

    syncDesktopControlCard(payload) {
      const isMac = payload.platform === "darwin";
      this.displayModeRowEl?.classList.toggle("hidden", !isMac);
      const eff = payload.effective_display_mode || "sidebar";
      this.effectiveDisplayMode = eff;

      for (const btn of document.querySelectorAll(".mode-btn, .dc-mode-btn")) {
        const m = btn.getAttribute("data-mode");
        btn.classList.toggle("active", m === eff);
      }

      const floating = this.isDesktopFloatingMode();
      this.desktopCardEl?.classList.toggle("hidden", !floating);
      this.canvas.classList.toggle("hidden", floating);
      if (floating) {
        this.hideBubble();
        this.isActive = false;
        this.director.pauseScript();
        this.idleCute?.interrupt(0);
        this.dafeiyuWorking?.forceClear();
        this.stage.syncTickers(false, this.settings.maxFps);

        const ov = payload.overlay_status || {};
        const modeLabel = eff === "desktop-all" ? "全桌面常驻" : "仅跟随 Orca";
        const activeEntry = payload.catalog?.find((c) => c.id === payload.model_id);
        const modelLabel = activeEntry?.shortName || payload.model_id || this.settings.modelPreset;

        this.dcDotEl.classList.toggle("building", Boolean(ov.building));
        this.dcDotEl.classList.toggle("error", Boolean(ov.error));

        if (ov.building) {
          this.dcTitleEl.textContent = "正在编译 macOS 透明悬浮壳…";
          this.dcDescEl.textContent = ov.buildMessage || "首次启用需调用本机 swiftc 编译一次（后续零耗时复用）。";
        } else if (ov.error) {
          this.dcTitleEl.textContent = "桌面悬浮壳需要处理";
          this.dcDescEl.textContent = ov.error;
        } else {
          this.dcTitleEl.textContent = "桌宠正在桌面悬浮运行";
          this.dcDescEl.textContent =
            "已暂停侧栏 WebGL 渲染，避免双倍 GPU 消耗。你可在下方继续切换模型、人设或一键收回侧栏。";
        }

        const pidPart = ov.pid ? `PID ${ov.pid}` : ov.building ? "编译中" : "启动中";
        const visPart = ov.running ? (ov.visible ? "可见" : "已随 Orca 隐藏") : "未运行";
        const targetText =
          payload.target_mode === "bot" && payload.pinned_bot_name
            ? `🤖 ${payload.pinned_bot_name}`
            : payload.display_label || payload.workspace_name || "当前工作区";
        const needsYouSuffix = payload.needs_you_count > 0 ? ` · 待确认 (${payload.needs_you_count})` : "";
        this.dcMetaEl.textContent = `模式: ${modeLabel} · 跟随: ${targetText} · 模型: ${modelLabel} · 状态: ${payload.state || "idle"}${needsYouSuffix} · ${pidPart} (${visPart})`;

        if (this.dcBotMsgEl) {
          const bm = payload.bot_message;
          if (bm && bm.text) {
            this.dcBotMsgEl.classList.remove("hidden");
            this.dcBotMsgEl.classList.toggle("confirm", bm.kind === "confirm");
            const prefix = bm.kind === "confirm" ? `⚠ 需要确认 · ${bm.botName}` : `💬 ${bm.botName}`;
            this.dcBotMsgEl.textContent = `${prefix}：${bm.text}`;
          } else {
            this.dcBotMsgEl.classList.add("hidden");
            this.dcBotMsgEl.textContent = "";
          }
        }
      } else {
        this.isActive = true;
        if (this.stage.app) {
          this.stage.syncTickers(true, this.settings.maxFps);
          this.stage.resizeToViewport();
        }
      }
    }

    hideBubble() {
      this.clearBubbleTimers();
      this.bubbleLyric = false;
      this.bubbleHovered = false;
      this.activeBotMsg = null;
      this.bubbleBodyEl = null;
      this.bubbleKind = "";
      this.bubbleEl.classList.remove(
        "visible",
        "lyric",
        "bot-reply",
        "bot-confirm",
        "bot-confirm-pill",
        "bot-status",
        "working",
        "has-overflow"
      );
    }

    showBubble(text, durationMs = 3200, { isLyric = false } = {}) {
      if (!text) return;
      if (this.isBotFollowMode()) return;
      if ((this.activeBotMsg?.kind === "confirm" || this.bubbleKind === "confirm-pill") && !isLyric) return;
      this.bubbleLyric = Boolean(isLyric);
      this.activeBotMsg = null;
      this.bubbleKind = isLyric ? "lyric" : "chatter";
      this.bubbleEl.textContent = text;
      this.bubbleEl.classList.remove("bot-reply", "bot-confirm", "bot-confirm-pill", "bot-status");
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

    showZoomToast(pct) {
      this.zoomTipEl.textContent = `${pct}%`;
      this.zoomTipEl.classList.add("visible");
      if (this.zoomTipTimer) clearTimeout(this.zoomTipTimer);
      this.zoomTipTimer = setTimeout(() => {
        this.zoomTipTimer = 0;
        this.zoomTipEl.classList.remove("visible");
      }, 750);
    }

    showOverlay({ title, desc, percent = null, detail = "", showRetry = false, showFallback = false }) {
      this.ocTitleEl.textContent = title;
      this.ocDescEl.textContent = desc || "";
      if (typeof percent === "number" && Number.isFinite(percent)) {
        this.ocProgressWrapEl.classList.remove("hidden");
        this.ocProgressBarEl.style.width = `${Math.max(0, Math.min(100, percent))}%`;
      } else {
        this.ocProgressWrapEl.classList.add("hidden");
      }
      if (detail) {
        this.ocDetailEl.textContent = detail;
        this.ocDetailEl.classList.remove("hidden");
      } else {
        this.ocDetailEl.textContent = "";
        this.ocDetailEl.classList.add("hidden");
      }
      this.btnRetry.classList.toggle("hidden", !showRetry);
      this.btnSwitchHiyori.classList.toggle("hidden", !showFallback);
      this.overlayCardEl.classList.remove("hidden");
    }

    hideOverlay() {
      this.overlayCardEl.classList.add("hidden");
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

    scheduleSingIfEnabled() {
      if (this.thinkingSingTimer) {
        clearTimeout(this.thinkingSingTimer);
        this.thinkingSingTimer = 0;
      }
      if (
        this.isBotFollowMode() ||
        this.lastState !== "thinking" ||
        !this.settings.enableSing ||
        !this.director.hasMotionGroup(["Working"])
      ) {
        return;
      }
      const delayMs = Math.max(0, (Number(this.settings.singDelaySec) || 0) * 1000);
      const triggerSing = () => {
        this.thinkingSingTimer = 0;
        if (this.lastState !== "thinking" || !this.stage.isReady || !this.settings.enableSing) {
          return;
        }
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

    enterStateBehavior(state) {
      this.clearThinkingTimers();
      this.director.clearScript();
      if (state !== "idle") {
        this.idleCute?.interrupt(180);
      }

      if (state === "working") {
        if (this.bubbleKind === "chatter" || this.bubbleKind === "lyric") {
          this.hideBubble();
        }
        this.showBotStatusPill("working");
        if (this.currentModelId === "ds-h-v3") {
          void this.director.startGroup(["Idle"], { kind: "state", slot: "working" });
        } else {
          void this.director.startGroup(STATE_MOTION_MAP.working, {
            kind: "state",
            slot: "working",
          });
        }
        this.dafeiyuWorking?.tick();
        this.idleCute?.syncEligibility();
        return;
      }
      this.dafeiyuWorking?.tick();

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
        this.idleCute?.syncEligibility();
        return;
      }

      if (state === "thinking") {
        this.showResidentStateLine("thinking", 0);
        if (
          this.settings.enableSing &&
          Number(this.settings.singDelaySec) === 0 &&
          this.director.hasMotionGroup(["Working"])
        ) {
          this.scheduleSingIfEnabled();
          return;
        }
        void this.director.startGroup(["Thinking", "Idle"], {
          kind: "state",
          slot: "thinking",
        });
        this.stageTimers.push(
          setTimeout(() => {
            if (this.lastState !== "thinking" || this.thinkingSingActive) return;
            this.currentStageIdx = 1;
            this.showResidentStateLine("thinking", 1);
          }, 28000),
          setTimeout(() => {
            if (this.lastState !== "thinking" || this.thinkingSingActive) return;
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
            if (this.lastState !== "waiting") return;
            this.currentStageIdx = 1;
            this.showResidentStateLine("waiting", 1);
          }, 30000),
          setTimeout(() => {
            if (this.lastState !== "waiting") return;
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

      if (state !== "idle") {
        const pool = this.personas.getStatePool(state, 0);
        if (pool) {
          this.showBubble(this.personas.pickLine(pool), 3500);
        }
      }
      void this.director.startGroup(STATE_MOTION_MAP[state] || ["Idle"], {
        kind: "state",
        slot: state,
      });
      this.idleCute?.syncEligibility();
    }

    handleMotionFinished(req) {
      if (this.thinkingSingPending && this.lastState === "thinking") {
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
          (this.lastState === "thinking" || this.lastState === "waiting")
        ) {
          this.showResidentStateLine(this.lastState, this.currentStageIdx);
        }
        void this.director.startGroup([sm.group], {
          index: sm.index,
          kind: "state",
          slot: this.lastState || "",
          resume: true,
        });
        return;
      }

      if (req.kind === "interaction" && this.lastState) {
        if (this.lastState === "thinking" || this.lastState === "waiting") {
          this.showResidentStateLine(this.lastState, this.currentStageIdx);
        }
        if (this.lastState !== "idle") {
          void this.director.startGroup(STATE_MOTION_MAP[this.lastState] || ["Idle"], {
            kind: "state",
            slot: this.lastState,
          });
        }
      }
    }

    applyTheme(colorScheme) {
      const root = document.documentElement;
      if (colorScheme === "light") {
        root.classList.add("light");
        root.classList.remove("dark");
      } else {
        root.classList.add("dark");
        root.classList.remove("light");
      }
    }

    syncStageBackground() {
      document.body.classList.toggle("bg-stage", this.settings.panelBackground === "stage");
      document.body.classList.toggle("bg-theme", this.settings.panelBackground !== "stage");
      this.btnBg.textContent = this.settings.panelBackground === "stage" ? "渐变舞台" : "透明背景";
      this.btnBg.classList.toggle("active", this.settings.panelBackground === "stage");
    }

    syncControls(payload) {
      const s = payload.settings;
      if (Array.isArray(payload.catalog)) {
        const sig = payload.catalog.map((c) => `${c.id}:${c.downloaded ? 1 : 0}`).join("|");
        if (sig !== this.lastCatalogSig) {
          this.lastCatalogSig = sig;
          this.selectModel.textContent = "";
          const groups = [
            { key: "community", label: "社区角色（SHA-256 校验）" },
            { key: "official", label: "Live2D 官方示例（离线缓存）" },
            { key: "custom", label: "自定义本地 / HTTPS 模型" },
          ];
          for (const g of groups) {
            const items = payload.catalog.filter((c) => c.category === g.key);
            if (items.length === 0) continue;
            const optGroup = document.createElement("optgroup");
            optGroup.label = g.label;
            for (const item of items) {
              const opt = document.createElement("option");
              opt.value = item.id;
              const mark = item.category === "custom" ? "" : item.downloaded ? " ✓" : ` ↓ ${item.sizeHint}`;
              opt.textContent = `${item.displayName}${mark}`;
              optGroup.appendChild(opt);
            }
            this.selectModel.appendChild(optGroup);
          }
        }
      }
      this.selectModel.value = s.modelPreset;
      const activeEntry = payload.catalog?.find((c) => c.id === s.modelPreset);
      this.modelBadgeEl.textContent = activeEntry?.shortName || s.modelPreset;

      this.customPathRow.classList.toggle("hidden", s.modelPreset !== "custom");
      if (document.activeElement !== this.inputCustomPath) {
        this.inputCustomPath.value = s.customModelPath || "";
      }

      this.selectPersona.value = s.persona;
      this.btnFps.textContent = `${s.maxFps} FPS`;
      this.btnFps.classList.toggle("active", s.maxFps === 60);
      this.btnSing.textContent = s.enableSing ? "入唱: 开" : "入唱: 关";
      this.btnSing.classList.toggle("active", s.enableSing);

      const zoomPct = payload.panel_prefs?.zoomPct || 100;
      this.btnZoomReset.textContent = `${zoomPct}%`;
      this.stage.setZoomFactor(zoomPct / 100);

      const collapsed = Boolean(payload.panel_prefs?.toolbarCollapsed);
      this.drawerEl.classList.toggle("collapsed", collapsed);
      this.btnDrawerToggle.setAttribute("aria-expanded", String(!collapsed));

      const sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
      const bots = Array.isArray(payload.bots) ? payload.bots : [];
      const botSig = bots.map((b) => `${b.name}:${b.state}:${b.needsConfirmation ? 1 : 0}`).join("|");
      const sesSig = `${payload.workspace_name}#${botSig}#${sessions.map((x) => `${x.id}:${x.state}:${x.title}`).join("|")}`;
      if (sesSig !== this.lastSessionsSig) {
        this.lastSessionsSig = sesSig;
        this.selectTarget.textContent = "";
        const wsOpt = document.createElement("option");
        wsOpt.value = "workspace:";
        wsOpt.textContent = payload.workspace_name
          ? `跟随工作区 · ${payload.workspace_name}`
          : "跟随当前工作区";
        this.selectTarget.appendChild(wsOpt);

        if (bots.length > 0) {
          const botGroup = document.createElement("optgroup");
          botGroup.label = "指定跟随 Bot";
          for (const b of bots) {
            const opt = document.createElement("option");
            opt.value = `bot:${b.name}`;
            const tag = b.needsConfirmation ? "⚠ 待确认" : b.state;
            opt.textContent = `🤖 ${b.name} · ${tag}`;
            botGroup.appendChild(opt);
          }
          this.selectTarget.appendChild(botGroup);
        }

        if (sessions.length > 0) {
          const sesGroup = document.createElement("optgroup");
          sesGroup.label = "锁定单个会话";
          for (const ses of sessions) {
            const opt = document.createElement("option");
            opt.value = `session:${ses.id}`;
            const prefix = ses.agent ? `${ses.agent} · ` : "";
            const title = (ses.title || ses.id.slice(0, 8)).slice(0, 20);
            opt.textContent = `[${ses.state}] ${prefix}${title}`;
            sesGroup.appendChild(opt);
          }
          this.selectTarget.appendChild(sesGroup);
        }
      }
      this.selectTarget.value =
        payload.target_mode === "bot" && payload.pinned_bot_name
          ? `bot:${payload.pinned_bot_name}`
          : payload.target_mode === "session" && payload.pinned_session_id
            ? `session:${payload.pinned_session_id}`
            : "workspace:";
    }

    applyDownloadProgress(progress) {
      if (!progress) return;
      if (progress.active) {
        const title = progress.phase === "verifying"
          ? "正在校验模型完整性…"
          : progress.phase === "extracting"
            ? "正在安全解压模型…"
            : `正在缓存模型 ${progress.modelId || ""}…`;
        this.showOverlay({
          title,
          desc: `进度：${progress.label || "准备中"}（经可信 Worker 下载到本地，面板保持零外网）`,
          percent: progress.percent ?? 0,
        });
      } else if (progress.phase === "error") {
        this.showOverlay({
          title: "模型下载 / 校验失败",
          desc: "请检查网络或在 Orca 插件设置中填写 GitHub HTTPS 镜像前缀后重试。",
          detail: progress.error || "未知错误",
          showRetry: true,
          showFallback: this.settings.modelPreset !== "hiyori",
        });
      }
    }

    async triggerDownload(presetId, force = false) {
      const targetId = presetId || this.settings.modelPreset;
      this.showOverlay({
        title: `正在准备模型 ${targetId}…`,
        desc: "正在经可信 Worker 下载并校验文件，面板沙箱零外网请求。",
        percent: 2,
      });
      try {
        const res = await this.orca.plugin.request("pet.downloadModel", { presetId: targetId, force });
        if (!res || !res.ok) {
          this.showOverlay({
            title: "模型下载失败",
            desc: "可点击重试，或在 Orca 插件设置中配置 GitHub HTTPS 镜像前缀。",
            detail: res?.error || "未知错误",
            showRetry: true,
            showFallback: targetId !== "hiyori",
          });
          return;
        }
        const refreshed = await this.orca.plugin.request("pet.getState", {});
        this.applyState(refreshed);
      } catch (err) {
        this.showOverlay({
          title: "模型下载请求异常",
          desc: "可点击重试。",
          detail: String(err?.message || err),
          showRetry: true,
          showFallback: targetId !== "hiyori",
        });
      }
    }

    async loadVirtualModel(modelUrl, modelId) {
      if (!modelUrl) return;
      if (modelUrl === this.currentModelUrl && this.stage.isReady) {
        this.hideOverlay();
        return;
      }
      if (modelUrl === this.loadingModelUrl) {
        return;
      }

      const mySeq = ++this.modelLoadSeq;
      this.loadingModelUrl = modelUrl;

      this.showOverlay({
        title: `正在加载 ${modelId}…`,
        desc: "正在通过 Worker RPC 分片读取模型贴图与骨骼资源…",
        percent: 30,
      });

      const nextSlot = PanelAssetBridge.parseVirtualModelUrl(modelUrl)?.slot || modelId;
      const safePruneSlot = () => {
        const activeUrl = this.loadingModelUrl || this.currentModelUrl;
        const activeSlot = activeUrl
          ? PanelAssetBridge.parseVirtualModelUrl(activeUrl)?.slot || ""
          : "";
        if (nextSlot && nextSlot !== activeSlot) {
          this.assetBridge.pruneSlot(nextSlot);
        }
      };
      try {
        await this.stage.loadModel(modelUrl, this.director);
        if (mySeq !== this.modelLoadSeq) {
          safePruneSlot();
          return;
        }
        this.loadingModelUrl = "";
        this.currentModelUrl = modelUrl;
        this.currentModelId = modelId;
        this.downloadTriggeredFor = "";
        this.assetBridge.pruneExceptSlot(nextSlot);
        this.hideOverlay();
        this.stage.syncTickers(this.isActive, this.settings.maxFps);
        this.stage.resizeToViewport();
        const targetState = this.currentStatePayload?.state || this.lastState || "idle";
        this.lastState = targetState;
        if (targetState === "idle") {
          if (!this.isBotFollowMode()) {
            this.showBubble("看板娘就绪啦~ 点我可以互动哦", 3200);
          }
        } else {
          this.enterStateBehavior(targetState);
        }
      } catch (err) {
        if (mySeq === this.modelLoadSeq) {
          this.loadingModelUrl = "";
        }
        safePruneSlot();
        if (mySeq !== this.modelLoadSeq) return;
        const msg = String(err?.message || err);
        this.bridge.log("warn", `sidebar model load failed (${modelUrl}): ${msg}`);
        this.showOverlay({
          title: "Live2D 模型渲染失败",
          desc: "模型资源可能损坏或与当前 WebGL 上下文不兼容，可点击重试或重新下载。",
          detail: msg,
          showRetry: true,
          showFallback: modelId !== "hiyori",
        });
      }
    }

    applyState(payload) {
      if (!payload || typeof payload !== "object") return;
      this.currentStatePayload = payload;

      const prevTargetMode = this.targetMode;
      const prevBotName = this.pinnedBotName;
      if (typeof payload.target_mode === "string" && payload.target_mode) {
        this.targetMode = payload.target_mode;
      }
      if (typeof payload.pinned_bot_name === "string") {
        this.pinnedBotName = payload.pinned_bot_name;
      }
      const prevWorkerCount = this.activeWorkerCount;
      if (typeof payload.active_worker_count === "number" && Number.isFinite(payload.active_worker_count)) {
        this.activeWorkerCount = Math.max(0, Math.round(payload.active_worker_count));
      }
      const prevNeedsYouCount = this.needsYouCount;
      if (typeof payload.needs_you_count === "number" && Number.isFinite(payload.needs_you_count)) {
        this.needsYouCount = Math.max(0, Math.round(payload.needs_you_count));
      }
      const switchedTargetMode =
        this.targetMode !== prevTargetMode || this.pinnedBotName !== prevBotName;
      if (switchedTargetMode && this.targetMode === "bot") {
        this.clearThinkingTimers();
        this.director.clearScript();
        if (this.pinnedBotName !== prevBotName) {
          this.lastBotMsgId = "";
          this.activeConfirmMsg = null;
          this.confirmMinimized = false;
          this.dismissedConfirmKey = "";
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

      if (payload.settings) {
        const s = payload.settings;
        if (typeof s.persona === "string" && this.personas.has(s.persona)) {
          personaChanged = this.personas.setPersona(s.persona);
        }
        this.settings = { ...this.settings, ...s };
      }
      if (payload.panel_prefs) {
        this.panelPrefs = { ...this.panelPrefs, ...payload.panel_prefs };
      }

      this.syncStageBackground();
      this.syncControls(payload);
      this.syncDesktopControlCard(payload);

      const floating = this.isDesktopFloatingMode();
      if (!floating && this.settings.maxFps !== prevFps) {
        this.stage.syncTickers(this.isActive, this.settings.maxFps);
      }

      const state = typeof payload.state === "string" ? payload.state : "idle";
      this.statusDotEl.className = `state-dot s-${state}`;
      this.statePillEl.textContent = state;
      this.targetLabelEl.textContent = payload.display_label || payload.workspace_name || STATE_LABELS[state] || "待机中";

      const targetSwitched = Boolean(
        this.lastTargetKey && payload.target_key && payload.target_key !== this.lastTargetKey
      );
      this.lastTargetKey = payload.target_key || "";

      if (payload.download?.active) {
        this.applyDownloadProgress(payload.download);
      } else if (floating) {
        // Single active WebGL context rule: keep sidebar renderer paused while desktop shell runs.
        this.hideOverlay();
        return;
      } else if (payload.model_error) {
        this.showOverlay({
          title: "模型路径未就绪",
          desc: payload.model_error,
          showRetry: false,
          showFallback: this.settings.modelPreset !== "hiyori",
        });
      } else if (payload.model_needs_download) {
        const key = `${payload.model_id}:${this.settings.customModelPath}`;
        if (this.downloadTriggeredFor !== key) {
          this.downloadTriggeredFor = key;
          void this.triggerDownload(payload.model_id, false);
        }
      } else if (payload.model_url) {
        void this.loadVirtualModel(payload.model_url, payload.model_id);
      }

      if (floating || !this.stage.isReady) return;

      if (state !== this.lastState || (switchedTargetMode && this.isBotFollowMode())) {
        this.lastState = state;
        this.enterStateBehavior(state);
      } else if (state === "working" && prevWorkerCount !== this.activeWorkerCount) {
        this.showBotStatusPill("working");
      } else {
        if (
          !this.isBotFollowMode() &&
          personaChanged &&
          (this.lastState === "thinking" || this.lastState === "waiting") &&
          !this.thinkingSingActive &&
          !this.director.hasActiveLyrics()
        ) {
          this.showResidentStateLine(this.lastState, this.currentStageIdx);
        } else if (
          !this.isBotFollowMode() &&
          targetSwitched &&
          !this.thinkingSingActive &&
          !this.director.hasActiveLyrics()
        ) {
          const prefix = payload.target_mode === "session" ? "已锁定" : "已切到";
          this.showBubble(
            `${prefix}「${payload.display_label || payload.workspace_name || "当前工作区"}」`,
            state === "thinking" || state === "waiting" ? 0 : 2600
          );
        }

        if (
          !this.isBotFollowMode() &&
          this.lastState === "thinking" &&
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

      const bm = payload.bot_message;
      if (bm && bm.kind === "confirm") {
        const isNewConfirmKey = bm.id !== this.dismissedConfirmKey;
        if (isNewConfirmKey) {
          this.dismissedConfirmKey = "";
          this.confirmMinimized = false;
          const needsRebuild =
            this.bubbleKind !== "confirm" ||
            this.activeConfirmMsg?.id !== bm.id ||
            this.activeConfirmMsg?.text !== bm.text ||
            prevNeedsYouCount !== this.needsYouCount;
          this.activeConfirmMsg = bm;
          this.lastBotMsgId = bm.id;
          if (needsRebuild) this.showBotBubble(bm, 0);
        } else if (this.confirmMinimized) {
          this.activeConfirmMsg = bm;
          this.lastBotMsgId = bm.id;
          if (this.bubbleKind !== "confirm-pill" || prevNeedsYouCount !== this.needsYouCount) {
            this.showConfirmStatusPill(bm);
          }
        } else {
          const needsRebuild =
            this.bubbleKind !== "confirm" ||
            this.activeConfirmMsg?.text !== bm.text ||
            prevNeedsYouCount !== this.needsYouCount;
          this.activeConfirmMsg = bm;
          this.lastBotMsgId = bm.id;
          if (needsRebuild) this.showBotBubble(bm, 0);
        }
      } else {
        if (this.activeConfirmMsg || this.bubbleKind === "confirm" || this.bubbleKind === "confirm-pill") {
          this.activeConfirmMsg = null;
          this.confirmMinimized = false;
          this.dismissedConfirmKey = "";
          this.lastBotMsgId = "";
          this.hideBubble();
          if (
            this.isBotFollowMode() &&
            (state === "thinking" || state === "working" || state === "error")
          ) {
            this.showBotStatusPill(state);
          }
        }
        if (bm && bm.id && bm.id !== this.lastBotMsgId) {
          this.lastBotMsgId = bm.id;
          this.showBotBubble(bm, REPLY_DEFAULT_TTL_MS);
        }
      }
      this.idleCute?.syncEligibility();
      this.dafeiyuWorking?.tick();
    }

    async saveZoomPct(nextPct) {
      const clamped = Math.max(60, Math.min(160, Math.round(nextPct)));
      this.panelPrefs.zoomPct = clamped;
      this.btnZoomReset.textContent = `${clamped}%`;
      this.stage.setZoomFactor(clamped / 100);
      this.showZoomToast(clamped);
      try {
        await this.orca.plugin.request("pet.updatePanelPrefs", { zoomPct: clamped });
      } catch {}
    }

    bindEvents() {
      for (const btn of document.querySelectorAll(".mode-btn, .dc-mode-btn")) {
        btn.addEventListener("click", async () => {
          const displayMode = btn.getAttribute("data-mode");
          if (!displayMode) return;
          try {
            const updated = await this.orca.plugin.request("pet.setDisplayMode", { displayMode });
            this.applyState(updated);
          } catch (err) {
            this.bridge.log("warn", `setDisplayMode failed: ${err}`);
          }
        });
      }

      if (this.btnDcResetPos) {
        this.btnDcResetPos.addEventListener("click", async () => {
          try {
            await this.orca.plugin.request("pet.resetPosition", {});
          } catch {}
        });
      }

      if (this.btnDcPlayful) {
        this.btnDcPlayful.addEventListener("click", async () => {
          try {
            await this.orca.plugin.request("pet.triggerDemo", { state: "playful" });
          } catch {}
        });
      }

      if (this.btnPlayful) {
        this.btnPlayful.addEventListener("click", () => {
          if (this.isDesktopFloatingMode()) {
            void this.orca.plugin.request("pet.triggerDemo", { state: "playful" }).catch(() => {});
          } else {
            this.idleCute?.triggerNow("auto");
          }
        });
      }

      this.bubbleEl.addEventListener("mouseenter", () => {
        this.bubbleHovered = true;
        if (this.activeBotMsg?.kind === "reply") {
          this.clearBubbleTimers();
        }
      });
      this.bubbleEl.addEventListener("mouseleave", () => {
        this.bubbleHovered = false;
        if (this.activeBotMsg?.kind === "reply") {
          this.clearBubbleTimers();
          this.bubbleTimer = setTimeout(() => this.hideBubble(), BUBBLE_RESUME_DELAY_MS);
        }
      });
      this.bubbleEl.addEventListener("click", (e) => {
        if (this.bubbleKind === "confirm-pill") {
          e.stopPropagation();
          this.expandConfirmBubble();
        }
      });

      for (const btn of document.querySelectorAll(".dc-demo-btn")) {
        btn.addEventListener("click", async () => {
          const state = btn.getAttribute("data-demo");
          if (!state) return;
          try {
            await this.orca.plugin.request("pet.triggerDemo", { state });
          } catch {}
        });
      }

      this.btnDrawerToggle.addEventListener("click", async () => {
        const nextCollapsed = !this.panelPrefs.toolbarCollapsed;
        this.panelPrefs.toolbarCollapsed = nextCollapsed;
        this.drawerEl.classList.toggle("collapsed", nextCollapsed);
        this.btnDrawerToggle.setAttribute("aria-expanded", String(!nextCollapsed));
        setTimeout(() => this.stage.resizeToViewport(), 20);
        try {
          await this.orca.plugin.request("pet.updatePanelPrefs", {
            toolbarCollapsed: nextCollapsed,
          });
        } catch {}
      });

      this.selectModel.addEventListener("change", async () => {
        const presetId = this.selectModel.value;
        this.downloadTriggeredFor = "";
        try {
          const updated = await this.orca.plugin.request("pet.selectModel", { presetId });
          this.applyState(updated);
        } catch (err) {
          this.bridge.log("warn", `selectModel failed: ${err}`);
        }
      });

      this.btnRedownload.addEventListener("click", () => {
        this.downloadTriggeredFor = "";
        void this.triggerDownload(this.settings.modelPreset, true);
      });

      this.btnApplyCustom.addEventListener("click", async () => {
        const customModelPath = this.inputCustomPath.value.trim();
        this.downloadTriggeredFor = "";
        try {
          const updated = await this.orca.plugin.request("pet.selectModel", {
            presetId: "custom",
            customModelPath,
          });
          this.applyState(updated);
        } catch (err) {
          this.bridge.log("warn", `apply custom model failed: ${err}`);
        }
      });

      this.inputCustomPath.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          this.btnApplyCustom.click();
        }
      });

      this.selectPersona.addEventListener("change", async () => {
        const persona = this.selectPersona.value;
        try {
          const updated = await this.orca.plugin.request("pet.updateSettings", { persona });
          this.applyState(updated);
        } catch (err) {
          this.bridge.log("warn", `update persona failed: ${err}`);
        }
      });

      this.selectTarget.addEventListener("change", async () => {
        const raw = this.selectTarget.value;
        const isBot = raw.startsWith("bot:");
        const isSession = raw.startsWith("session:");
        const botName = isBot ? raw.slice("bot:".length) : "";
        const sessionId = isSession ? raw.slice("session:".length) : "";
        try {
          const updated = await this.orca.plugin.request("pet.selectTarget", {
            mode: isBot ? "bot" : isSession ? "session" : "workspace",
            botName,
            sessionId,
          });
          this.applyState(updated);
        } catch (err) {
          this.bridge.log("warn", `selectTarget failed: ${err}`);
        }
      });

      this.btnRefreshSessions.addEventListener("click", async () => {
        try {
          const updated = await this.orca.plugin.request("pet.refreshSessions", {});
          this.applyState(updated);
        } catch (err) {
          this.bridge.log("warn", `refreshSessions failed: ${err}`);
        }
      });

      this.btnZoomOut.addEventListener("click", () => void this.saveZoomPct(this.panelPrefs.zoomPct - 10));
      this.btnZoomIn.addEventListener("click", () => void this.saveZoomPct(this.panelPrefs.zoomPct + 10));
      this.btnZoomReset.addEventListener("click", () => void this.saveZoomPct(100));

      this.btnFps.addEventListener("click", async () => {
        const maxFps = this.settings.maxFps === 60 ? 30 : 60;
        try {
          const updated = await this.orca.plugin.request("pet.updateSettings", { maxFps });
          this.applyState(updated);
        } catch {}
      });

      this.btnBg.addEventListener("click", async () => {
        const panelBackground = this.settings.panelBackground === "stage" ? "theme" : "stage";
        try {
          const updated = await this.orca.plugin.request("pet.updateSettings", { panelBackground });
          this.applyState(updated);
        } catch {}
      });

      this.btnSing.addEventListener("click", async () => {
        const enableSing = !this.settings.enableSing;
        try {
          const updated = await this.orca.plugin.request("pet.updateSettings", { enableSing });
          this.applyState(updated);
        } catch {}
      });

      this.btnRetry.addEventListener("click", () => {
        if (this.currentStatePayload?.model_needs_download) {
          this.downloadTriggeredFor = "";
          void this.triggerDownload(this.settings.modelPreset, true);
        } else if (this.currentStatePayload?.model_url) {
          this.currentModelUrl = "";
          void this.loadVirtualModel(
            this.currentStatePayload.model_url,
            this.currentStatePayload.model_id
          );
        }
      });

      this.btnSwitchHiyori.addEventListener("click", async () => {
        this.downloadTriggeredFor = "";
        try {
          const updated = await this.orca.plugin.request("pet.selectModel", { presetId: "hiyori" });
          this.applyState(updated);
        } catch {}
      });

      // Near-field gaze tracking inside the sidebar panel
      this.stageWrap.addEventListener("pointermove", (e) => {
        const rect = this.stageWrap.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0)) return;
        const lx = (e.clientX - rect.left) / rect.width;
        const ly = (e.clientY - rect.top) / rect.height;
        const sym = this.stage.computeSymmetricGaze(0, 0, lx, ly);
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
      });

      this.stageWrap.addEventListener("pointerleave", () => {
        this.gazeX = 0;
        this.gazeY = 0;
        this.hasGaze = true;
        if (this.stage.isReady && !this.director.focusSuppressed) {
          this.stage.applyGaze(0, 0);
        }
      });

      // Four-zone tap interaction
      this.canvas.addEventListener("pointerup", (e) => {
        if (e.button !== 0 || !this.stage.isReady) return;
        this.idleCute?.interrupt(180);
        const rect = this.canvas.getBoundingClientRect();
        const part = this.stage.classifyTap(e.clientX - rect.left, e.clientY - rect.top);
        if (!this.isBotFollowMode()) {
          const pool = this.personas.getTapPool(part);
          this.showBubble(this.personas.pickLine(pool), 2800);
        }
        this.suppressFocusUntil = Date.now() + 1800;
        void this.director.startGroup(TAP_MOTION_MAP[part] || ["TapBody"], {
          kind: "interaction",
          slot: part,
        });
      });

      this.stageWrap.addEventListener(
        "wheel",
        (e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            const delta = e.deltaY < 0 ? 10 : -10;
            void this.saveZoomPct(this.panelPrefs.zoomPct + delta);
          }
        },
        { passive: false }
      );
    }

    async boot() {
      this.assetBridge.install();
      this.webglGuard.install();
      this.bindEvents();

      if (this.orca && typeof this.orca.on === "function") {
        this.orca.on("theme", (theme) => {
          if (theme?.colorScheme) this.applyTheme(theme.colorScheme);
        });
      }
      if (this.orca?.plugin && typeof this.orca.plugin.on === "function") {
        this.orca.plugin.on("pet.state", (payload) => this.applyState(payload));
        this.orca.plugin.on("pet.downloadProgress", (progress) => this.applyDownloadProgress(progress));
      }

      const checks = Live2DStage.checkRuntimeCapabilities();
      if (!checks.hasPIXI || !checks.hasLive2DModel || !checks.hasCubismCore) {
        this.showOverlay({
          title: "Live2D 运行时缺失",
          desc: "请检查插件 web/vendor/ 目录完整性。",
          detail: JSON.stringify(checks),
        });
        return;
      }

      try {
        this.stage.initPixi(
          () => {
            if (!this.isActive || !this.stage.isReady) {
              this.director.pauseScript();
              return;
            }
            this.idleCute?.tick();
            this.dafeiyuWorking?.tick();
            if (
              this.hasGaze &&
              !this.director.focusSuppressed &&
              !this.idleCute?.isActive() &&
              !this.dafeiyuWorking?.isActive() &&
              Date.now() >= this.suppressFocusUntil
            ) {
              this.stage.applyGaze(this.gazeX, this.gazeY);
            }
            this.director.syncLyrics(this.isActive);
          },
          {
            retina: true,
            bottomPadding: 8,
            fitWidthRatio: 0.78,
            fitHeightRatio: 0.68,
            getViewportSize: () => {
              const rect = this.stageWrap.getBoundingClientRect();
              return {
                width: Math.max(120, Math.round(rect.width || window.innerWidth)),
                height: Math.max(160, Math.round(rect.height || window.innerHeight - 160)),
              };
            },
          }
        );
      } catch (err) {
        this.showOverlay({
          title: "WebGL 初始化失败",
          desc: "当前环境无法创建 Live2D WebGL 画布。",
          detail: String(err?.message || err),
        });
        return;
      }

      this.showOverlay({
        title: "正在连接 Orca Worker…",
        desc: "读取当前工作区状态与模型缓存列表。",
      });

      try {
        const initial = await this.orca.plugin.request("pet.getState", {});
        this.applyState(initial);
      } catch (err) {
        this.showOverlay({
          title: "无法连接插件后台 Worker",
          desc: "请确认已在 Orca 设置 → 插件中启用 Live2D Pet 并完成权限审批。",
          detail: String(err?.message || err),
          showRetry: true,
        });
      }
    }
  }

  window.Live2DPet.SidebarPetApp = SidebarPetApp;
  const app = new SidebarPetApp();
  app.boot().catch((err) => {
    console.error("[live2d-pet] boot failed", err);
  });
})();

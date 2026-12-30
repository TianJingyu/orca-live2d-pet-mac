(() => {
  const {
    PersonaCatalog,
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

  const REPLY_DEFAULT_TTL_MS = 28000;
  const BUBBLE_RESUME_DELAY_MS = 5000;

  const DEFAULT_DEMO_REPLY_TEXT =
    "哥哥，v0.3.1 的升级项已经全部整理好啦：\n\n" +
    "1. 空闲态打滚与卖萌互动\n" +
    "• 仅在 idle 且可见、未拖拽、菜单关闭时每 10–18 秒随机触发一次\n" +
    "• 轮换执行中心锚定 360° 翻滚撒娇与歪头眨眼/开心跳跃卖萌微动作\n" +
    "• 全程严格零气泡，随时拖拽、点触或收到新状态时约 180ms 平滑归零\n\n" +
    "2. 放大可滚动对话气泡\n" +
    "• 回复保留上限提升至 1500 字符，完整保留段落换行与列表结构\n" +
    "• 固定紧凑顶栏配独立「前往 Orca ↗」与「×」关闭按钮，正文点击或滚动不误触窗口\n" +
    "• 鼠标悬停或滚动时自动暂停消失计时，移开约 5 秒后恢复收起\n\n" +
    "3. 子 worker 工作中状态与大肥鱼专属动画\n" +
    "• 识别当前 Bot 名下运行中的子 worker，独立进入 working（工作中）状态\n" +
    "• 大肥鱼专属「边干大米饭 边敲电脑」双阶段循环已就绪，左侧热气米饭碗、右侧发光小电脑，绝不遮挡眼睛和脸蛋哦！\n\n" +
    "• 透明区域继续保持 100% 鼠标穿透，不妨碍你正常操作其他窗口。";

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
      this.workCanvasEl = document.getElementById("work-stage");
      this.bubbleEl = document.getElementById("bubble");
      this.bubbleBodyEl = null;
      this.bubbleOpenBtnEl = null;
      this.bubbleCloseBtnEl = null;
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
      this.isDragging = false;
      this.isMenuOpen = false;
      this.lastHit = null;
      this.pendingProbe = null;
      this.lastProbeAt = 0;
      this.bubbleTimer = 0;
      this.bubbleLyric = false;
      this.bubbleHovered = false;
      this.bubbleAutoHidePaused = false;
      this.bubbleScrollTimer = 0;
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
      this.activeWorkerCount = 0;
      this.needsConfirm = false;
      this.needsYouCount = 0;
      this.activeConfirmMsg = null;
      this.dismissedConfirmKey = "";
      this.confirmMinimized = false;
      this.activeBotMsg = null;
      this.lastDisplayedBotMsgId = "";
      this.dismissedReplyIds = new Set();
      this.lastBubbleActionAt = 0;
      this.lastBubbleActionKey = "";
      this.bubbleInteractive = false;
      this.bubbleKind = "";

      this.settings = {
        persona: "healing",
        maxFps: 30,
        enableSing: true,
        singDelaySec: 15,
      };
      this.currentZoomPct = 100;

      this.idleCute = IdleCuteController
        ? new IdleCuteController(this.stage, this.director, {
            getState: () => this.effectiveState(),
            isVisible: () => this.isActive && this.modelLoaded,
            isDragging: () => this.isDragging,
            isMenuOpen: () => this.isMenuOpen,
            getSuppressUntil: () => this.suppressFocusUntil,
          })
        : null;

      this.dafeiyuWorking = DafeiyuWorkingController
        ? new DafeiyuWorkingController(this.stage, this.workCanvasEl, {
            getModelId: () => this.currentModelId,
            getState: () => this.effectiveState(),
            isVisible: () => this.isActive && this.modelLoaded,
            isDragging: () => this.isDragging,
            isSuppressed: () => Boolean(this.idleCute?.isActive()),
          })
        : null;
    }

    effectiveState() {
      if (this.demoState === "sing") return "thinking";
      return this.demoState || this.realState || "idle";
    }

    isBotFollowMode() {
      return this.targetMode === "bot" && !this.demoState;
    }

    recordDismissedReply(id) {
      if (!id) return;
      this.dismissedReplyIds.add(id);
      if (this.dismissedReplyIds.size > 64) {
        const oldest = this.dismissedReplyIds.values().next().value;
        if (oldest !== undefined) this.dismissedReplyIds.delete(oldest);
      }
    }

    shouldDedupeBubbleAction(kind, msgId) {
      const key = `${kind}:${msgId || ""}`;
      const now = Date.now();
      if (key === this.lastBubbleActionKey && now - this.lastBubbleActionAt < 250) {
        return true;
      }
      this.lastBubbleActionKey = key;
      this.lastBubbleActionAt = now;
      return false;
    }

    syncZoomCssVar(pct) {
      const z = Math.max(0.6, Math.min(1.6, (Number(pct) || 100) / 100));
      document.documentElement?.style?.setProperty?.("--pet-zoom", String(+z.toFixed(3)));
    }

    syncBubbleBounds() {
      if (this.bubbleInteractive && this.bubbleEl.classList.contains("visible")) {
        const rect = this.bubbleEl.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          postToSwift({
            type: "bubbleBounds",
            visible: true,
            x: rect.left,
            y: rect.top,
            w: rect.width,
            h: rect.height,
          });
          return;
        }
      }
      postToSwift({ type: "bubbleBounds", visible: false });
    }

    updateBubbleOverflowState() {
      const body = this.bubbleBodyEl;
      if (!body || !this.bubbleInteractive) {
        this.bubbleEl.classList.remove("has-overflow");
        return;
      }
      const sh = Number(body.scrollHeight) || 0;
      const ch = Number(body.clientHeight) || 0;
      const st = Number(body.scrollTop) || 0;
      const hasOverflow = sh > ch + 2 && st + ch < sh - 4;
      this.bubbleEl.classList.toggle("has-overflow", hasOverflow);
    }

    clearBubbleTimer() {
      if (this.bubbleTimer) {
        clearTimeout(this.bubbleTimer);
        this.bubbleTimer = 0;
      }
      if (this.bubbleScrollTimer) {
        clearTimeout(this.bubbleScrollTimer);
        this.bubbleScrollTimer = 0;
      }
    }

    scheduleBubbleAutoHide(durationMs) {
      this.clearBubbleTimer();
      this.bubbleAutoHidePaused = false;
      if (this.activeBotMsg?.kind === "confirm" || !(durationMs > 0)) return;
      this.bubbleTimer = setTimeout(() => {
        this.bubbleTimer = 0;
        this.hideBubble();
      }, durationMs);
    }

    pauseBubbleAutoHide() {
      if (!this.bubbleInteractive || this.activeBotMsg?.kind === "confirm") return;
      this.clearBubbleTimer();
      this.bubbleAutoHidePaused = true;
    }

    resumeBubbleAutoHide(delayMs = BUBBLE_RESUME_DELAY_MS) {
      if (!this.bubbleInteractive || this.activeBotMsg?.kind === "confirm") return;
      if (this.bubbleHovered) return;
      this.scheduleBubbleAutoHide(delayMs);
    }

    handleBubbleScrollEvent() {
      this.updateBubbleOverflowState();
      if (!this.bubbleInteractive || this.activeBotMsg?.kind === "confirm") return;
      this.pauseBubbleAutoHide();
      if (!this.bubbleHovered) {
        if (this.bubbleScrollTimer) clearTimeout(this.bubbleScrollTimer);
        this.bubbleScrollTimer = setTimeout(() => {
          this.bubbleScrollTimer = 0;
          if (!this.bubbleHovered && this.bubbleInteractive && this.activeBotMsg?.kind !== "confirm") {
            this.scheduleBubbleAutoHide(BUBBLE_RESUME_DELAY_MS);
          }
        }, 600);
      }
    }

    hideBubble() {
      this.clearBubbleTimer();
      this.bubbleLyric = false;
      this.bubbleInteractive = false;
      this.bubbleHovered = false;
      this.bubbleAutoHidePaused = false;
      this.activeBotMsg = null;
      this.bubbleBodyEl = null;
      this.bubbleOpenBtnEl = null;
      this.bubbleCloseBtnEl = null;
      this.bubbleKind = "";
      this.bubbleEl.style.top = "";
      this.bubbleEl.classList.remove(
        "visible",
        "lyric",
        "bot-reply",
        "bot-confirm",
        "bot-confirm-pill",
        "bot-status",
        "working",
        "interactive",
        "has-overflow"
      );
      this.syncBubbleBounds();
    }

    positionCompactPillAboveHead(offsetPx = 42, useWorkingBounds = false) {
      let top = NaN;
      if (useWorkingBounds && this.dafeiyuWorking?.getSpriteScreenBounds) {
        const wb = this.dafeiyuWorking.getSpriteScreenBounds();
        if (wb && Number.isFinite(wb.top)) top = wb.top;
      }
      if (!Number.isFinite(top) && this.stage?.getArtScreenBounds) {
        const art = this.stage.getArtScreenBounds();
        if (art && Number.isFinite(art.top)) top = art.top;
      }
      if (Number.isFinite(top)) {
        this.bubbleEl.style.top = `${Math.max(14, Math.round(top - offsetPx))}px`;
      }
    }

    showConfirmStatusPill(msg) {
      if (!msg) return;
      this.clearBubbleTimer();
      this.bubbleLyric = false;
      this.activeBotMsg = msg;
      this.activeConfirmMsg = msg;
      this.bubbleInteractive = true;
      this.bubbleHovered = false;
      this.bubbleAutoHidePaused = false;
      this.bubbleBodyEl = null;
      this.bubbleOpenBtnEl = null;
      this.bubbleCloseBtnEl = null;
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

      this.bubbleEl.classList.remove(
        "lyric",
        "bot-reply",
        "bot-confirm",
        "bot-status",
        "working",
        "has-overflow"
      );
      this.bubbleEl.classList.add("visible", "interactive", "bot-confirm-pill");
      this.positionCompactPillAboveHead(42, false);
      this.syncBubbleBounds();
      setTimeout(() => {
        if (this.bubbleKind === "confirm-pill") {
          this.syncBubbleBounds();
        }
      }, 30);
      setTimeout(() => {
        if (this.bubbleKind === "confirm-pill") {
          this.syncBubbleBounds();
        }
      }, 220);
    }

    minimizeConfirmBubble() {
      if (!this.activeConfirmMsg && this.activeBotMsg?.kind === "confirm") {
        this.activeConfirmMsg = this.activeBotMsg;
      }
      if (!this.activeConfirmMsg) {
        this.hideBubble();
        return;
      }
      if (this.lastBubbleActionKey.startsWith("expand:")) {
        this.lastBubbleActionKey = "";
      }
      this.dismissedConfirmKey = this.activeConfirmMsg.id;
      this.confirmMinimized = true;
      postToSwift({
        type: "confirmDismissed",
        dismissed: true,
        key: this.activeConfirmMsg.id,
      });
      this.showConfirmStatusPill(this.activeConfirmMsg);
    }

    expandConfirmBubble() {
      if (!this.activeConfirmMsg) return false;
      if (this.shouldDedupeBubbleAction("expand", this.activeConfirmMsg.id || "")) {
        return true;
      }
      this.confirmMinimized = false;
      this.showConversationBubble(this.activeConfirmMsg, 0);
      this.lastBubbleActionKey = `expand:${this.activeConfirmMsg.id || ""}`;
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
      const workerSuffix =
        this.activeWorkerCount > 1 ? ` (${this.activeWorkerCount})` : "";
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
      this.clearBubbleTimer();
      this.bubbleLyric = false;
      this.bubbleInteractive = false;
      this.bubbleHovered = false;
      this.bubbleAutoHidePaused = false;
      this.activeBotMsg = null;
      this.bubbleBodyEl = null;
      this.bubbleOpenBtnEl = null;
      this.bubbleCloseBtnEl = null;
      this.bubbleKind = "status";
      this.bubbleEl.textContent = text;
      this.bubbleEl.classList.remove(
        "lyric",
        "bot-reply",
        "bot-confirm",
        "bot-confirm-pill",
        "interactive",
        "has-overflow"
      );
      this.bubbleEl.classList.toggle("working", state === "working");
      this.bubbleEl.classList.add("visible", "bot-status");
      this.positionCompactPillAboveHead(state === "working" ? 36 : 42, state === "working");
      this.syncBubbleBounds();
    }

    showBubble(text, durationMs = 3200, { isLyric = false } = {}) {
      if (!text) return;
      if (this.isBotFollowMode()) return;
      if (
        (this.activeBotMsg?.kind === "confirm" || this.bubbleKind === "confirm-pill") &&
        !isLyric
      ) {
        return;
      }
      this.clearBubbleTimer();
      this.bubbleLyric = Boolean(isLyric);
      this.bubbleInteractive = false;
      this.bubbleHovered = false;
      this.bubbleAutoHidePaused = false;
      this.activeBotMsg = null;
      this.bubbleBodyEl = null;
      this.bubbleOpenBtnEl = null;
      this.bubbleCloseBtnEl = null;
      this.bubbleKind = isLyric ? "lyric" : "chatter";
      this.bubbleEl.textContent = text;
      this.bubbleEl.style.top = "";
      this.bubbleEl.classList.remove(
        "bot-reply",
        "bot-confirm",
        "bot-confirm-pill",
        "bot-status",
        "working",
        "interactive",
        "has-overflow"
      );
      this.bubbleEl.classList.toggle("lyric", this.bubbleLyric);
      this.bubbleEl.classList.add("visible");
      this.syncBubbleBounds();
      if (durationMs > 0) {
        this.bubbleTimer = setTimeout(() => {
          this.bubbleTimer = 0;
          this.bubbleLyric = false;
          this.bubbleKind = "";
          this.bubbleEl.classList.remove("visible", "lyric");
        }, durationMs);
      }
    }

    handleCloseBubbleAction() {
      const msg = this.activeBotMsg;
      if (!msg) {
        this.hideBubble();
        return;
      }
      if (this.shouldDedupeBubbleAction("close", msg.id)) return;
      if (msg.kind === "confirm") {
        this.minimizeConfirmBubble();
        return;
      }
      const msgId = String(msg.id || "");
      this.recordDismissedReply(msgId);
      this.lastDisplayedBotMsgId = msgId;
      if (msgId && !msgId.startsWith("demo-")) {
        postToSwift({
          type: "replyDismissed",
          id: msgId,
          botName: msg.botName || "",
        });
      }
      this.hideBubble();
      if (msgId.startsWith("demo-reply-") && this.demoState === "done") {
        this.demoState = null;
        const next = this.realState || "idle";
        this.lastAppliedState = next;
        if (this.stage.isReady) this.enterStateBehavior(next);
        this.idleCute?.syncEligibility();
        this.dafeiyuWorking?.tick();
      }
    }

    triggerOpenTargetFromBubble() {
      const msg = this.activeBotMsg;
      if (!msg) return;
      if (this.shouldDedupeBubbleAction("open", msg.id)) return;
      postToSwift({
        type: "openTarget",
        workspaceId: msg.workspaceId || "",
        sessionId: msg.sessionId || "",
        botName: msg.botName || "",
      });
      if (msg.kind === "reply") {
        const msgId = String(msg.id || "");
        this.recordDismissedReply(msgId);
        this.lastDisplayedBotMsgId = msgId;
        if (msgId && !msgId.startsWith("demo-")) {
          postToSwift({
            type: "replyDismissed",
            id: msgId,
            botName: msg.botName || "",
          });
        }
        this.hideBubble();
        if (msgId.startsWith("demo-reply-") && this.demoState === "done") {
          this.demoState = null;
          const next = this.realState || "idle";
          this.lastAppliedState = next;
          if (this.stage.isReady) this.enterStateBehavior(next);
          this.idleCute?.syncEligibility();
          this.dafeiyuWorking?.tick();
        }
      }
    }

    handleBubbleClickAt(x, y) {
      if (!this.bubbleInteractive || !this.bubbleEl.classList.contains("visible")) {
        return false;
      }
      if (!this.pointInRect(this.bubbleEl, x, y, 2)) {
        return false;
      }
      if (this.bubbleKind === "confirm-pill") {
        this.expandConfirmBubble();
        return true;
      }
      if (this.bubbleCloseBtnEl && this.pointInRect(this.bubbleCloseBtnEl, x, y, 2)) {
        this.handleCloseBubbleAction();
        return true;
      }
      if (this.bubbleOpenBtnEl && this.pointInRect(this.bubbleOpenBtnEl, x, y, 2)) {
        this.triggerOpenTargetFromBubble();
        return true;
      }
      // Clicking .bubble-body or header title intentionally does nothing.
      return true;
    }

    showConversationBubble(msg, durationMs = REPLY_DEFAULT_TTL_MS) {
      if (!msg || !msg.text) return;
      this.clearBubbleTimer();
      this.bubbleLyric = false;
      this.activeBotMsg = msg;
      this.bubbleInteractive = true;
      this.bubbleHovered = false;
      this.bubbleAutoHidePaused = false;
      this.bubbleKind = msg.kind === "confirm" ? "confirm" : "reply";
      if (msg.kind === "confirm") {
        this.activeConfirmMsg = msg;
      }
      this.bubbleEl.textContent = "";

      const header = document.createElement("div");
      header.className = "b-header";

      const titleWrap = document.createElement("span");
      titleWrap.className = "b-title";
      if (msg.kind === "confirm") {
        const dot = document.createElement("span");
        dot.className = "b-dot";
        titleWrap.appendChild(dot);
        const title = document.createElement("span");
        const countSuffix = this.needsYouCount > 1 ? ` (${this.needsYouCount})` : "";
        title.textContent = `需要确认 · ${msg.botName || "Bot"}${countSuffix}`;
        titleWrap.appendChild(title);
      } else {
        const title = document.createElement("span");
        title.textContent = `💬 ${msg.botName || "Bot"} 回复`;
        titleWrap.appendChild(title);
      }
      header.appendChild(titleWrap);

      const actions = document.createElement("div");
      actions.className = "b-actions";

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "b-action-btn b-open-btn";
      openBtn.textContent = msg.kind === "confirm" ? "前往 Orca 确认 ↗" : "前往 Orca ↗";
      openBtn.addEventListener?.("click", (e) => {
        e?.stopPropagation?.();
        this.triggerOpenTargetFromBubble();
      });
      actions.appendChild(openBtn);

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "b-close-btn";
      closeBtn.setAttribute?.("aria-label", msg.kind === "confirm" ? "收起确认气泡" : "关闭气泡");
      closeBtn.textContent = "×";
      closeBtn.addEventListener?.("click", (e) => {
        e?.stopPropagation?.();
        this.handleCloseBubbleAction();
      });
      actions.appendChild(closeBtn);

      header.appendChild(actions);
      this.bubbleEl.appendChild(header);

      const bodyWrap = document.createElement("div");
      bodyWrap.className = "b-body-wrap";

      const body = document.createElement("div");
      body.className = "bubble-body";
      body.textContent = msg.text;
      body.addEventListener?.("click", (e) => {
        e?.stopPropagation?.();
      });
      body.addEventListener?.("scroll", () => {
        this.handleBubbleScrollEvent();
      });
      bodyWrap.appendChild(body);

      const fadeHint = document.createElement("div");
      fadeHint.className = "b-fade-hint";
      bodyWrap.appendChild(fadeHint);

      this.bubbleEl.appendChild(bodyWrap);
      this.bubbleBodyEl = body;
      this.bubbleOpenBtnEl = openBtn;
      this.bubbleCloseBtnEl = closeBtn;

      this.bubbleEl.style.top = "";
      this.bubbleEl.classList.remove(
        "lyric",
        "bot-reply",
        "bot-confirm",
        "bot-confirm-pill",
        "bot-status",
        "working"
      );
      this.bubbleEl.classList.add(
        "visible",
        "interactive",
        msg.kind === "confirm" ? "bot-confirm" : "bot-reply"
      );

      this.updateBubbleOverflowState();
      this.syncBubbleBounds();
      setTimeout(() => {
        this.updateBubbleOverflowState();
        this.syncBubbleBounds();
      }, 30);
      setTimeout(() => {
        if (this.bubbleInteractive) {
          this.updateBubbleOverflowState();
          this.syncBubbleBounds();
        }
      }, 220);

      const ttl = msg.kind === "confirm" ? 0 : durationMs;
      if (ttl > 0) {
        this.scheduleBubbleAutoHide(ttl);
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

    pointInRect(el, vx, vy, pad = 0) {
      const rect = el.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        vx >= rect.left - pad &&
        vx <= rect.right + pad &&
        vy >= rect.top - pad &&
        vy <= rect.bottom + pad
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
      if (state !== "idle") {
        this.idleCute?.interrupt(180);
      }

      if (state === "working") {
        if (this.bubbleKind === "chatter" || this.bubbleKind === "lyric") {
          this.hideBubble();
        }
        this.showBotStatusPill("working");
        if (this.currentModelId === "ds-h-v3") {
          // Keep ds-h-v3 base maid+spoon rig active so DafeiyuWorkingController drives rice+laptop.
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

      if (state !== "idle") {
        const pool = this.personas.getStatePool(state, 0);
        if (pool) {
          this.showBubble(this.personas.pickLine(pool), 3200);
        }
      }
      void this.director.startGroup(STATE_MOTION_MAP[state] || ["Idle"], {
        kind: "state",
        slot: state,
      });
      this.idleCute?.syncEligibility();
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
      } else if (req.kind === "idle_cute" && eff === "idle") {
        void this.director.startGroup(["Idle"], { kind: "state", slot: "idle" });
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
        this.dafeiyuWorking?.forceClear();
        this.idleCute?.interrupt(0);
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
        if (this.demoState === "sing") {
          this.enterStateBehavior("thinking", { forceWorking: true });
        } else if (eff === "idle") {
          this.idleCute?.syncEligibility();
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
      const prevWorkerCount = this.activeWorkerCount;
      if (typeof payload.activeWorkerCount === "number" && Number.isFinite(payload.activeWorkerCount)) {
        this.activeWorkerCount = Math.max(0, Math.round(payload.activeWorkerCount));
      }
      const prevNeedsYouCount = this.needsYouCount;
      if (typeof payload.needsYouCount === "number" && Number.isFinite(payload.needsYouCount)) {
        this.needsYouCount = Math.max(0, Math.round(payload.needsYouCount));
      }
      this.needsConfirm = Boolean(payload.needsConfirmation ?? payload.needsConfirm);
      const switchedTarget =
        this.targetMode !== prevTargetMode || this.pinnedBotName !== prevBotName;
      if (switchedTarget && this.targetMode === "bot") {
        this.clearThinkingTimers();
        this.director.clearScript();
        if (this.pinnedBotName !== prevBotName) {
          this.lastDisplayedBotMsgId = "";
          this.activeConfirmMsg = null;
          this.confirmMinimized = false;
          this.dismissedConfirmKey = "";
          postToSwift({ type: "confirmDismissed", dismissed: false, key: "" });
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
        } else if (!this.demoState && eff === "working" && prevWorkerCount !== this.activeWorkerCount) {
          this.showBotStatusPill("working");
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
      if (!this.demoState && incomingBotMsg && incomingBotMsg.kind === "confirm") {
        const isNewConfirmKey = incomingBotMsg.id !== this.dismissedConfirmKey;
        if (isNewConfirmKey) {
          this.dismissedConfirmKey = "";
          this.confirmMinimized = false;
          const needsRebuild =
            this.bubbleKind !== "confirm" ||
            this.activeConfirmMsg?.id !== incomingBotMsg.id ||
            this.activeConfirmMsg?.text !== incomingBotMsg.text ||
            prevNeedsYouCount !== this.needsYouCount;
          this.activeConfirmMsg = incomingBotMsg;
          this.lastDisplayedBotMsgId = incomingBotMsg.id;
          if (needsRebuild) {
            this.showConversationBubble(incomingBotMsg, 0);
          }
          postToSwift({ type: "confirmDismissed", dismissed: false, key: incomingBotMsg.id });
        } else if (this.confirmMinimized) {
          this.activeConfirmMsg = incomingBotMsg;
          this.lastDisplayedBotMsgId = incomingBotMsg.id;
          if (this.bubbleKind !== "confirm-pill" || prevNeedsYouCount !== this.needsYouCount) {
            this.showConfirmStatusPill(incomingBotMsg);
          }
        } else {
          const needsRebuild =
            this.bubbleKind !== "confirm" ||
            this.activeConfirmMsg?.text !== incomingBotMsg.text ||
            prevNeedsYouCount !== this.needsYouCount;
          this.activeConfirmMsg = incomingBotMsg;
          this.lastDisplayedBotMsgId = incomingBotMsg.id;
          if (needsRebuild) {
            this.showConversationBubble(incomingBotMsg, 0);
          }
        }
      } else if (!this.demoState) {
        if (
          this.activeConfirmMsg ||
          this.bubbleKind === "confirm" ||
          this.bubbleKind === "confirm-pill"
        ) {
          this.activeConfirmMsg = null;
          this.confirmMinimized = false;
          this.dismissedConfirmKey = "";
          this.lastDisplayedBotMsgId = "";
          postToSwift({ type: "confirmDismissed", dismissed: false, key: "" });
          this.hideBubble();
          if (
            this.isBotFollowMode() &&
            (this.effectiveState() === "thinking" ||
              this.effectiveState() === "working" ||
              this.effectiveState() === "error")
          ) {
            this.showBotStatusPill(this.effectiveState());
          }
        }
        if (
          incomingBotMsg &&
          incomingBotMsg.id !== this.lastDisplayedBotMsgId &&
          !this.dismissedReplyIds.has(incomingBotMsg.id)
        ) {
          this.lastDisplayedBotMsgId = incomingBotMsg.id;
          this.showConversationBubble(incomingBotMsg, REPLY_DEFAULT_TTL_MS);
        }
      }
      this.idleCute?.syncEligibility();
      this.dafeiyuWorking?.tick();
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
      if (this.dafeiyuWorking?.isActive?.()) {
        const workHit = this.dafeiyuWorking.probePixelAlphaAt?.(vx, vy);
        if (workHit && typeof workHit.hit === "boolean") {
          return workHit;
        }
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
          this.idleCute?.interrupt(0);
          this.dafeiyuWorking?.forceClear();
        } else {
          this.idleCute?.syncEligibility();
          this.dafeiyuWorking?.tick();
        }
        this.stage.syncTickers(this.isActive, this.settings.maxFps);
      };
      window.__setPetDragging = (dragging) => {
        this.isDragging = Boolean(dragging);
        if (this.isDragging) {
          this.idleCute?.interrupt(180);
          this.dafeiyuWorking?.tick();
        } else {
          this.idleCute?.syncEligibility();
          this.dafeiyuWorking?.tick();
        }
      };
      window.__setPetMenuOpen = (open) => {
        this.isMenuOpen = Boolean(open);
        if (this.isMenuOpen) {
          this.idleCute?.interrupt(180);
        } else {
          this.idleCute?.syncEligibility();
        }
      };
      window.__setBubbleHovered = (hovered) => {
        const next = Boolean(hovered);
        if (next === this.bubbleHovered) return;
        this.bubbleHovered = next;
        if (next) {
          this.pauseBubbleAutoHide();
        } else {
          this.resumeBubbleAutoHide(BUBBLE_RESUME_DELAY_MS);
        }
      };
      window.__onBubbleUserScroll = () => {
        this.handleBubbleScrollEvent();
      };
      window.__macBubbleAction = (action) => {
        if (!action || typeof action !== "object") return;
        if (action.expand === true) {
          this.expandConfirmBubble();
          return;
        }
        if (action.close === true) {
          if (this.bubbleKind !== "confirm-pill") {
            this.handleCloseBubbleAction();
          }
          return;
        }
        if (typeof action.hover === "boolean") {
          window.__setBubbleHovered(action.hover);
        }
        if (typeof action.deltaY === "number" && Number.isFinite(action.deltaY) && this.bubbleBodyEl) {
          this.bubbleBodyEl.scrollTop = Math.max(
            0,
            (Number(this.bubbleBodyEl.scrollTop) || 0) + action.deltaY
          );
          this.handleBubbleScrollEvent();
        }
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
          !this.idleCute?.isActive() &&
          !this.dafeiyuWorking?.isActive() &&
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
          this.syncZoomCssVar(this.currentZoomPct);
          this.showZoomToast(this.currentZoomPct);
        }
        this.stage.resizeToViewport();
        this.updateBubbleOverflowState();
        this.syncBubbleBounds();
      };
      window.__syncZoomPct = (pct) => {
        if (typeof pct === "number" && Number.isFinite(pct)) {
          this.currentZoomPct = Math.round(pct);
          this.syncZoomCssVar(this.currentZoomPct);
        }
        this.syncBubbleBounds();
      };
      window.__macBubbleClickAt = (x, y) => this.handleBubbleClickAt(x, y);
      window.__macTapAt = (x, y) => {
        if (this.handleBubbleClickAt(x, y)) {
          return;
        }
        if (!this.stage.isReady) return;
        this.idleCute?.interrupt(180);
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
          this.activeConfirmMsg = null;
          this.confirmMinimized = false;
          this.dismissedConfirmKey = "";
          postToSwift({ type: "confirmDismissed", dismissed: false, key: "" });
          if (
            this.activeBotMsg?.kind === "confirm" ||
            this.activeBotMsg?.kind === "reply" ||
            this.bubbleKind === "status" ||
            this.bubbleKind === "confirm-pill"
          ) {
            this.hideBubble();
          }
          this.lastDisplayedBotMsgId = "";
          const next = this.realState || "idle";
          this.lastAppliedState = next;
          if (this.stage.isReady) this.enterStateBehavior(next);
          this.dafeiyuWorking?.tick();
          this.idleCute?.syncEligibility();
          return;
        }
        if (state === "playful" || state === "cute" || state === "roll") {
          this.demoState = null;
          this.clearThinkingTimers();
          this.director.clearScript();
          if (this.bubbleKind === "chatter" || this.bubbleKind === "lyric" || this.bubbleKind === "status") {
            this.hideBubble();
          }
          const mode = state === "roll" ? "roll" : state === "cute" ? "cute" : "auto";
          this.idleCute?.triggerNow(mode);
          this.dafeiyuWorking?.forceClear();
          return;
        }
        if (state === "confirm") {
          this.idleCute?.interrupt(180);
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
          const demoMsg = {
            id: `demo-confirm-${Date.now()}`,
            kind: "confirm",
            botName: botName || "小助手",
            text:
              text ||
              "v0.3.1 检查全部通过，请确认是否继续发布？点击右上角按钮前往 Orca 拍板。",
            requiresAttention: true,
            workspaceId: "",
            sessionId: "",
          };
          this.confirmMinimized = false;
          this.dismissedConfirmKey = "";
          this.activeConfirmMsg = demoMsg;
          this.showConversationBubble(demoMsg, 0);
          this.dafeiyuWorking?.tick();
          return;
        }
        if (state === "reply") {
          this.idleCute?.interrupt(180);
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
              text: text || DEFAULT_DEMO_REPLY_TEXT,
              requiresAttention: false,
              workspaceId: "",
              sessionId: "",
            },
            REPLY_DEFAULT_TTL_MS
          );
          this.dafeiyuWorking?.tick();
          return;
        }
        if (state === "working") {
          this.idleCute?.interrupt(180);
          this.demoState = "working";
          this.lastAppliedState = "working";
          if (this.stage.isReady) {
            this.enterStateBehavior("working");
          }
          return;
        }
        if (state === "sing") {
          this.idleCute?.interrupt(180);
          this.demoState = "sing";
          this.lastAppliedState = "thinking";
          if (this.stage.isReady) {
            this.enterStateBehavior("thinking", { forceWorking: true });
          }
          this.dafeiyuWorking?.tick();
          return;
        }
        this.idleCute?.interrupt(180);
        this.demoState = state;
        const eff = this.effectiveState();
        this.lastAppliedState = eff;
        if (this.stage.isReady) {
          this.enterStateBehavior(eff);
        }
        this.dafeiyuWorking?.tick();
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
        const body = this.bubbleBodyEl;
        const sh = visible && body ? Number(body.scrollHeight) || 0 : 0;
        const ch = visible && body ? Number(body.clientHeight) || 0 : 0;
        const st = visible && body ? Number(body.scrollTop) || 0 : 0;
        let bubbleRect = null;
        let bubbleOpenBtnRect = null;
        let bubbleCloseBtnRect = null;
        const roundRect = (el) => {
          if (!el || typeof el.getBoundingClientRect !== "function") return null;
          const r = el.getBoundingClientRect();
          if (!(r.width > 0 && r.height > 0)) return null;
          return {
            x: Math.round(r.left),
            y: Math.round(r.top),
            w: Math.round(r.width),
            h: Math.round(r.height),
          };
        };
        if (visible && this.bubbleInteractive) {
          bubbleRect = roundRect(this.bubbleEl);
          bubbleOpenBtnRect = roundRect(this.bubbleOpenBtnEl);
          bubbleCloseBtnRect = roundRect(this.bubbleCloseBtnEl);
        }
        const cuteStatus = this.idleCute?.getStatus?.() || {
          active: false,
          act: "",
          count: 0,
          rotationDeg: 0,
        };
        const workStatus = this.dafeiyuWorking?.getStatus?.() || {
          active: false,
          phase: "",
          frame: "",
          propsMounted: false,
        };
        return {
          modelId: this.currentModelId,
          modelLoaded: this.modelLoaded,
          webglActive: this.isActive,
          webglErrorCount: this.webglErrorCount,
          effectiveState: this.effectiveState(),
          activeWorkerCount: this.activeWorkerCount,
          needsConfirm: Boolean(this.needsConfirm || this.effectiveState() === "waiting"),
          needsYouCount: this.needsYouCount,
          confirmMinimized: this.confirmMinimized,
          confirmKey: this.activeConfirmMsg?.id || "",
          zoomPct: this.currentZoomPct,
          targetMode: this.targetMode,
          pinnedBotName: this.pinnedBotName,
          bubbleVisible: visible,
          bubbleText: visible ? (this.bubbleEl.textContent || "") : "",
          bubbleKind: visible ? this.bubbleKind : "",
          bubbleScrollHeight: Math.round(sh),
          bubbleClientHeight: Math.round(ch),
          bubbleScrollTop: Math.round(st),
          bubbleHasOverflow: this.bubbleEl.classList.contains("has-overflow"),
          bubbleAutoHidePaused: this.bubbleAutoHidePaused,
          bubbleHovered: this.bubbleHovered,
          bubbleRect,
          bubbleOpenBtnRect,
          bubbleCloseBtnRect,
          idleCuteActive: Boolean(cuteStatus.active),
          idleCuteAct: cuteStatus.act || "",
          idleCuteCount: cuteStatus.count || 0,
          modelRotationDeg: cuteStatus.rotationDeg || 0,
          workingAnimActive: Boolean(workStatus.active),
          workingPhase: workStatus.phase || "",
          workingFrame: workStatus.frame || "",
          workingPropsMounted: Boolean(workStatus.propsMounted),
        };
      };
    }

    boot() {
      this.bindWindowHooks();
      this.bubbleEl.addEventListener?.("mouseenter", () => {
        window.__setBubbleHovered?.(true);
      });
      this.bubbleEl.addEventListener?.("mouseleave", () => {
        window.__setBubbleHovered?.(false);
      });
      this.bubbleEl.addEventListener?.("transitionend", () => {
        if (this.bubbleInteractive) this.syncBubbleBounds();
      });
      this.bubbleEl.addEventListener?.("click", (e) => {
        if (this.bubbleKind === "confirm-pill") {
          e?.stopPropagation?.();
          this.expandConfirmBubble();
        }
      });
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
            this.idleCute?.tick();
            this.dafeiyuWorking?.tick();
            if (this.bubbleKind === "status" && this.effectiveState() === "working") {
              const wb = this.dafeiyuWorking?.getSpriteScreenBounds?.();
              if (wb && Number.isFinite(wb.top)) {
                const desiredTop = Math.max(14, Math.round(wb.top - 36));
                const curTop = parseInt(this.bubbleEl.style.top, 10);
                if (!Number.isFinite(curTop) || Math.abs(curTop - desiredTop) > 2) {
                  this.bubbleEl.style.top = `${desiredTop}px`;
                }
              }
            }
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
            bottomPadding: 12,
            fitWidthRatio: 0.68,
            fitHeightRatio: 0.53,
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

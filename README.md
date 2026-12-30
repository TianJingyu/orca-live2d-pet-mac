# Orca Live2D Pet for macOS (`orca-live2d-pet-mac`)

**[简体中文](#简体中文) · [English](#english)**

**专为 macOS（Apple Silicon / Intel）打造的原生透明桌面悬浮窗 + Orca 右侧栏三模式 Live2D 看板娘插件（全桌面常驻 / 仅跟随 Orca / 侧栏一键切换 · 指定跟随 Bot · 确认弹窗与回复气泡）· Native macOS transparent floating desktop & Orca sidebar Live2D companion.**

### v0.3.1 透明四帧干饭敲电脑 · 空闲打滚卖萌 · 放大可滚动气泡 · Needs you 驻留实测 · Live v0.3.1 Highlights

| 大肥鱼 `ds-h-v3` 四帧透明干饭 ↔ 敲电脑 | 空闲 360° 打滚撒娇 · 零气泡 | 放大可滚动多段对话气泡 |
| :---: | :---: | :---: |
| ![MIT 4-frame transparent working sprites for 大肥鱼 ds-h-v3 eating rice and typing on laptop](assets/screenshots/mac-v031-dafeiyu-working-sprites.png) | ![macOS transparent floating Live2D 大肥鱼 ds-h-v3 doing a 360-degree idle roll with zero speech bubbles](assets/screenshots/mac-v031-idle-cute.png) | ![Enlarged scrollable multi-paragraph reply bubble with dedicated header buttons on macOS](assets/screenshots/mac-v031-scroll-bubble.png) |
| MIT 开源 `keleus/deepseek-pet` · 5.4s 循环 · 嘴角饭粒 | `idle` 每 10–18s 轮换 · 安全内缩不裁切 · 180ms 归零 | 1500 字保留换行/`• ` 列表 · 滚轮直滚 · 悬停暂停 |

### v0.3.0 macOS 原生透明桌面悬浮实测 · Live macOS Floating Desktop Screenshots

| 大肥鱼 `ds-h-v3` + Bot 回复气泡 | 大肥鱼 `ds-h-v3` + 需要确认气泡 | Gemini `gemini-little` 热切换 |
| :---: | :---: | :---: |
| ![macOS transparent floating Live2D 大肥鱼 ds-h-v3 with Bot reply bubble](assets/screenshots/mac-desktop-dafeiyu.png) | ![macOS transparent floating Live2D 大肥鱼 ds-h-v3 with amber confirmation bubble](assets/screenshots/mac-desktop-confirm.png) | ![macOS transparent floating Live2D Gemini cat-ears model](assets/screenshots/mac-desktop-gemini.png) |
| 纯透明 `NSPanel` · 像素级穿透 · `💬 小助手 回复` | `desktop-orca` 下遇待确认自动现身 · 可点击前往 Orca | 热切换 0 WebGL 报错 · 零黑边/白框 |

### v0.2.0 macOS 真机右侧栏实测 · Live macOS Sidebar Screenshots

| 大肥鱼 `ds-h-v3`（思考状态 + `?` 气泡） | Gemini 紫发猫耳与星星 `gemini-little` |
| :---: | :---: |
| ![Orca macOS right sidebar rendering 大肥鱼 ds-h-v3 in thinking state](assets/screenshots/mac-sidebar-dafeiyu.png) | ![Orca macOS right sidebar rendering Gemini cat-ears Live2D model](assets/screenshots/mac-sidebar-gemini.png) |
| Mac Studio · Retina 874×1236 · 离线沙箱 RPC 代理渲染 | Mac Studio · Retina 874×1236 · 零外网热切换渲染 |

[![Live2D Pet Demo: thinking, working, waiting, done, and touch interactions](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.gif)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.mp4)

> 本仓（[`TianJingyu/orca-live2d-pet-mac`](https://github.com/TianJingyu/orca-live2d-pet-mac)）基于 MIT 开源项目 [`HorizonZoot/orca-live2d-pet`](https://github.com/HorizonZoot/orca-live2d-pet) Fork 适配而来，上游设计、台词人设、演示图与社区模型发布源致谢 [`MurasameCyan/ccgui-plugin-live2d-pets`](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets)。
> **本仓库绝不打包任何第三方 Live2D 模型二进制文件，也不提交任何预编译可执行文件 / `.app` / `.dSYM`**——模型由可信 Node Worker 按需缓存到本机用户目录；macOS 透明悬浮壳优先由本机 `/usr/bin/swiftc` 零依赖编译到用户插件数据目录。

---

<a id="简体中文"></a>
## 简体中文

### 一、v0.3.0–v0.3.2 核心能力：三模式一键切换 + Bot 跟随与气泡互动

| 显示模式 | `displayMode` | 适用场景与行为 | GPU / 进程策略 |
| --- | --- | --- | --- |
| **全桌面常驻悬浮** | `desktop-all` | 跨所有 macOS App 与全屏 Space 常驻悬浮（`NSPanel` + `canJoinAllSpaces`），不占 Dock、不进 Cmd+Tab | 侧栏自动暂停 WebGL，改显控制卡；**单一活跃 WebGL 上下文** |
| **仅跟随 Orca 悬浮** | `desktop-orca` | 监听前台应用切换：Orca 在前台时显示，切走后自动隐藏并暂停渲染（~0% GPU）；**遇「需要确认」自动现身提醒** | 侧栏自动暂停 WebGL，切走 Orca 时悬浮窗亦暂停 WebGL |
| **Orca 右侧栏面板** | `sidebar`（默认） | 无需任何原生外壳，直接在 Orca 原生右侧栏零外网沙箱内高清渲染（兼容 Apple Silicon / Intel / Windows / Linux） | 彻底退出悬浮壳进程（**0 孤儿进程**），恢复侧栏渲染 |

> 任意入口均可一键切换模式与重置位置：**Orca 底部状态栏**、**侧栏控制卡/抽屉**、**命令面板**、**桌面原生右键 `NSMenu`**。

#### v0.3.2 补丁修复
- **修复 macOS `WKWebView` 气泡 Y 坐标二次翻转**：`PetWebView.cssPoint(from:)` 适配 `isFlipped == true`，修正气泡顶栏按钮点按失效、滚轮误判与四分区点触上下颠倒。
- **无焦点悬浮面板首次点击防吞**：在保留 `.bubble-body` 选词与原生滚动的同时，新增 `onBubbleClick` → `__macBubbleClickAt` 兜底与 250ms 幂等去重，确保「前往 Orca ↗」与「×」首次点击必达且不双触发（`×` 按钮略增至 `22×22`）。
- **修复 macOS 14+ 跨应用「前往 Orca ↗」激活**：改用 `unhide()` + `NSWorkspace.shared.openApplication(at:configuration:)` 置顶 Orca，携带会话 ID 时额外联动公开 CLI `orca bot chats open --focus`（零新增权限）。
- **修复异步 `hit` 竞态与关闭气泡回弹**：光标在气泡内时禁止过期 `hit: false` 恢复穿透，补充 `220ms` / `transitionend` 时机同步 `bubbleBounds`，并新增 `dismissedReplyIds` + `replyDismissed` 防止关闭回复气泡后在后续轮询回弹。

#### v0.3.1 新增特性一览
- **MIT 手绘四帧透明 `ds-h-v3` 干饭敲电脑 `working` 动画**：通过公开只读 CLI `orca bot work list --bot <name> --json` 识别所跟随 Bot 名下的活跃子 worker，独立进入 `working`（`工作中`）状态（状态胶囊 `小助手 · 工作中…`）；在 `<canvas id="work-stage">` 上播放 `5.4s` 循环（`eat-1` 举高冒尖白米饭山 / `eat-2` 抱鲸鱼碗干饭+嘴角 3 粒白米饭 ↔ `code-1`/`code-2` 每 `155ms` 高速交替敲键盘+嘴角保留 2 粒饭粒），与站立 Live2D `#stage` 平滑交叉淡入淡出彻底消除双身/四手，保持透明像素级鼠标穿透。素材致谢 MIT 开源 [`keleus/deepseek-pet`](https://github.com/keleus/deepseek-pet)，并支持零改代码直接替换 `web/assets/dafeiyu-work/` 下 4 个 `.webp` 文件。
- **空闲态打滚撒娇 & 卖萌互动（零自言自语）**：仅在 `state === 'idle'` 且页面可见、未拖拽、右键菜单关闭时每 `10–18s` 随机轮换 360° 中心锚定翻滚 / 左右晃滚与真实模型可爱表情/动作微编排；全程严格零气泡，翻滚时安全内缩防裁切发饰/皇冠/尾巴，拖拽/点触/新状态抵达时约 `180ms` 平滑归零。桌面右键 `NSMenu` 与侧栏控制卡均提供 `✨ 卖萌 / 打滚` 一键触发。
- **放大可滚动多段对话气泡**：回复清洗上限放宽至 **`1500` 字符**，完整保留段落空行与 `• ` 列表换行（继续剥离 Markdown/`::orca-visual` 并严格过滤 `NO_REPLY`/`HEARTBEAT_OK`）；拆分为固定紧凑顶栏（来源标题 + 独立 `前往 Orca ↗` + `×` 关闭）与可滚动 `.bubble-body`，支持鼠标滚轮/触控板直滚、溢出底部渐变提示、悬停或滚动自动暂停消失（移开约 `5s` 恢复，默认 `28s` TTL），正文点击不误触窗口拖拽或误跳 Orca。
- **Bot `Needs you` 持续停留「需要我」（`waiting`）状态**：通过公开只读 CLI `orca bot item list --bot <name> --status needs-you --json`（**零新增权限**）轮询活跃待选事项，自动过滤 `closedAt` 与未到期 `snoozedUntil`，绝不在用户可见文本中暴露 raw UID / hash；`needsYouCount > 0` 时稳居最高优先级 `waiting > error > thinking > working > done > idle`（压制卖萌打滚与干饭敲电脑，多项自动标注 `（共 N 项待确认）`）。点击 `×` 仅收起为**可点击的紧凑琥珀色状态胶囊**（`小助手 · 需要你确认…`），同时桌宠仍牢牢停留在 `waiting`；同一未变更确认键绝不重复自动弹窗，`desktop-orca` 下手动收起后不再打扰，新确认键抵达自动展开，`needsYouCount === 0` 立即恢复真实状态。

#### 基础特性一览（v0.3.0）
- **纯 Swift 原生透明悬浮壳（`shell-macos/`）**：仅依赖苹果系统自带 `AppKit` / `WebKit` / `CoreGraphics` / `Foundation`——**零第三方依赖、零 Electron、零本地 HTTP 端口**。
- **自定义离线协议（`orca-pet://local/`）**：`WKURLSchemeHandler` 直接从磁盘安全提供 `web/` 资源与用户缓存模型，严格 canonical 路径包含校验与符号链接拦截。
- **智能像素级鼠标穿透（零辅助功能授权弹窗）**：基于 `NSEvent.mouseLocation`（~35ms 节流，无需系统辅助功能/输入监控权限）配合 1×1 `gl.readPixels` 实时像素 alpha 探测——透明区域 100% 穿透至桌面或下方 App，实心角色区域与可点击对话气泡精准拦截点击/拖拽。
- **指定跟随某个 Bot（`🤖 指定跟随 Bot`）**：通过 `orca bot list --json` 与 `orca agent list --json` 自动发现本机 Orca Bot（无需新增插件权限），支持从侧栏或桌面右键菜单指定跟随某个 Bot，实时镜像其工作动态（`idle` / `thinking` / `working` / `waiting` / `done` / `error`）。
- **需要确认自动现身 + 琥珀色会话气泡**：跟随目标进入 `waiting` / `permission` 状态时，即使 `desktop-orca` 处于隐藏态也会**自动现身**并弹出常驻琥珀色会话气泡（`需要确认 · <Bot>` + `点击前往 Orca 确认 →`），点击气泡直接唤起 Orca。
- **Bot 回复消息气泡**：自动清洗 Markdown 语法（链接、加粗、代码标记）并在角色头顶对话气泡中呈现 Bot 最新回复（`💬 <Bot> 回复`，12s 自动收起，可点击唤起 Orca）。
- **桌面交互体验**：实心区域拖拽（移动 > 5px 自动抑制点触误触）、多显示器边界裁剪与坐标持久化、`Cmd/Ctrl + 滚轮` 或预设档位（`75% / 100% / 125% / 150%`）围绕底部中心锚点缩放、完整复用 4 部位点触反应 + 6 套人设 + `ds-h-v3` 思考入唱与同步歌词。
- **原生 macOS 右键 `NSMenu`**：显示模式切换、跟随目标（工作区 / 指定 Bot）、全部模型切换（含缓存状态勾标）、6 套人设、缩放档位、重置位置到右下角、演示状态触发（`thinking` / `working` / `waiting` / `done` / `confirm` / `reply` / `clear`）、切回侧栏/退出悬浮。
- **零孤儿进程生命周期**：Worker 与 Swift 壳通过 stdin/stdout NDJSON 双向通信，传入 `--parent-pid` 并同时监听 `DispatchSource.makeProcessSource`、stdin EOF 与 `SIGTERM`，退出/热重载 < 200ms 内干净回收。

### 二、快速安装与启用（macOS）

#### 方式 A：通过 CLI 一键安装（推荐）
```sh
orca plugin install TianJingyu/orca-live2d-pet-mac
```
Orca 会展示插件请求的最小权限清单与审批指纹（`trusted-worker` + `agent:read`、`workspace:read`、`settings:own`、`storage:own`，**v0.3.0–v0.3.2 零新增权限**），确认无误后加上 `--approve <fingerprint>` 启用即可。

#### 方式 B：本地开发加载
```sh
git clone https://github.com/TianJingyu/orca-live2d-pet-mac.git
cd orca-live2d-pet-mac
orca plugin dev load .
```

#### 使用与构建说明
- 默认以免外壳的 **Orca 右侧栏（`sidebar`）** 启动；点击底部状态栏 **`Live2D`**（或命令 `mode-desktop-all` / `mode-desktop-orca` / `mode-sidebar`）即可一键切换三模式；
- **本机 `swiftc` 零依赖构建**：首次切到桌面悬浮模式时，插件会自动调用 `shell-macos/build.sh` 编译到 `~/Library/Application Support/orca/plugin-data/live2d-pet/bin/orca-live2d-pet-macos`，并写入 `.sha256` 源码树摘要 stamp；源码未变更时直接秒启复用。也可手动预编译或强刷：
  ```sh
  bash shell-macos/build.sh          # 按源码 SHA-256 增量构建
  bash shell-macos/build.sh --force  # 强制重编
  ```
- **无 `swiftc` 的终端用户分发预留**：仓库内置 `.github/workflows/release-macos-shell.yml`，推送 `v*` 标签时在 `macos-14` 构建 `arm64 + x86_64` Universal 二进制并生成 `SHA256SUMS.txt` 附到 GitHub Release；Node worker 已预留 fail-closed HTTPS + 固定 SHA-256 下载兜底路径（摘要未固定时拒绝执行下载文件并提示安装 Command Line Tools）。
- 国内网络拉取模型较慢时，可在 **Settings → Plugins → Live2D Pet** 配置可选的「GitHub HTTPS 下载镜像前缀」（如 `https://cdn.gh-proxy.com/`），仍强制 HTTPS 与源码硬编码 SHA-256 校验。

### 三、模型库（侧栏与桌面悬浮共用本机离线缓存）

| 模型 ID | 角色说明 | 来源与校验 |
| --- | --- | --- |
| `ds-h-v3` | **大肥鱼 ds-h-v3**（~34.1 MB，支持 `Working` 唱歌循环与同步歌词） | 上游 Release · 硬编码 SHA-256 |
| `gemini-little` | **Gemini · 紫发猫耳与星星**（~9.7 MB） | 上游 Release · 硬编码 SHA-256 |
| `claude-little` | **Claude · 橙发读书**（~6.9 MB） | 上游 Release · 硬编码 SHA-256 |
| `gpt-little` | **GPT · 白发龙角与云朵**（~15.3 MB） | 上游 Release · 硬编码 SHA-256 |
| `hiyori` / `haru` / `mao` / `mark` / `natori` | **5 款 Live2D 官方示例** | Worker 经 jsDelivr / GitHub raw 缓存到本地离线目录 |
| `custom` | **自定义模型**（本地 `.model3.json` / 模型目录 / `https://` 地址） | 本机目录只读白名单校验 / HTTPS Worker 缓存 |

### 四、macOS 缓存目录与彻底卸载清理

```text
~/Library/Application Support/orca/plugin-data/live2d-pet/
├── bin/orca-live2d-pet-macos        # 本机编译的原生透明悬浮壳（+ .sha256 stamp）
├── models/                          # 全部离线缓存模型目录
└── runtime/                         # 运行期状态文件（不含密钥）
```

卸载插件后彻底清理：
```sh
rm -rf "$HOME/Library/Application Support/orca/plugin-data/live2d-pet"
```

### 五、安全设计（Fail-Closed）

1. **零新增最小权限**：与 v0.2.0 完全一致（`trusted-worker`、`agent:read`、`workspace:read`、`settings:own`、`storage:own`），不申请 `workspace:write`、`terminal:send`、`terminal:read`、`history:read`。
2. **零本地监听端口 & 零外网面板/悬浮页**：侧栏 HTML Panel 经 `model.readAsset` 分片 RPC 离线加载；macOS 悬浮页经 `WKURLSchemeHandler`（`orca-pet://local/`）与严格离线 CSP 加载，拒绝一切外部导航。
3. **双端 canonical 路径包含校验**：Node `model-asset-server.ts` 与 Swift `PathSecurity` 均拦截 `..`、单/双重百分号编码穿越（`%2e%2e` / `%252e%252e`）、绝对路径、盘符/冒号、查询符、空字节、非白名单扩展名及符号链接逃逸。
4. **纯 Node 安全 ZIP 解压**：预检 Central Directory，拒绝 ZIP64、加密包、非 STORE/DEFLATE、符号链接与解压炸弹，逐文件校验 CRC-32 与尺寸。
5. **HTTPS-Only + 硬编码 SHA-256**：全部下载（含重定向与镜像前缀）强制 `https://`；预编译悬浮壳兜底与 4 套社区模型均强制 fail-closed SHA-256 校验。
6. **无辅助功能权限弹窗**：使用 `NSEvent.mouseLocation` + 实时像素 alpha 探测实现智能鼠标穿透，零 Accessibility / Input Monitoring 授权需求。

### 六、本地开发与验证（macOS）

```sh
git clone https://github.com/TianJingyu/orca-live2d-pet-mac.git
cd orca-live2d-pet-mac
bash shell-macos/build.sh --force
npm install
orca plugin types .
npx tsc --noEmit
rm -rf node_modules  # orca plugin inspect / dev load 禁止插件目录内出现 node_modules/.bin 软链
orca plugin test .
orca plugin validate .
orca plugin check .
orca plugin inspect .
```

> **Windows 悬浮窗兼容说明**：Windows 10/11 默认使用免外壳的 `sidebar` 模式；如仍需使用上游透明桌面悬浮窗，可在设置中将 `displayMode` 改为 `overlay`，并参考 `shell/` 目录及 `Live2D Pet: Build macOS Shell / Repair Windows Overlay Shell` 命令。

---

<a id="english"></a>
## English

This repository ([`TianJingyu/orca-live2d-pet-mac`](https://github.com/TianJingyu/orca-live2d-pet-mac)) is a **macOS-first native transparent floating desktop & Orca right-sidebar Live2D companion** forked from MIT-licensed [`HorizonZoot/orca-live2d-pet`](https://github.com/HorizonZoot/orca-live2d-pet), adapted from [`MurasameCyan/ccgui-plugin-live2d-pets`](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets).

### Three Seamless Display Modes (Single Active WebGL Context)
| Mode | `displayMode` | Behavior | GPU / Process Rule |
| --- | --- | --- | --- |
| **Desktop All Spaces** | `desktop-all` | Floating transparent `NSPanel` across all macOS Apps & full-screen Spaces (no Dock icon, no Cmd+Tab) | Sidebar pauses its WebGL & shows a control card |
| **Follow Orca Only** | `desktop-orca` | Shows when Orca is frontmost; hides & pauses WebGL (~0% GPU) when unfocused; **auto-reveals on confirmation prompts** | Sidebar pauses its WebGL; shell pauses WebGL when hidden |
| **Orca Right Sidebar** | `sidebar` (default) | Zero-binary native Orca right-sidebar HTML panel (Apple Silicon, Intel, Windows, Linux) | macOS shell exits cleanly (**0 orphan processes**) |

### v0.3.2 Patch Fixes
- **Fixed macOS `WKWebView` Y-Coordinate Double-Flip**: Updated `PetWebView.cssPoint(from:)` to respect `isFlipped == true`, restoring top-header bubble button clicks, wheel hit-testing, and accurate 4-zone tap mapping.
- **Non-Activating Panel First-Click Reliability**: Added an `onBubbleClick` → `__macBubbleClickAt` fallback with 250ms idempotent deduplication while preserving native `.bubble-body` selection and scrolling, and enlarged the `×` button slightly to `22×22`.
- **Fixed macOS 14+ Cross-App `Open Orca ↗` Activation**: Switched from cooperative `activate()` to `unhide()` + `NSWorkspace.shared.openApplication(at:configuration:)` and optionally invokes `orca bot chats open --focus` when a bot session ID is present (zero new permissions).
- **Fixed Async `hit` Race & Reply Bounce-Back**: Guarded bubble bounds against stale `hit: false` mouse-through updates, synced `bubbleBounds` at `220ms` and `transitionend`, and added `dismissedReplyIds` + `replyDismissed` IPC so closed replies stay dismissed across polls.

### v0.3.1 Highlights
- **MIT Hand-Drawn 4-Frame `ds-h-v3` Working Sprites**: Detects active sub-workers via the documented read-only CLI `orca bot work list --bot <name> --json` to enter a distinct `working` state (`小助手 · 工作中…`). Cross-fades the standing Live2D canvas to `<canvas id="work-stage">` playing a 5.4s loop (`eat-1` lifted towering rice mountain / `eat-2` eating with rice grains at the mouth corner ↔ `code-1`/`code-2` alternating keyboard strokes every 155ms) with pixel-accurate click-through. Art adapted from MIT-licensed [`keleus/deepseek-pet`](https://github.com/keleus/deepseek-pet) and drop-in replaceable via the 4 `.webp` files in `web/assets/dafeiyu-work/`.
- **Idle Cute & Playful Roll (Zero Self-Talk)**: Schedules random 10–18s rotations only when `idle`, visible, not dragging, and with the menu closed — alternating center-anchored 360° / rocking rolls (safely scaled inward to avoid clipping) and real model cute micro-motions. Strictly zero speech bubbles; smoothly recovers to neutral within ~180ms on drag, tap, or new state. One-click trigger via `NSMenu` and sidebar card.
- **Enlarged Scrollable Reply Bubble**: Raises `cleanBotReplyForBubble` limit to **1,500 chars**, preserving paragraph breaks and `• ` bullets while stripping Markdown/`::orca-visual` and filtering `NO_REPLY`/`HEARTBEAT_OK`. Features a compact fixed header (`前往 Orca ↗` + `×`), native wheel/trackpad scrolling inside `.bubble-body`, overflow fade hint, hover/scroll auto-hide pause (resumes ~5s after leaving, 28s default TTL), and click isolation so interacting with the body never drags or misfires Orca.
- **Persistent `waiting` State on Bot `Needs you` Items**: Polls active items via read-only `orca bot item list --bot <name> --status needs-you --json` (**zero new permissions**), filters `closedAt` and future `snoozedUntil`, and never renders raw UIDs/hashes. Holds top priority (`waiting > error > thinking > working > done > idle`) until `needsYouCount === 0`. Clicking `×` minimizes the amber card into a clickable compact amber pill while keeping `waiting` active without re-popping the same unchanged key (and stops nagging in `desktop-orca` when unfocused); new confirmation keys auto-expand.

### v0.3.0 Highlights
- **Pure Swift macOS Shell (`shell-macos/`)**: Built with `AppKit`, `WebKit`, `CoreGraphics`, and `Foundation` only — **zero third-party deps, zero Electron, zero localhost port**.
- **Offline `WKURLSchemeHandler` (`orca-pet://local/`)**: Serves plugin `web/` assets and locally cached models straight from disk with strict canonical path containment and symlink refusal.
- **Smart Pixel Click-Through (Zero Accessibility Prompt)**: Polls `NSEvent.mouseLocation` (~35ms) and runs throttled 1×1 `gl.readPixels` alpha hit-testing so transparent regions pass clicks straight through while character pixels and interactive conversation bubbles catch clicks/drags.
- **Follow Specific Bot + Conversation Bubbles**: Discovers local Orca Bots via `orca bot list --json` & `orca agent list --json` (zero extra capabilities), tracks live status, auto-reveals with a glowing amber confirmation bubble (`点击前往 Orca 确认 →`), and renders markdown-cleaned Bot replies inside the pet's speech bubble.
- **Native macOS `NSMenu` & Desktop Interactions**: Drag positioning (multi-monitor clamped, persisted), `Cmd/Ctrl + Scroll` & preset zoom (`75% / 100% / 125% / 150%`) anchored at bottom-center, 4-zone touch reactions, 6 personas, `ds-h-v3` singing loop + synced lyrics, and demo triggers (`thinking` / `working` / `waiting` / `done` / `confirm` / `reply` / `clear`).
- **Zero-Orphan Lifecycle**: Bidirectional stdin/stdout NDJSON IPC with `--parent-pid`, `DispatchSource.makeProcessSource`, stdin EOF, and `SIGTERM` teardown (< 200ms).

### Build & Distribution
- **Local `swiftc` Build**: `shell-macos/build.sh` compiles directly to `~/Library/Application Support/orca/plugin-data/live2d-pet/bin/orca-live2d-pet-macos` with a deterministic SHA-256 source-tree stamp.
- **GitHub Actions Universal Release**: `.github/workflows/release-macos-shell.yml` builds a universal `arm64 + x86_64` binary on `macos-14` with `SHA256SUMS.txt` on `v*` tags; the Node worker reserves a fail-closed HTTPS + pinned SHA-256 fallback downloader for Macs without `swiftc`.
- **Zero New Permissions**: Exact same minimal capabilities as v0.2.0 (`trusted-worker`, `agent:read`, `workspace:read`, `settings:own`, `storage:own`).

### Local Development
```sh
git clone https://github.com/TianJingyu/orca-live2d-pet-mac.git
cd orca-live2d-pet-mac
bash shell-macos/build.sh --force
npm install
orca plugin types .
npx tsc --noEmit
rm -rf node_modules  # orca plugin inspect / dev load rejects symlinks in node_modules/.bin
orca plugin test .
orca plugin validate .
orca plugin check .
orca plugin inspect .
```

## Credits & Licenses · 致谢与开源许可

- **Upstream Orca Plugin**: [`HorizonZoot/orca-live2d-pet`](https://github.com/HorizonZoot/orca-live2d-pet) (MIT License)
- **Original Live2D Companion & Assets**: [`MurasameCyan/ccgui-plugin-live2d-pets`](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets) (MIT License)
- **Working Sprite Artwork (`web/assets/dafeiyu-work/`)**: [`keleus/deepseek-pet`](https://github.com/keleus/deepseek-pet) (MIT License)
- **Plugin, Panel & Shell Source**: [MIT License](LICENSE)
- **Third-Party Runtimes & Models**: See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and `web/vendor/*.LICENSE*`.

# Orca Live2D Pet for macOS (`orca-live2d-pet-mac`)

**[简体中文](#简体中文) · [English](#english)**

**专为 macOS（Apple Silicon / Intel）打造的原生透明桌面悬浮窗 + Orca 右侧栏三模式 Live2D 看板娘插件（全桌面常驻 / 仅跟随 Orca / 侧栏一键切换 · 指定跟随 Bot · 确认弹窗与回复气泡）· Native macOS transparent floating desktop & Orca sidebar Live2D companion.**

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

### 一、v0.3.0 核心能力：三模式一键切换 + Bot 跟随与气泡互动

| 显示模式 | `displayMode` | 适用场景与行为 | GPU / 进程策略 |
| --- | --- | --- | --- |
| **全桌面常驻悬浮** | `desktop-all` | 跨所有 macOS App 与全屏 Space 常驻悬浮（`NSPanel` + `canJoinAllSpaces`），不占 Dock、不进 Cmd+Tab | 侧栏自动暂停 WebGL，改显控制卡；**单一活跃 WebGL 上下文** |
| **仅跟随 Orca 悬浮** | `desktop-orca` | 监听前台应用切换：Orca 在前台时显示，切走后自动隐藏并暂停渲染（~0% GPU）；**遇「需要确认」自动现身提醒** | 侧栏自动暂停 WebGL，切走 Orca 时悬浮窗亦暂停 WebGL |
| **Orca 右侧栏面板** | `sidebar`（默认） | 无需任何原生外壳，直接在 Orca 原生右侧栏零外网沙箱内高清渲染（兼容 Apple Silicon / Intel / Windows / Linux） | 彻底退出悬浮壳进程（**0 孤儿进程**），恢复侧栏渲染 |

> 任意入口均可一键切换模式与重置位置：**Orca 底部状态栏**、**侧栏控制卡/抽屉**、**命令面板**、**桌面原生右键 `NSMenu`**。

#### 新增特性一览（v0.3.0）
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
Orca 会展示插件请求的最小权限清单与审批指纹（`trusted-worker` + `agent:read`、`workspace:read`、`settings:own`、`storage:own`，**v0.3.0 零新增权限**），确认无误后加上 `--approve <fingerprint>` 启用即可。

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
- **Plugin, Panel & Shell Source**: [MIT License](LICENSE)
- **Third-Party Runtimes & Models**: See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and `web/vendor/*.LICENSE*`.

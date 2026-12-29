# Orca Live2D Pet for macOS (`orca-live2d-pet-mac`)

**[简体中文](#简体中文) · [English](#english)**

**专为 macOS（Apple Silicon / Intel）打造的 Orca 原生右侧栏 Live2D 看板娘插件 · 免下载 `.exe` / `.app` 外壳，零外网沙箱离线渲染 · Native Orca right-sidebar Live2D companion for macOS (zero native shell required).**

### macOS 真机右侧栏实测效果 · Live macOS Sidebar Screenshots

| 大肥鱼 `ds-h-v3`（思考状态 + `?` 气泡） | Gemini 紫发猫耳与星星 `gemini-little` |
| :---: | :---: |
| ![Orca macOS right sidebar rendering 大肥鱼 ds-h-v3 in thinking state](assets/screenshots/mac-sidebar-dafeiyu.png) | ![Orca macOS right sidebar rendering Gemini cat-ears Live2D model](assets/screenshots/mac-sidebar-gemini.png) |
| Mac Studio · Retina 874×1236 · 离线沙箱 RPC 代理渲染 | Mac Studio · Retina 874×1236 · 零外网热切换渲染 |

[![Live2D Pet Demo: thinking, working, waiting, done, and touch interactions](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.gif)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.mp4)

> 本仓（[`TianJingyu/orca-live2d-pet-mac`](https://github.com/TianJingyu/orca-live2d-pet-mac)）基于 MIT 开源项目 [`HorizonZoot/orca-live2d-pet`](https://github.com/HorizonZoot/orca-live2d-pet) Fork 适配而来，上游设计、台词人设、演示图与社区模型发布源致谢 [`MurasameCyan/ccgui-plugin-live2d-pets`](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets)。
> **本仓库绝不打包任何第三方 Live2D 模型二进制文件**——全部模型均在你选中后经可信 Node Worker 安全下载并缓存到本机用户目录，右侧栏 HTML Panel 沙箱内保持 100% 零外网请求。

---

<a id="简体中文"></a>
## 简体中文

### 一、为什么做这个 Mac 版 Fork？

上游 [`HorizonZoot/orca-live2d-pet`](https://github.com/HorizonZoot/orca-live2d-pet) 默认面向 Windows 桌面透明悬浮窗外壳（`orca-live2d-pet-shell.exe`）。在 macOS 上无需也无法运行 Windows `.exe`，因此本仓将核心运行形态升级为 **Orca 原生右侧栏 HTML Panel**：

- **零原生外壳依赖**：不下载 `.exe`，不编译 `.app`，开箱适配 **Apple Silicon（M1/M2/M3/M4）与 Intel Mac**（同时也兼容 Windows / Linux 的 Orca 侧栏模式）。
- **零外网沙箱渲染**：遵守 Orca HTML Panel 沙箱规则（禁止面板直连外网）。所有模型资产（`.model3.json` / `.moc3` / `.png` / `.motion3.json` / `.physics3.json` / `.exp3.json`）均由 **Node `trusted-worker`** 缓存到本机，再经 **分片 RPC 代理（512 KiB/片）** 注入沙箱内的 PixiJS + Live2D 运行时，支持 Retina 高清渲染。
- **保留上游全部能力与兼容**：完整支持 **大肥鱼 `ds-h-v3` 思考入唱与同步歌词**、**Gemini / Claude / GPT** 社区角色、**5 款官方示例**、**自定义本地 `.model3.json`**、**6 套性格人设** 与 **会话锁定**；上游 Windows 透明悬浮窗代码（`shell/`、`web/index.html`、`displayMode: "overlay"`）完整保留。

### 二、快速安装与启用（macOS）

#### 方式 A：通过 CLI 一键安装（推荐）
```sh
orca plugin install TianJingyu/orca-live2d-pet-mac
```
Orca 会展示插件请求的最小权限清单与审批指纹（`agent:read`、`workspace:read`、`settings:own`、`storage:own`），确认无误后按提示加上 `--approve <fingerprint>` 启用即可。

#### 方式 B：在 Orca 界面安装
1. 打开 Orca **Settings → Plugins**；
2. 安装仓库 `TianJingyu/orca-live2d-pet-mac`（或通过本地开发模式加载你克隆的目录）；
3. 核对并批准插件权限（不申请 `workspace:write`、不申请终端写入/读取权限）。

#### 开始使用
- 点击 Orca **底部状态栏的 `Live2D` 图标**（或在命令面板执行 `Live2D Pet: Open / Toggle Right Sidebar Panel`）即可展开/收起右侧栏看板娘；
- 首次选中某个模型时，侧栏内会直接展示下载进度条与校验状态，缓存完成后自动渲染并支持离线使用；
- 国内网络拉取 GitHub Release 较慢时，可在 **Settings → Plugins → Live2D Pet** 中填写可选的「GitHub HTTPS 下载镜像前缀」（例如实测高速可用的 `https://cdn.gh-proxy.com/`，备选 `https://hk.gh-proxy.org/`），**仍严格强制 HTTPS 与源码硬编码 SHA-256 校验**。

### 三、模型库（全部支持侧栏离线缓存）

| 模型 ID | 角色说明 | 来源与校验 |
| --- | --- | --- |
| `ds-h-v3` | **大肥鱼 ds-h-v3**（~34.1 MB，支持 `Working` 唱歌循环与同步歌词） | 上游 Release · 硬编码 SHA-256 |
| `gemini-little` | **Gemini · 紫发猫耳与星星**（~9.7 MB） | 上游 Release · 硬编码 SHA-256 |
| `claude-little` | **Claude · 橙发读书**（~6.9 MB） | 上游 Release · 硬编码 SHA-256 |
| `gpt-little` | **GPT · 白发龙角与云朵**（~15.3 MB） | 上游 Release · 硬编码 SHA-256 |
| `hiyori` / `haru` / `mao` / `mark` / `natori` | **5 款 Live2D 官方示例** | Worker 经 jsDelivr / GitHub raw 缓存到本地离线目录 |
| `custom` | **自定义模型**（本地 `.model3.json` / 模型目录 / `https://` 地址） | 本机目录只读白名单校验 / HTTPS Worker 缓存 |

### 四、侧栏交互与快捷控制

- **实时状态镜像**：自动同步 Orca 工作区/指定会话状态（`idle` 待机 / `thinking` 三段式思考+大肥鱼入唱与同步歌词 / `waiting` 三段式等待 / `done` 完成保持 / `error` 异常提示）。
- **近场眼神跟随**：指针在看板娘附近移动时自然随动，移出面板自动回正。
- **四部位点触互动**：点击 **头 / 手 / 腿 / 身体** 触发部位动作与 **6 套人设台词气泡**（温柔治愈 / 傲娇 / 元气 / 天然呆 / 三无 / 病娇）。
- **折叠式控制抽屉**（右上角 `⚙` 开关）：
  - 一键切换全部模型（显示 `✓` 已缓存或待下载体积），支持重新校验/下载与自定义路径输入；
  - 实时切换 6 套人设、切换「跟随当前工作区 / 锁定指定会话」并手动刷新会话；
  - 缩放调节（`− / 100% / +` 或 `Cmd/Ctrl + 滚轮`，`60%–160%`）；
  - `30 / 60 FPS` 帧率切换、**透明跟随 Orca 主题 / 柔和渐变舞台** 背景切换、思考入唱开关。

### 五、macOS 缓存目录与彻底卸载清理

插件下载缓存与运行数据均存放在插件安装目录之外，macOS 默认路径为：

```text
~/Library/Application Support/orca/plugin-data/live2d-pet/
```

（Linux：`~/.config/orca/plugin-data/live2d-pet/` 或 `$XDG_CONFIG_HOME/orca/plugin-data/live2d-pet/`；Windows：`%APPDATA%\orca\plugin-data\live2d-pet\`）

卸载插件后如需彻底清除所有已缓存模型文件：

```sh
rm -rf "$HOME/Library/Application Support/orca/plugin-data/live2d-pet"
```

### 六、安全设计（Fail-Closed）

1. **零外网 HTML Panel + 沙箱 RPC 代理**：面板仅使用本地相对资产，无任何外链脚本/图片与内联脚本；模型文件通过 `model.readAsset` 按 `<= 512 KiB` 分片经 Worker 读取。
2. **模型目录越权防护**：`model.readAsset` 严格限定在已授权模型槽位目录内，拦截 `..`、URL 编码穿越（`%2e%2e`）、绝对路径、盘符、空字节、符号链接逃逸，并执行文件扩展名白名单校验（仅放行 Live2D 模型/贴图/音频扩展名）；`custom` 槽位仅在当前 `modelPreset === 'custom'` 时开放。
3. **纯 Node 安全 ZIP 解压**：完全移除 Windows PowerShell / `tar.exe` 依赖，在 Node 侧预扫描 EOCD/Central Directory，拒绝 ZIP64、加密包、非 STORE/DEFLATE 压缩、`..` 穿越、绝对路径、盘符、Unix 符号链接（`0o120000`）与解压炸弹，解压时逐文件校验 **CRC-32** 与尺寸，解压后递归检查无符号链接。
4. **HTTPS-Only + 源码硬编码 SHA-256**：所有下载（含重定向与镜像前缀）强制 `https://`；4 套社区模型包强制对照源码硬编码的 64 位 SHA-256 摘要，校验失败立即中止。
5. **最小权限清单**：仅申请 `agent:read`、`workspace:read`、`settings:own`、`storage:own` 四项权限；**不申请** `workspace:write`、`terminal:send`、`terminal:read`、`history:read`。

### 七、本地开发与验证（macOS）

```sh
git clone https://github.com/TianJingyu/orca-live2d-pet-mac.git
cd orca-live2d-pet-mac
npm install
orca plugin types .
npx tsc --noEmit
rm -rf node_modules  # orca plugin inspect / dev load 禁止插件目录内出现 node_modules/.bin 软链
orca plugin test .
orca plugin validate .
orca plugin check .
orca plugin inspect .
```

> **Windows 悬浮窗兼容说明**：Windows 10/11 默认也采用免外壳的 `sidebar` 模式；如仍需使用上游透明桌面悬浮窗，可在设置中将 `displayMode` 改为 `overlay`，并参考上游 `shell/` 目录及 `Live2D Pet: Download / Repair Windows Overlay Shell` 命令。

---

<a id="english"></a>
## English

This repository ([`TianJingyu/orca-live2d-pet-mac`](https://github.com/TianJingyu/orca-live2d-pet-mac)) is a **macOS-first native Orca right-sidebar fork** of MIT-licensed [`HorizonZoot/orca-live2d-pet`](https://github.com/HorizonZoot/orca-live2d-pet), adapted from [`MurasameCyan/ccgui-plugin-live2d-pets`](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets).

### Highlights
- **Zero Native Shell Binary Required**: Runs directly inside Orca's native right-sidebar HTML panel on **Apple Silicon & Intel macOS** (plus Windows/Linux sidebar mode). No `.exe` or `.app` wrapper download.
- **100% Offline Sandboxed Panel**: Follows Orca's no-network HTML panel policy. The trusted Node worker caches models locally and streams assets to the panel over bounded `512 KiB` RPC chunks (`https://pet-model.orca.local/...`), intercepted across `fetch`, `XMLHttpRequest`, `PIXI.Texture.fromURL`, and `HTMLImageElement.src` with Retina DPR support.
- **Full Model Catalog & Personas**: Supports `ds-h-v3` (with `Working` singing loop & synced lyrics), `gemini-little`, `claude-little`, `gpt-little`, all 5 official Live2D samples (`hiyori`, `haru`, `mao`, `mark`, `natori`), and custom local/HTTPS `.model3.json` models, plus 6 dialogue personas, near-field gaze tracking, 4-zone touch reactions, and workspace/session pinning.
- **Backward Compatible**: Upstream Windows transparent overlay source (`shell/`, `web/index.html`, `displayMode: "overlay"`) remains intact.

### Install on macOS
```sh
orca plugin install TianJingyu/orca-live2d-pet-mac
```
Review the requested minimal capabilities (`agent:read`, `workspace:read`, `settings:own`, `storage:own`) and confirm with the `--approve <fingerprint>` printed by Orca. Click **`Live2D`** in Orca's bottom status bar (or run `Live2D Pet: Open / Toggle Right Sidebar Panel`) to open the sidebar companion.

### Local Data Directory & Cleanup
- **macOS**: `~/Library/Application Support/orca/plugin-data/live2d-pet/`
- **Linux**: `~/.config/orca/plugin-data/live2d-pet/` (or `$XDG_CONFIG_HOME/orca/plugin-data/live2d-pet/`)
- **Windows**: `%APPDATA%\orca\plugin-data\live2d-pet\`

Remove all cached model files on macOS after uninstalling:
```sh
rm -rf "$HOME/Library/Application Support/orca/plugin-data/live2d-pet"
```

### Security Guarantees
- **HTTPS-Only + Hardcoded SHA-256 (Fail-Closed)** for all community model packs (and optional Windows overlay shell). Optional `downloadMirror` prefixes must also use `https://`.
- **Pure-Node Safe ZIP Extractor** (`src/zip-safe.ts`): Rejects ZIP64, encryption, unsupported compression, `..` traversal, absolute paths, drive letters/colons, Unix symlinks, and decompression bombs; verifies CRC-32 and uncompressed sizes; scans symlink-free post-extraction.
- **Model Asset RPC Sandbox** (`src/model-asset-server.ts`): Restricts reads to authorized slots and allowlisted Live2D extensions, rejecting traversal, percent-encoded escapes, symlinks, and unauthorized `custom` access.

### Local Development
```sh
git clone https://github.com/TianJingyu/orca-live2d-pet-mac.git
cd orca-live2d-pet-mac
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

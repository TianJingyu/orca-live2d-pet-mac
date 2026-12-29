# Third-Party Notices

The plugin, sidebar panel, and optional Windows overlay source code (`src/`, `web/*.js`, `web/*.css`, `web/*.html`, `shell/src/`, `shell-macos/Sources/`) in this repository is licensed under the [MIT License](LICENSE).

## Upstream Attribution

This repository (`TianJingyu/orca-live2d-pet-mac`) is a macOS-first native Orca right-sidebar fork of:

- **HorizonZoot/orca-live2d-pet**: Original Orca plugin architecture, worker state/session registries, pinned SHA-256 HTTPS bootstrap security model, proximity gaze bridge, and optional Windows transparent overlay shell (`shell/`).
- **MurasameCyan/ccgui-plugin-live2d-pets**: Upstream desktop Live2D companion design, 6-persona dialogue pools, Cubism 5.3 Web rendering notes, promotional preview artwork (`assets/cover.jpg`, `assets/icon.png`), and optional downloadable community model releases.

## Bundled Third-Party Web Runtimes (`web/vendor/`)

Each vendored runtime script retains its original license and notice (see `web/vendor/*.LICENSE*`):

- **Live2D Cubism Core** (`vendor-live2dcubismcore.min.js`): Live2D Proprietary Software License (Redistributable Code)
- **Live2D Cubism Framework** (`vendor-live2d-runtime.js`): Live2D Open Software License
- **PixiJS 6.5.10** (`vendor-pixi.min.js`), **`@pixi/unsafe-eval`** (`vendor-pixi-unsafe-eval.min.js`), **`pixi-live2d-display`** (`vendor-live2d-display.cubism2.min.js`): MIT License

## Working Animation Sprite Assets (`web/assets/dafeiyu-work/`)

- **`keleus/deepseek-pet`** (`eat-1.webp`, `eat-2.webp`, `code-1.webp`, `code-2.webp`): Transparent chibi `ds-h-v3` eating/coding animation frames adapted under the **MIT License** (`Copyright (c) 2026 keleus`). The verbatim license notice is preserved in [`web/assets/dafeiyu-work/LICENSE-keleus-deepseek-pet.txt`](web/assets/dafeiyu-work/LICENSE-keleus-deepseek-pet.txt).

## Models

No third-party Live2D binary model files are committed to this repository or bundled in its releases:

- **Official Live2D Sample Models** (`hiyori`, `haru`, `mao`, `mark`, `natori`): Cached on demand by the trusted Node worker into the local user plugin-data directory (`~/Library/Application Support/orca/plugin-data/live2d-pet/models/` on macOS) and governed by the [Live2D Sample Model Terms](https://www.live2d.com/eula/live2d-sample-model-terms_en.html).
- **Optional Community Model Packs** (`ds-h-v3`, `gemini-little`, `claude-little`, `gpt-little`): Downloaded on demand from upstream releases (`MurasameCyan/ccgui-plugin-live2d-pets`) with hardcoded SHA-256 verification and remain governed by their respective rights holders' terms.

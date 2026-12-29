(() => {
  const ns = (window.Live2DPet = window.Live2DPet || {});

  const VIRTUAL_ORIGIN = "https://pet-model.orca.local";
  const DEFAULT_CHUNK_BYTES = 640 * 1024;
  const PARALLEL_CHUNKS = 1;
  const MAX_CHUNK_RETRIES = 6;

  function parseVirtualModelUrl(input) {
    let raw = "";
    if (typeof input === "string") {
      raw = input;
    } else if (input && typeof input === "object" && typeof input.url === "string") {
      raw = input.url;
    } else if (input && typeof input.href === "string") {
      raw = input.href;
    }
    if (!raw) return null;

    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }

    if (parsed.origin === VIRTUAL_ORIGIN) {
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length < 2) return null;
      try {
        const slot = decodeURIComponent(parts[0]);
        const path = parts
          .slice(1)
          .map((seg) => decodeURIComponent(seg))
          .join("/");
        if (!slot || !path) return null;
        return { slot, path, key: `${VIRTUAL_ORIGIN}/${encodeURIComponent(slot)}/${parts.slice(1).join("/")}` };
      } catch {
        return null;
      }
    }

    if (parsed.protocol === "pet-model:") {
      const slot = decodeURIComponent(parsed.hostname || "");
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (!slot || parts.length === 0) return null;
      try {
        const path = parts.map((seg) => decodeURIComponent(seg)).join("/");
        return { slot, path, key: `${VIRTUAL_ORIGIN}/${encodeURIComponent(slot)}/${parts.join("/")}` };
      } catch {
        return null;
      }
    }

    return null;
  }

  function decodeBase64ToBytes(b64) {
    if (!b64) return new Uint8Array(0);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  function encodeBytesToBase64(bytes) {
    const chunk = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunk) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
    }
    return btoa(parts.join(""));
  }

  /**
   * Zero-network asset bridge for Orca sandboxed HTML panels.
   * Intercepts `fetch`, `XMLHttpRequest`, `PIXI.Texture.fromURL`, and `HTMLImageElement.src`
   * targeting `https://pet-model.orca.local/<slot>/<path>` (or `pet-model://`) and streams
   * the file from the trusted plugin worker via bounded 512 KiB `model.readAsset` RPC chunks.
   */
  class PanelAssetBridge {
    constructor(requestFn, options = {}) {
      this.requestFn = requestFn;
      this.chunkBytes = Math.min(options.chunkBytes || DEFAULT_CHUNK_BYTES, DEFAULT_CHUNK_BYTES);
      this.cache = new Map();
      this.inflight = new Map();
      this.objectUrls = new Map();
      this.textureCache = new Map();
      this.installed = false;
      this.onLog = typeof options.onLog === "function" ? options.onLog : () => {};
    }

    static parseVirtualModelUrl(input) {
      return parseVirtualModelUrl(input);
    }

    static decodeBase64ToBytes(b64) {
      return decodeBase64ToBytes(b64);
    }

    static encodeBytesToBase64(bytes) {
      return encodeBytesToBase64(bytes);
    }

    resetCache() {
      this.cache.clear();
      this.inflight.clear();
      for (const tex of this.textureCache.values()) {
        try {
          tex.destroy(true);
        } catch {}
      }
      this.textureCache.clear();
      for (const urls of this.objectUrls.values()) {
        for (const url of urls) {
          try {
            URL.revokeObjectURL(url);
          } catch {}
        }
      }
      this.objectUrls.clear();
    }

    /**
     * Releases cached bytes, Pixi textures, and blob URLs for every slot except `keepSlot`.
     * Call AFTER `stage.loadModel()` finishes swapping in the new model so the outgoing model's
     * WebGL textures are never destroyed while still being drawn.
     */
    pruneExceptSlot(keepSlot) {
      const prefix = `${keepSlot}::`;
      for (const key of [...this.cache.keys()]) {
        if (!key.startsWith(prefix)) this.cache.delete(key);
      }
      for (const key of [...this.textureCache.keys()]) {
        if (!key.startsWith(prefix)) {
          const tex = this.textureCache.get(key);
          this.textureCache.delete(key);
          try {
            tex?.destroy(true);
          } catch {}
        }
      }
      for (const [slot, urls] of [...this.objectUrls.entries()]) {
        if (slot !== keepSlot) {
          for (const url of urls) {
            try {
              URL.revokeObjectURL(url);
            } catch {}
          }
          this.objectUrls.delete(slot);
        }
      }
    }

    pruneSlot(targetSlot) {
      const prefix = `${targetSlot}::`;
      for (const key of [...this.cache.keys()]) {
        if (key.startsWith(prefix)) this.cache.delete(key);
      }
      for (const key of [...this.textureCache.keys()]) {
        if (key.startsWith(prefix)) {
          const tex = this.textureCache.get(key);
          this.textureCache.delete(key);
          try {
            tex?.destroy(true);
          } catch {}
        }
      }
      const urls = this.objectUrls.get(targetSlot);
      if (urls) {
        for (const url of urls) {
          try {
            URL.revokeObjectURL(url);
          } catch {}
        }
        this.objectUrls.delete(targetSlot);
      }
    }

    trackObjectUrl(blob, slot = "__global__") {
      const url = URL.createObjectURL(blob);
      let bucket = this.objectUrls.get(slot);
      if (!bucket) {
        bucket = new Set();
        this.objectUrls.set(slot, bucket);
      }
      bucket.add(url);
      return url;
    }

    async fetchAsset(slot, path) {
      const cacheKey = `${slot}::${path}`;
      const hit = this.cache.get(cacheKey);
      if (hit) return hit;

      const pending = this.inflight.get(cacheKey);
      if (pending) return pending;

      const promise = this._loadChunkedAsset(slot, path)
        .then((asset) => {
          const tagged = { ...asset, slot };
          this.cache.set(cacheKey, tagged);
          return tagged;
        })
        .finally(() => {
          this.inflight.delete(cacheKey);
        });
      this.inflight.set(cacheKey, promise);
      return promise;
    }

    async _requestChunkWithRetry(slot, path, offset) {
      for (let attempt = 0; attempt <= MAX_CHUNK_RETRIES; attempt++) {
        try {
          return await this.requestFn("model.readAsset", {
            slot,
            path,
            offset,
            length: this.chunkBytes,
          });
        } catch (err) {
          const msg = String(err?.message || err || "");
          const isRateLimited =
            err?.code === "rate_limited" ||
            err?.retryable === true ||
            /rate_limited|请求过多|too many(?: panel)? requests/i.test(msg);
          if (!isRateLimited || attempt === MAX_CHUNK_RETRIES) {
            throw err;
          }
          const delayMs =
            typeof err?.retryAfterMs === "number" && err.retryAfterMs > 0
              ? Math.min(2500, err.retryAfterMs)
              : Math.min(1800, 220 * (attempt + 1));
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
      throw new Error(`Exceeded retry budget reading ${slot}/${path} @ ${offset}`);
    }

    async _loadChunkedAsset(slot, path) {
      const first = await this._requestChunkWithRetry(slot, path, 0);
      if (!first || typeof first.totalSize !== "number") {
        throw new Error(`Invalid model.readAsset response for ${slot}/${path}`);
      }
      const totalSize = first.totalSize;
      const mimeType = first.mimeType || "application/octet-stream";
      const firstBytes = decodeBase64ToBytes(first.dataBase64 || "");

      if (first.done || firstBytes.length >= totalSize) {
        return { bytes: firstBytes, mimeType, totalSize };
      }

      const assembled = new Uint8Array(totalSize);
      assembled.set(firstBytes, 0);

      const offsets = [];
      for (let off = first.nextOffset || firstBytes.length; off < totalSize; off += this.chunkBytes) {
        offsets.push(off);
      }

      for (let i = 0; i < offsets.length; i += PARALLEL_CHUNKS) {
        const batch = offsets.slice(i, i + PARALLEL_CHUNKS);
        const results = await Promise.all(
          batch.map((offset) => this._requestChunkWithRetry(slot, path, offset))
        );
        for (let j = 0; j < results.length; j++) {
          const chunkRes = results[j];
          const chunkBytes = decodeBase64ToBytes(chunkRes?.dataBase64 || "");
          assembled.set(chunkBytes, batch[j]);
        }
      }

      return { bytes: assembled, mimeType, totalSize };
    }

    loadImageFromAsset(asset) {
      const blob = new Blob([asset.bytes], { type: asset.mimeType });
      const blobUrl = this.trackObjectUrl(blob, asset.slot || "__global__");
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => resolve({ kind: "image", source: img, url: blobUrl });
        img.onerror = async () => {
          // Fallback 1: createImageBitmap (works even if img-src disallows blob: URLs)
          if (typeof createImageBitmap === "function") {
            try {
              const bitmap = await createImageBitmap(blob);
              resolve({ kind: "bitmap", source: bitmap, url: "" });
              return;
            } catch (err) {
              this.onLog(`createImageBitmap fallback failed: ${err}`);
            }
          }
          // Fallback 2: data: URL
          try {
            const dataUrl = `data:${asset.mimeType};base64,${encodeBytesToBase64(asset.bytes)}`;
            const img2 = new Image();
            img2.onload = () => resolve({ kind: "image", source: img2, url: dataUrl });
            img2.onerror = () => reject(new Error("Failed to decode Live2D texture image"));
            img2.src = dataUrl;
          } catch (err) {
            reject(err);
          }
        };
        img.src = blobUrl;
      });
    }

    async loadPixiTexture(parsed, options) {
      const cacheKey = `${parsed.slot}::${parsed.path}`;
      const cached = this.textureCache.get(cacheKey);
      if (cached && cached.baseTexture && !cached.baseTexture.destroyed) {
        return cached;
      }

      const asset = await this.fetchAsset(parsed.slot, parsed.path);
      const decoded = await this.loadImageFromAsset(asset);
      const tex = window.PIXI.Texture.from(decoded.source, options);
      this.textureCache.set(cacheKey, tex);
      return tex;
    }

    install() {
      if (this.installed) return;
      this.installed = true;

      this._patchFetch();
      this._patchXhr();
      this._patchPixiTexture();
      this._patchImageSrc();

      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("beforeunload", () => this.resetCache());
      }
    }

    _patchFetch() {
      if (typeof window.fetch !== "function") return;
      const origFetch = window.fetch.bind(window);
      const bridge = this;

      window.fetch = function patchedFetch(input, init) {
        const parsed = parseVirtualModelUrl(input);
        if (!parsed) {
          return origFetch(input, init);
        }
        return bridge.fetchAsset(parsed.slot, parsed.path).then(
          (asset) =>
            new Response(asset.bytes, {
              status: 200,
              statusText: "OK",
              headers: {
                "Content-Type": asset.mimeType,
                "Content-Length": String(asset.totalSize),
              },
            })
        );
      };
    }

    _patchXhr() {
      if (typeof window.XMLHttpRequest !== "function") return;
      const XHR = window.XMLHttpRequest;
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;
      const origAbort = XHR.prototype.abort;
      const bridge = this;

      const defineReadonly = (obj, prop, value) => {
        Object.defineProperty(obj, prop, {
          configurable: true,
          enumerable: true,
          get: () => value,
        });
      };

      const fire = (xhr, type) => {
        try {
          const ev =
            typeof ProgressEvent === "function" && (type === "load" || type === "error" || type === "loadend")
              ? new ProgressEvent(type)
              : new Event(type);
          xhr.dispatchEvent(ev);
        } catch {
          const handler = xhr[`on${type}`];
          if (typeof handler === "function") {
            handler.call(xhr, { type, target: xhr });
          }
        }
      };

      XHR.prototype.open = function patchedOpen(method, url, async = true, user, password) {
        const parsed = parseVirtualModelUrl(url);
        if (!parsed) {
          this.__orcaVirtualTarget = null;
          return origOpen.call(this, method, url, async, user, password);
        }
        this.__orcaVirtualTarget = { method: String(method || "GET").toUpperCase(), parsed };
        this.__orcaVirtualAborted = false;
        defineReadonly(this, "readyState", 1);
        defineReadonly(this, "status", 0);
        defineReadonly(this, "statusText", "");
        defineReadonly(this, "responseURL", parsed.key);
        fire(this, "readystatechange");
      };

      XHR.prototype.abort = function patchedAbort() {
        if (!this.__orcaVirtualTarget) {
          return origAbort.call(this);
        }
        this.__orcaVirtualAborted = true;
      };

      XHR.prototype.send = function patchedSend(body) {
        const meta = this.__orcaVirtualTarget;
        if (!meta) {
          return origSend.call(this, body);
        }
        const xhr = this;
        bridge
          .fetchAsset(meta.parsed.slot, meta.parsed.path)
          .then((asset) => {
            if (xhr.__orcaVirtualAborted) return;
            const rt = xhr.responseType || "";
            let responseVal = "";
            let responseTextVal = "";
            if (rt === "arraybuffer") {
              responseVal = asset.bytes.buffer.slice(
                asset.bytes.byteOffset,
                asset.bytes.byteOffset + asset.bytes.byteLength
              );
            } else if (rt === "blob") {
              responseVal = new Blob([asset.bytes], { type: asset.mimeType });
            } else if (rt === "json") {
              const text = new TextDecoder().decode(asset.bytes);
              responseVal = JSON.parse(text);
              responseTextVal = text;
            } else {
              responseTextVal = new TextDecoder().decode(asset.bytes);
              responseVal = responseTextVal;
            }

            defineReadonly(xhr, "readyState", 4);
            defineReadonly(xhr, "status", 200);
            defineReadonly(xhr, "statusText", "OK");
            defineReadonly(xhr, "response", responseVal);
            if (rt === "" || rt === "text" || rt === "json") {
              try {
                defineReadonly(xhr, "responseText", responseTextVal);
              } catch {}
            }
            fire(xhr, "readystatechange");
            fire(xhr, "load");
            fire(xhr, "loadend");
          })
          .catch((err) => {
            if (xhr.__orcaVirtualAborted) return;
            bridge.onLog(`virtual XHR failed (${meta.parsed.slot}/${meta.parsed.path}): ${err}`);
            defineReadonly(xhr, "readyState", 4);
            defineReadonly(xhr, "status", 404);
            defineReadonly(xhr, "statusText", String(err?.message || err));
            defineReadonly(xhr, "response", null);
            fire(xhr, "readystatechange");
            fire(xhr, "error");
            fire(xhr, "loadend");
          });
      };
    }

    _patchPixiTexture() {
      if (!window.PIXI?.Texture || typeof window.PIXI.Texture.fromURL !== "function") return;
      const origFromURL = window.PIXI.Texture.fromURL.bind(window.PIXI.Texture);
      const bridge = this;

      window.PIXI.Texture.fromURL = function patchedFromURL(url, options) {
        const parsed = parseVirtualModelUrl(url);
        if (!parsed) {
          return origFromURL(url, options);
        }
        return bridge.loadPixiTexture(parsed, options);
      };
    }

    _patchImageSrc() {
      if (typeof HTMLImageElement === "undefined") return;
      const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
      if (!desc || !desc.set || !desc.get) return;
      const origSet = desc.set;
      const origGet = desc.get;
      const bridge = this;

      Object.defineProperty(HTMLImageElement.prototype, "src", {
        configurable: true,
        enumerable: true,
        get() {
          return origGet.call(this);
        },
        set(value) {
          const parsed = parseVirtualModelUrl(value);
          if (!parsed) {
            return origSet.call(this, value);
          }
          const img = this;
          bridge
            .fetchAsset(parsed.slot, parsed.path)
            .then((asset) => {
              const url = bridge.trackObjectUrl(
                new Blob([asset.bytes], { type: asset.mimeType }),
                parsed.slot
              );
              origSet.call(img, url);
            })
            .catch((err) => {
              bridge.onLog(`virtual Image src failed (${parsed.slot}/${parsed.path}): ${err}`);
              try {
                img.dispatchEvent(new Event("error"));
              } catch {}
            });
        },
      });
    }
  }

  ns.PanelAssetBridge = PanelAssetBridge;
})();

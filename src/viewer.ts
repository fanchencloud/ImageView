import type { LoadMeta, ViewMode } from "./types";

export interface GifSource {
  frames: ImageBitmap[];
  delays: number[];
}

type Src = ImageBitmap | null;
type OriginalSize = Pick<LoadMeta, "origWidth" | "origHeight">;

interface EffectLayer {
  canvas: HTMLCanvasElement;
  source: Src;
}

const DUAL_GAP = 24; // css px between dual pages

export class Viewer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private stage: HTMLElement;

  private primaryFx: EffectLayer = { canvas: document.createElement("canvas"), source: null };
  private neighborFx: EffectLayer = { canvas: document.createElement("canvas"), source: null };
  private original?: OriginalSize;
  private neighborOriginal?: OriginalSize;
  private lastPercent = 0;
  private snapCanvas: HTMLCanvasElement;

  private mode: ViewMode = "fit";
  private stretchSmall = false;

  private source: Src = null;
  private neighbor: Src = null;
  private gif: GifSource | null = null;
  private gifIndex = 0;
  private gifTimer: number | null = null;

  rotation = 0;
  flipH = false;
  flipV = false;
  invert = false;
  gamma = 1;

  /** user zoom multiplier on top of the mode's base scale */
  private z = 1;
  private panX = 0;
  private panY = 0;
  private baseScale = 1;
  zoomLocked = false;

  // smooth wheel-zoom animation state
  private wheelTargetZ: number | null = null;
  private wheelAnimId: number | null = null;
  private wheelLastT = 0;
  private wheelAnchorX = 0;
  private wheelAnchorY = 0;
  private wheelAnchorUX = 0;
  private wheelAnchorUY = 0;

  private fx: {
    snapshot: HTMLCanvasElement;
    type: string;
    start: number;
    dir: number;
  } | null = null;

  onZoomChange?: (percent: number) => void;
  private rafPending = false;

  constructor(canvas: HTMLCanvasElement, stage: HTMLElement) {
    this.canvas = canvas;
    this.stage = stage;
    this.ctx = canvas.getContext("2d")!;
    this.snapCanvas = document.createElement("canvas");
  }

  // ---------- public API ----------

  setMode(mode: ViewMode) {
    this.mode = mode;
    this.resetView();
    this.requestRender();
  }

  getMode(): ViewMode {
    return this.mode;
  }

  setStretchSmall(v: boolean) {
    this.stretchSmall = v;
    this.resetView();
    this.requestRender();
  }

  /** primary still source; `gif` optional animated source (replaces still). */
  setSource(bmp: Src, gif?: GifSource | null, keepView = false, original?: OriginalSize) {
    this.stopGif();
    this.source = bmp;
    this.original = original;
    this.gifIndex = 0;
    this.lastPercent = 0;
    if (!bmp) this.releaseLayer(this.primaryFx);
    this.setNeighbor(null);
    this.gif = gif ?? null;
    if (!keepView) this.resetView(this.zoomLocked);
    if (this.gif && this.gif.frames.length > 1) this.startGif();
    this.requestRender();
  }

  /** neighbor page for dual-page modes */
  setNeighbor(bmp: Src, original?: OriginalSize) {
    this.neighborOriginal = original;
    if (!bmp) this.releaseLayer(this.neighborFx);
    this.neighbor = bmp;
    this.requestRender();
  }

  usesBitmap(bitmap: ImageBitmap) {
    return bitmap === this.source || bitmap === this.neighbor;
  }

  hasImage(): boolean {
    return this.source !== null || this.gif !== null;
  }

  zoomIn() {
    this.applyZoom(this.z * 1.2, this.stage.clientWidth / 2, this.stage.clientHeight / 2);
  }

  zoomOut() {
    this.applyZoom(this.z / 1.2, this.stage.clientWidth / 2, this.stage.clientHeight / 2);
  }

  /** fine zoom step of 1 percentage point */
  zoomStep1(dir: 1 | -1) {
    const cur = this.getZoomPercent();
    const next = Math.max(1, cur + dir);
    this.setZoomPercent(next);
  }

  /** set absolute zoom percent (relative to 100%) */
  setZoomPercent(percent: number) {
    this.setZoomPercentAt(percent, this.stage.clientWidth / 2, this.stage.clientHeight / 2);
  }

  /** set absolute zoom percent, anchored at stage-relative (cx, cy) */
  setZoomPercentAt(percent: number, cx: number, cy: number) {
    const cur = this.getZoomPercent();
    if (cur <= 0) return;
    this.applyZoom(this.z * percent / cur, cx, cy);
  }

  /**
   * Smooth wheel zoom. `delta` is the normalized scroll amount in px
   * (positive = scroll down = zoom out). Repeated events accumulate a target
   * scale multiplicatively (path-independent: the same total physical scroll
   * always yields the same total zoom, no matter how events are split), and
   * the view animates toward it while keeping the world point under the
   * gesture's anchor (cx, cy) fixed.
   */
  wheelZoom(delta: number, cx: number, cy: number) {
    if (this.zoomLocked) return;
    const k = Math.log(1.15) / 100; // ~1.15x per 100 px of scroll
    const startZ = this.wheelTargetZ ?? this.z;
    let targetZ = startZ * Math.exp(-delta * k);
    targetZ = Math.min(Math.max(targetZ, 0.02), 64);

    if (this.wheelTargetZ === null) {
      // fresh gesture: remember the world point under the cursor
      const sw = this.stage.clientWidth;
      const sh = this.stage.clientHeight;
      this.wheelAnchorX = cx;
      this.wheelAnchorY = cy;
      this.wheelAnchorUX = (cx - sw / 2 - this.panX) / (this.baseScale * this.z);
      this.wheelAnchorUY = (cy - sh / 2 - this.panY) / (this.baseScale * this.z);
    }
    this.wheelTargetZ = targetZ;
    this.startWheelAnim();
  }

  getZoomPercent(): number {
    return this.baseScale * this.z * (window.devicePixelRatio || 1) * 100;
  }

  setZoomLocked(v: boolean) {
    this.zoomLocked = v;
    if (v) this.cancelWheelAnim();
  }

  panBy(dx: number, dy: number) {
    this.cancelWheelAnim();
    this.panX += dx;
    this.panY += dy;
    this.requestRender();
  }

  resetView(keepZoom = false) {
    this.cancelWheelAnim();
    if (!keepZoom) this.z = 1;
    this.panX = 0;
    this.panY = 0;
  }

  setRotation(deg: number) {
    this.rotation = ((deg % 360) + 360) % 360;
    this.requestRender();
  }

  rotateBy(delta: number) {
    this.setRotation(this.rotation + delta);
  }

  setFlipH(v: boolean) {
    this.flipH = v;
    this.requestRender();
  }

  setFlipV(v: boolean) {
    this.flipV = v;
    this.requestRender();
  }

  setInvert(v: boolean) {
    this.invert = v;
    this.primaryFx.source = this.neighborFx.source = null;
    this.requestRender();
  }

  setGamma(g: number) {
    this.gamma = g;
    this.primaryFx.source = this.neighborFx.source = null;
    this.requestRender();
  }

  /** Capture current frame for a page-turn animation. dir: 1=next, -1=prev. */
  beginPageFx(type: string, dir: number) {
    if (type === "none" || !this.hasImage()) return;
    const dpr = window.devicePixelRatio || 1;
    const w = this.stage.clientWidth;
    const h = this.stage.clientHeight;
    if (w === 0 || h === 0) return;
    this.snapCanvas.width = Math.round(w * dpr);
    this.snapCanvas.height = Math.round(h * dpr);
    const sctx = this.snapCanvas.getContext("2d")!;
    sctx.clearRect(0, 0, this.snapCanvas.width, this.snapCanvas.height);
    sctx.drawImage(this.canvas, 0, 0);
    this.fx = { snapshot: this.snapCanvas, type, start: performance.now(), dir };
    this.requestRender();
  }

  requestRender() {
    if (this.rafPending) return;
    this.rafPending = true;
    requestAnimationFrame(() => {
      this.rafPending = false;
      this.render();
    });
  }

  destroy() {
    this.stopGif();
    this.cancelWheelAnim();
  }

  // ---------- internals ----------

  private stopGif() {
    if (this.gifTimer !== null) {
      clearTimeout(this.gifTimer);
      this.gifTimer = null;
    }
  }

  private startGif() {
    if (!this.gif || this.gif.frames.length < 2) return;
    const tick = () => {
      if (!this.gif) return;
      this.gifIndex = (this.gifIndex + 1) % this.gif.frames.length;
      this.requestRender();
      const delay = this.gif.delays[this.gifIndex] ?? 100;
      this.gifTimer = window.setTimeout(tick, delay);
    };
    this.gifTimer = window.setTimeout(tick, this.gif.delays[0] ?? 100);
  }

  private currentGifFrame(): Src {
    if (!this.gif) return null;
    return this.gif.frames[this.gifIndex % this.gif.frames.length];
  }

  private applyZoom(newZ: number, cx: number, cy: number) {
    this.cancelWheelAnim();
    if (this.zoomLocked) return;
    newZ = Math.min(Math.max(newZ, 0.02), 64);
    const sw = this.stage.clientWidth;
    const sh = this.stage.clientHeight;
    // keep the world point under (cx, cy) fixed
    const ux = (cx - sw / 2 - this.panX) / (this.baseScale * this.z);
    const uy = (cy - sh / 2 - this.panY) / (this.baseScale * this.z);
    this.z = newZ;
    this.panX = cx - sw / 2 - ux * this.baseScale * this.z;
    this.panY = cy - sh / 2 - uy * this.baseScale * this.z;
    this.requestRender();
  }

  /** Animate z toward wheelTargetZ (log-space exponential approach), keeping
   *  the gesture's anchored world point fixed under the anchor screen point. */
  private startWheelAnim() {
    if (this.wheelAnimId !== null) return;
    this.wheelLastT = performance.now();
    const step = (t: number) => {
      const dt = Math.min((t - this.wheelLastT) / 1000, 0.05);
      this.wheelLastT = t;
      const target = this.wheelTargetZ;
      if (target === null) {
        this.wheelAnimId = null;
        return;
      }
      const alpha = 1 - Math.exp(-dt * 20); // ~95% within 150 ms
      const logZ = Math.log(this.z) + (Math.log(target) - Math.log(this.z)) * alpha;
      const nextZ = Math.exp(logZ);
      this.z = Math.abs(nextZ - target) / target < 0.0008 ? target : nextZ;
      const sw = this.stage.clientWidth;
      const sh = this.stage.clientHeight;
      this.panX = this.wheelAnchorX - sw / 2 - this.wheelAnchorUX * this.baseScale * this.z;
      this.panY = this.wheelAnchorY - sh / 2 - this.wheelAnchorUY * this.baseScale * this.z;
      this.requestRender();
      if (this.z === target) {
        this.wheelTargetZ = null;
        this.wheelAnimId = null;
        return;
      }
      this.wheelAnimId = requestAnimationFrame(step);
    };
    this.wheelAnimId = requestAnimationFrame(step);
  }

  private cancelWheelAnim() {
    if (this.wheelAnimId !== null) {
      cancelAnimationFrame(this.wheelAnimId);
      this.wheelAnimId = null;
    }
    this.wheelTargetZ = null;
  }

  private releaseLayer(layer: EffectLayer) {
    layer.source = null;
    if (layer.canvas.width) layer.canvas.width = 0;
  }

  // Pixel effects depend on the source frame and LUT only. Apply rotation,
  // mirroring, zoom and pan on the final canvas without reading pixels back.
  private withEffects(src: ImageBitmap, layer: EffectLayer): CanvasImageSource {
    if (!this.invert && this.gamma === 1) {
      this.releaseLayer(layer);
      return src;
    }
    const canvas = layer.canvas;
    if (layer.source === src) return canvas;
    const { width, height } = src;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return src;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(src, 0, 0);
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) {
      const v = this.invert ? 255 - i : i;
      lut[i] = this.gamma === 1 ? v : 255 * Math.pow(v / 255, 1 / this.gamma);
    }
    // Keep the temporary pixel buffer below 16 MiB even at 8192 × 8192.
    const rows = Math.max(1, Math.floor(16 * 1024 * 1024 / (4 * width)));
    try {
      for (let y = 0; y < height; y += rows) {
        const img = ctx.getImageData(0, y, width, Math.min(rows, height - y));
        const d = img.data;
        for (let i = 0; i < d.length; i += 4) {
          d[i] = lut[d[i]];
          d[i + 1] = lut[d[i + 1]];
          d[i + 2] = lut[d[i + 2]];
        }
        ctx.putImageData(img, 0, y);
      }
    } catch {
      // Some WebViews restrict the maximum readable canvas size.
      this.releaseLayer(layer);
      return src;
    }
    layer.source = src;
    return canvas;
  }

  private fitScaleFor(w: number, h: number, stageW: number, stageH: number): number {
    const fit = Math.min(stageW / w, stageH / h);
    const actual = 1 / (window.devicePixelRatio || 1);
    switch (this.mode) {
      case "actual":
        return this.stretchSmall ? Math.max(actual, fit) : actual;
      case "fitWidth":
        return stageW / w;
      default:
        return this.stretchSmall ? fit : Math.min(actual, fit);
    }
  }

  private render() {
    const dpr = window.devicePixelRatio || 1;
    const stageW = this.stage.clientWidth;
    const stageH = this.stage.clientHeight;
    if (stageW === 0 || stageH === 0) return;
    const cw = Math.round(stageW * dpr);
    const ch = Math.round(stageH * dpr);
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stageW, stageH);

    const src = this.gif ? this.currentGifFrame() : this.source;
    if (!src) {
      this.fx = null;
      return;
    }

    const dual = this.mode === "dualL2R" || this.mode === "dualR2L";
    const neighbor = dual ? this.neighbor : null;
    const pageW = dual ? Math.max(1, (stageW - DUAL_GAP) / 2) : stageW;
    const swap = this.rotation === 90 || this.rotation === 270;
    // Layout is based on the oriented original, independent of preview resolution.
    const size = (bmp: ImageBitmap, original?: OriginalSize) => {
      const w = original?.origWidth ?? bmp.width;
      const h = original?.origHeight ?? bmp.height;
      return { w, h, fit: this.fitScaleFor(swap ? h : w, swap ? w : h, pageW, stageH) };
    };
    const main = size(src, this.original);
    const other = neighbor ? size(neighbor, this.neighborOriginal) : null;
    this.baseScale = Math.min(main.fit, other?.fit ?? main.fit);
    const scale = this.baseScale * this.z;
    const centerX = stageW / 2 + this.panX;
    const centerY = stageH / 2 + this.panY;
    const offset = dual ? (pageW + DUAL_GAP) / 2 * this.z : 0;
    const side = this.mode === "dualR2L" ? 1 : -1;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    const draw = (bmp: ImageBitmap, layer: EffectLayer, dims: typeof main, x: number) => {
      const drawable = this.withEffects(bmp, layer);
      const w = dims.w * scale;
      const h = dims.h * scale;
      ctx.save();
      ctx.translate(x, centerY);
      if (this.rotation) ctx.rotate(this.rotation * Math.PI / 180);
      ctx.scale(this.flipH ? -1 : 1, this.flipV ? -1 : 1);
      ctx.drawImage(drawable, -w / 2, -h / 2, w, h);
      ctx.restore();
    };
    draw(src, this.primaryFx, main, centerX + offset * side);
    if (neighbor && other) draw(neighbor, this.neighborFx, other, centerX - offset * side);

    // page-turn FX overlay
    if (this.fx) {
      const dur = this.fx.type === "slide" ? 260 : this.fx.type === "flip" ? 360 : 220;
      const t = (performance.now() - this.fx.start) / dur;
      if (t >= 1) {
        this.fx = null;
      } else {
        const snap = this.fx.snapshot;
        ctx.save();
        if (this.fx.type === "fade") {
          ctx.globalAlpha = 1 - t;
          ctx.drawImage(snap, 0, 0, stageW, stageH);
        } else if (this.fx.type === "slide") {
          const ease = t * t * (3 - 2 * t);
          ctx.globalAlpha = 1 - ease * 0.3;
          ctx.translate(-this.fx.dir * ease * stageW * 0.6, 0);
          ctx.drawImage(snap, 0, 0, stageW, stageH);
        } else if (this.fx.type === "flip") {
          const sx = Math.abs(Math.cos(Math.PI * t));
          ctx.translate(stageW / 2, 0);
          ctx.scale(Math.max(sx, 0.02), 1);
          ctx.translate(-stageW / 2, 0);
          ctx.globalAlpha = t < 0.5 ? 1 : 0; // swap at midpoint handled by new content beneath
          ctx.drawImage(snap, 0, 0, stageW, stageH);
        }
        ctx.restore();
        this.requestRender();
      }
    }

    const percent = this.getZoomPercent();
    if (percent !== this.lastPercent) {
      this.lastPercent = percent;
      this.onZoomChange?.(percent);
    }
  }
}

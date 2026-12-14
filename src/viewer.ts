import type { ViewMode } from "./types";

export interface GifSource {
  frames: ImageBitmap[];
  delays: number[];
}

type Src = ImageBitmap | null;

const DUAL_GAP = 24; // css px between dual pages

export class Viewer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private stage: HTMLElement;

  private fxCanvas: HTMLCanvasElement;
  private fxCtx: CanvasRenderingContext2D;
  private fxCanvas2: HTMLCanvasElement;
  private fxCtx2: CanvasRenderingContext2D;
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
  private fxDirty = true;

  /** annotation overlay (edit mode), drawn with the exact image geometry */
  editLayer: HTMLCanvasElement | null = null;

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
    this.fxCanvas = document.createElement("canvas");
    this.fxCtx = this.fxCanvas.getContext("2d")!;
    this.fxCanvas2 = document.createElement("canvas");
    this.fxCtx2 = this.fxCanvas2.getContext("2d")!;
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
  setSource(bmp: Src, gif?: GifSource | null, keepView = false) {
    this.stopGif();
    this.source = bmp;
    this.neighbor = null;
    this.gif = gif ?? null;
    this.fxDirty = true;
    if (!keepView) this.resetView(this.zoomLocked);
    if (this.gif && this.gif.frames.length > 1) this.startGif();
    this.requestRender();
  }

  /** neighbor page for dual-page modes */
  setNeighbor(bmp: Src) {
    this.neighbor = bmp;
    this.fxDirty = true;
    this.requestRender();
  }

  hasImage(): boolean {
    return this.source !== null || this.gif !== null;
  }

  /** raw source bitmap (null while a GIF is showing or no image) */
  getSourceBitmap(): ImageBitmap | null {
    return this.gif ? null : this.source;
  }

  /** attach/detach the annotation overlay (edit mode) */
  setEditLayer(canvas: HTMLCanvasElement | null) {
    this.editLayer = canvas;
    this.requestRender();
  }

  /**
   * Stage-relative CSS px → normalized image coordinates (0..1).
   * Mirrors the non-dual render geometry; edit mode blocks dual viewing,
   * so the main image is always centered here.
   */
  stageToNorm(cx: number, cy: number): { x: number; y: number } | null {
    if (!this.source || this.gif) return null;
    const stageW = this.stage.clientWidth;
    const stageH = this.stage.clientHeight;
    if (stageW === 0 || stageH === 0) return null;
    const fw = this.source.width;
    const fh = this.source.height;
    this.baseScale = this.fitScaleFor(fw, fh, stageW, stageH);
    const s = this.baseScale * this.z;
    const centerX = stageW / 2 + this.panX;
    const centerY = stageH / 2 + this.panY;
    return {
      x: (cx - (centerX - (fw * s) / 2)) / (fw * s),
      y: (cy - (centerY - (fh * s) / 2)) / (fh * s),
    };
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
    this.applyZoom(next / cur, this.stage.clientWidth / 2, this.stage.clientHeight / 2);
  }

  /** set absolute zoom percent (relative to 100%) */
  setZoomPercent(percent: number) {
    const cur = this.getZoomPercent();
    if (cur <= 0) return;
    this.applyZoom(percent / cur, this.stage.clientWidth / 2, this.stage.clientHeight / 2);
  }

  /** set absolute zoom percent, anchored at stage-relative (cx, cy) */
  setZoomPercentAt(percent: number, cx: number, cy: number) {
    const cur = this.getZoomPercent();
    if (cur <= 0) return;
    this.applyZoom(percent / cur, cx, cy);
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
    return this.baseScale * this.z * 100;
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
    this.fxDirty = true;
    this.requestRender();
  }

  rotateBy(delta: number) {
    this.setRotation(this.rotation + delta);
  }

  setFlipH(v: boolean) {
    this.flipH = v;
    this.fxDirty = true;
    this.requestRender();
  }

  setFlipV(v: boolean) {
    this.flipV = v;
    this.fxDirty = true;
    this.requestRender();
  }

  setInvert(v: boolean) {
    this.invert = v;
    this.fxDirty = true;
    this.requestRender();
  }

  setGamma(g: number) {
    this.gamma = g;
    this.fxDirty = true;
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
      this.fxDirty = true;
      this.render();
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
    this.onZoomChange?.(this.getZoomPercent());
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
      this.onZoomChange?.(this.getZoomPercent());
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

  private ensureFx(src: Src, target: HTMLCanvasElement, tctx: CanvasRenderingContext2D) {
    if (!src) return false;
    const sw = src.width;
    const sh = src.height;
    const rot = this.rotation;
    const swap = rot === 90 || rot === 270;
    const w = swap ? sh : sw;
    const h = swap ? sw : sh;
    if (target.width !== w || target.height !== h) {
      target.width = w;
      target.height = h;
    }
    tctx.setTransform(1, 0, 0, 1, 0, 0);
    tctx.clearRect(0, 0, w, h);
    tctx.save();
    tctx.translate(w / 2, h / 2);
    if (rot !== 0) tctx.rotate((rot * Math.PI) / 180);
    tctx.scale(this.flipH ? -1 : 1, this.flipV ? -1 : 1);
    tctx.drawImage(src, -sw / 2, -sh / 2, sw, sh);
    tctx.restore();
    // pixel ops (invert / gamma) — combined LUT, single pass
    if (this.invert || this.gamma !== 1) {
      const lut = new Uint8ClampedArray(256);
      for (let i = 0; i < 256; i++) {
        const v = this.invert ? 255 - i : i;
        lut[i] = this.gamma !== 1 ? 255 * Math.pow(v / 255, 1 / this.gamma) : v;
      }
      try {
        const img = tctx.getImageData(0, 0, w, h);
        const d = img.data;
        for (let i = 0; i < d.length; i += 4) {
          d[i] = lut[d[i]];
          d[i + 1] = lut[d[i + 1]];
          d[i + 2] = lut[d[i + 2]];
        }
        tctx.putImageData(img, 0, 0);
      } catch {
        /* image may be tainted in rare cases; skip ops */
      }
    }
    return true;
  }

  private fitScaleFor(w: number, h: number, stageW: number, stageH: number): number {
    switch (this.mode) {
      case "actual": {
        if (this.stretchSmall && (w < stageW || h < stageH)) {
          return Math.min(stageW / w, stageH / h);
        }
        return 1;
      }
      case "fit":
        return Math.min(stageW / w, stageH / h);
      case "fitWidth":
        return stageW / w;
      default:
        return Math.min((stageW - DUAL_GAP) / 2 / w, stageH / h);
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

    // effects canvases
    const hasFx = this.ensureFx(src, this.fxCanvas, this.fxCtx);
    if (!hasFx) return;
    let hasNeighbor = false;
    const dual = this.mode === "dualL2R" || this.mode === "dualR2L";
    if (dual && this.neighbor) {
      hasNeighbor = this.ensureFx(this.neighbor, this.fxCanvas2, this.fxCtx2);
    }

    const fw = this.fxCanvas.width;
    const fh = this.fxCanvas.height;
    const stageCX = stageW / 2 + this.panX;
    const stageCY = stageH / 2 + this.panY;

    if (dual) {
      const nw = hasNeighbor ? this.fxCanvas2.width : fw;
      const nh = hasNeighbor ? this.fxCanvas2.height : fh;
      const halfW = (stageW - DUAL_GAP) / 2;
      this.baseScale = Math.min(
        this.fitScaleFor(fw, fh, halfW, stageH),
        hasNeighbor ? this.fitScaleFor(nw, nh, halfW, stageH) : 1
      );
      const s = this.baseScale * this.z;
      const leftCX = stageW * 0.25 + this.panX;
      const rightCX = stageW * 0.75 + this.panX;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(this.fxCanvas, leftCX - (fw * s) / 2, stageCY - (fh * s) / 2, fw * s, fh * s);
      if (hasNeighbor) {
        ctx.drawImage(this.fxCanvas2, rightCX - (nw * s) / 2, stageCY - (nh * s) / 2, nw * s, nh * s);
      }
    } else {
      this.baseScale = this.fitScaleFor(fw, fh, stageW, stageH);
      const s = this.baseScale * this.z;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(this.fxCanvas, stageCX - (fw * s) / 2, stageCY - (fh * s) / 2, fw * s, fh * s);
    }

    // annotation overlay (edit mode) — same geometry as the main image
    if (this.editLayer && this.editLayer.width > 0 && this.editLayer.height > 0) {
      const lw = this.editLayer.width;
      const lh = this.editLayer.height;
      const s = this.baseScale * this.z;
      const layerCX = dual ? stageW * 0.25 + this.panX : stageCX;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(this.editLayer, layerCX - (lw * s) / 2, stageCY - (lh * s) / 2, lw * s, lh * s);
    }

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
        // keep animating
        this.rafPending = true;
        requestAnimationFrame(() => {
          this.rafPending = false;
          this.render();
        });
      }
    }

    this.onZoomChange?.(this.getZoomPercent());
  }
}
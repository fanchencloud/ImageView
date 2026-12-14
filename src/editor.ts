// Experimental simple editing layer (feature/editing branch).
//
// Model: every annotation is an EditStroke with points normalized to 0..1
// against the edited source bitmap, so strokes are resolution independent —
// the same stroke list renders correctly on the preview canvas and on the
// full-resolution export canvas. The visible layer is a pure function of the
// stroke list, which makes undo/redo a simple stack of snapshots.
//
// Tools (MVP): pen, highlighter (translucent), mosaic (pixelates the source
// inside a stroke-shaped mask), eraser (destination-out). Crop/text are
// intentionally deferred.

import { invoke } from "@tauri-apps/api/core";
import { save as dialogSave } from "@tauri-apps/plugin-dialog";
import type { App } from "./app";
import { confirmDialog } from "./app";
import type { LoadMeta } from "./types";
import type { Viewer } from "./viewer";
import { getSettings } from "./settings";

export type EditTool = "pen" | "highlighter" | "mosaic" | "rect" | "eraser";

export interface EditStroke {
  tool: EditTool;
  color: string;
  /** stroke width relative to image width (0..1) */
  size: number;
  /** points normalized to 0..1 against the edited source */
  points: { x: number; y: number }[];
}

const TOOL_LABELS: Record<EditTool, string> = {
  pen: "画笔",
  highlighter: "荧光笔",
  mosaic: "马赛克",
  rect: "标记框",
  eraser: "橡皮",
};

const TOOLS: EditTool[] = ["pen", "highlighter", "mosaic", "rect", "eraser"];

// Formats canvas can re-encode (overwrite save); others require Save As.
const REENCODABLE = new Set(["jpeg", "jpg", "jfif", "png", "webp"]);

const EDIT_ICONS: Record<string, string> = {
  pen: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4.5 15.5l1-3.5 7.5-7.5 2.5 2.5-7.5 7.5-3.5 1z"/><path d="M11.5 6l2.5 2.5"/></svg>',
  highlighter:
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6.5 12.5L5 16l3.5-1.5L16 7l-2.5-2.5-7 8z"/><path d="M12 6l2 2"/><path d="M4 18h12" stroke-width="2"/></svg>',
  mosaic:
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3.5" y="3.5" width="5.5" height="5.5"/><rect x="11" y="3.5" width="5.5" height="5.5"/><rect x="3.5" y="11" width="5.5" height="5.5"/><rect x="11" y="11" width="5.5" height="5.5"/></svg>',
  rect: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3.5" y="4.5" width="13" height="11" rx="1"/><path d="M3.5 8h2M14.5 4.5v2" opacity="0.55"/></svg>',
  eraser:
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8.5 15.5l-4-4 7-7 4 4-7 7h-2z"/><path d="M11.5 5.5l4 4"/><path d="M4 18h12"/></svg>',
  undo: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6.5 5.5L3.5 8.5l3 3"/><path d="M3.5 8.5h8.5a4.5 4.5 0 0 1 4.5 4.5v1.5"/></svg>',
  redo: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M13.5 5.5l3 3-3 3"/><path d="M16.5 8.5H8a4.5 4.5 0 0 0-4.5 4.5v1.5"/></svg>',
  save: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 4h9.5L17 7.5V16H4V4z"/><path d="M7 4v3.5h5.5V4"/><rect x="6.5" y="11" width="7" height="5"/></svg>',
  saveAs:
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 4h9.5L17 7.5V16H4V4z"/><path d="M7 4v3.5h5.5V4"/><path d="M10 10.5v5M7.8 13.3L10 15.5l2.2-2.2"/></svg>',
  cancel: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/></svg>',
};

function mkBtn(id: string, icon: string, title: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = "tb-btn";
  b.id = id;
  b.title = title;
  b.innerHTML = icon;
  return b;
}

function mkSep(): HTMLElement {
  const d = document.createElement("div");
  d.className = "tb-sep";
  return d;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export class Editor {
  active = false;
  tool: EditTool = "pen";
  color = "#ff3b30";
  /** stroke width relative to image width; slider maps 2..48 → /1500 */
  sizeRel = 10 / 1500;

  /** notified when editing starts/ends (UI shows/hides toolbars) */
  onStateChange?: (active: boolean) => void;

  private app: App;
  private viewer: Viewer;
  private overlay: HTMLElement;
  private toolbar: HTMLElement;

  private meta: LoadMeta | null = null;
  private strokes: EditStroke[] = [];
  private undoStack: EditStroke[][] = [];
  private redoStack: EditStroke[][] = [];

  private srcW = 0;
  private srcH = 0;
  private sourceBmp: ImageBitmap | null = null;

  private layerCanvas: HTMLCanvasElement;
  private baseCanvas: HTMLCanvasElement;
  private mosaicCache = new Map<EditStroke, HTMLCanvasElement>();

  private drawing = false;
  private current: EditStroke | null = null;
  private savedFx: {
    rotation: number;
    flipH: boolean;
    flipV: boolean;
    invert: boolean;
    gamma: number;
  } | null = null;
  private saving = false;

  constructor(app: App) {
    this.app = app;
    this.viewer = app.viewer;
    this.overlay = document.getElementById("edit-overlay")!;
    this.toolbar = document.getElementById("edit-toolbar")!;
    this.layerCanvas = document.createElement("canvas");
    this.baseCanvas = document.createElement("canvas");
    this.buildToolbar();
    this.wireOverlay();
  }

  // ---------- toolbar ----------

  private buildToolbar() {
    const t = this.toolbar;
    t.innerHTML = "";
    for (const tool of TOOLS) {
      const b = mkBtn(`ed-tool-${tool}`, EDIT_ICONS[tool], TOOL_LABELS[tool]);
      b.dataset.tool = tool;
      b.onclick = () => this.setTool(tool);
      t.appendChild(b);
    }
    t.appendChild(mkSep());

    const color = document.createElement("input");
    color.type = "color";
    color.id = "ed-color";
    color.className = "ed-color";
    color.title = "颜色";
    color.value = this.color;
    color.oninput = () => {
      this.color = color.value;
    };
    // release focus after picking so global shortcuts (Esc etc.) work again
    color.onchange = () => color.blur();
    t.appendChild(color);

    const size = document.createElement("input");
    size.type = "range";
    size.id = "ed-size";
    size.className = "ed-size";
    size.min = "2";
    size.max = "48";
    size.step = "1";
    size.value = String(Math.round(this.sizeRel * 1500));
    size.title = "笔触大小";
    size.oninput = () => {
      this.sizeRel = parseInt(size.value) / 1500;
    };
    size.onchange = () => size.blur();
    t.appendChild(size);
    t.appendChild(mkSep());

    const undo = mkBtn("ed-undo", EDIT_ICONS.undo, "撤销 (Ctrl+Z)");
    undo.onclick = () => this.undo();
    t.appendChild(undo);
    const redo = mkBtn("ed-redo", EDIT_ICONS.redo, "重做 (Ctrl+Y)");
    redo.onclick = () => this.redo();
    t.appendChild(redo);
    t.appendChild(mkSep());

    const cancel = mkBtn("ed-cancel", EDIT_ICONS.cancel, "退出编辑 (Esc)");
    cancel.onclick = () => void this.app.exitEditRequest();
    t.appendChild(cancel);
    const save = mkBtn("ed-save", EDIT_ICONS.save, "保存 (Ctrl+S)");
    save.onclick = () => void this.save(true);
    t.appendChild(save);
    const saveAs = mkBtn("ed-saveas", EDIT_ICONS.saveAs, "另存为");
    saveAs.onclick = () => void this.save(false);
    t.appendChild(saveAs);

    this.updateButtons();
  }

  private setTool(tool: EditTool) {
    this.tool = tool;
    for (const b of this.toolbar.querySelectorAll<HTMLButtonElement>("[data-tool]")) {
      b.classList.toggle("tool-active", b.dataset.tool === tool);
    }
  }

  private updateButtons() {
    const undo = document.getElementById("ed-undo") as HTMLButtonElement | null;
    const redo = document.getElementById("ed-redo") as HTMLButtonElement | null;
    if (undo) undo.disabled = this.undoStack.length === 0;
    if (redo) redo.disabled = this.redoStack.length === 0;
  }

  // ---------- enter / exit ----------

  enter(meta: LoadMeta) {
    const bmp = this.viewer.getSourceBitmap();
    if (!bmp) return;
    this.meta = meta;
    this.sourceBmp = bmp;
    this.srcW = bmp.width;
    this.srcH = bmp.height;
    // lock the view transform to identity while editing: annotations are
    // authored against the raw image and restored on exit.
    this.savedFx = {
      rotation: this.viewer.rotation,
      flipH: this.viewer.flipH,
      flipV: this.viewer.flipV,
      invert: this.viewer.invert,
      gamma: this.viewer.gamma,
    };
    this.viewer.setRotation(0);
    this.viewer.setFlipH(false);
    this.viewer.setFlipV(false);
    this.viewer.setInvert(false);
    this.viewer.setGamma(1);

    this.strokes = [];
    this.undoStack = [];
    this.redoStack = [];
    this.mosaicCache.clear();
    this.layerCanvas.width = this.srcW;
    this.layerCanvas.height = this.srcH;
    this.baseCanvas.width = this.srcW;
    this.baseCanvas.height = this.srcH;

    this.active = true;
    this.setTool("pen");
    this.viewer.setEditLayer(this.layerCanvas);
    this.viewer.requestRender();
    this.onStateChange?.(true);
  }

  exit() {
    if (!this.active) return;
    this.active = false;
    this.drawing = false;
    this.current = null;
    this.strokes = [];
    this.undoStack = [];
    this.redoStack = [];
    this.mosaicCache.clear();
    this.meta = null;
    const lctx = this.layerCanvas.getContext("2d")!;
    lctx.clearRect(0, 0, this.layerCanvas.width, this.layerCanvas.height);
    this.viewer.setEditLayer(null);
    if (this.savedFx) {
      this.viewer.setRotation(this.savedFx.rotation);
      this.viewer.setFlipH(this.savedFx.flipH);
      this.viewer.setFlipV(this.savedFx.flipV);
      this.viewer.setInvert(this.savedFx.invert);
      this.viewer.setGamma(this.savedFx.gamma);
      this.savedFx = null;
    }
    this.viewer.requestRender();
    this.onStateChange?.(false);
  }

  isDirty(): boolean {
    return this.strokes.length > 0 || this.current !== null;
  }

  // ---------- undo / redo ----------

  private snapshot(): EditStroke[] {
    return this.strokes.map((s) => ({
      ...s,
      points: s.points.map((p) => ({ x: p.x, y: p.y })),
    }));
  }

  undo() {
    if (!this.active || this.undoStack.length === 0) return;
    this.redoStack.push(this.snapshot());
    this.strokes = this.undoStack.pop()!;
    this.mosaicCache.clear();
    this.renderBase();
    this.updateButtons();
  }

  redo() {
    if (!this.active || this.redoStack.length === 0) return;
    this.undoStack.push(this.snapshot());
    this.strokes = this.redoStack.pop()!;
    this.mosaicCache.clear();
    this.renderBase();
    this.updateButtons();
  }

  private commitStroke(st: EditStroke) {
    if (st.points.length === 0) return;
    if (st.tool === "rect") {
      // discard clicks / sub-pixel drags that never formed a real box
      if (st.points.length < 2) return;
      const dx = Math.abs(st.points[0].x - st.points[1].x);
      const dy = Math.abs(st.points[0].y - st.points[1].y);
      if (dx < 0.002 && dy < 0.002) return;
    }
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 64) this.undoStack.shift();
    this.redoStack = [];
    this.strokes.push(st);
    this.renderBase();
    this.updateButtons();
  }

  // ---------- rendering ----------

  private renderBase() {
    const ctx = this.baseCanvas.getContext("2d")!;
    ctx.clearRect(0, 0, this.srcW, this.srcH);
    for (const st of this.strokes) this.drawStroke(ctx, st, this.srcW, this.srcH, true);
    this.compose();
  }

  private compose() {
    const ctx = this.layerCanvas.getContext("2d")!;
    ctx.clearRect(0, 0, this.srcW, this.srcH);
    ctx.drawImage(this.baseCanvas, 0, 0);
    if (this.current) this.drawStroke(ctx, this.current, this.srcW, this.srcH, true);
    this.viewer.requestRender();
  }

  private tracePath(ctx: CanvasRenderingContext2D, pts: { x: number; y: number }[], W: number, H: number) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x * W, pts[0].y * H);
    if (pts.length === 1) {
      // single tap → dot: a tiny segment with round caps renders as a circle
      ctx.lineTo(pts[0].x * W + 0.01, pts[0].y * H);
    }
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x * W, pts[i].y * H);
  }

  private drawStroke(
    ctx: CanvasRenderingContext2D,
    st: EditStroke,
    W: number,
    H: number,
    useCache: boolean
  ) {
    if (st.points.length === 0) return;
    const lw = Math.max(1, st.size * W);
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (st.tool === "eraser") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "#000";
      ctx.lineWidth = lw;
      this.tracePath(ctx, st.points, W, H);
      ctx.stroke();
    } else if (st.tool === "pen") {
      ctx.strokeStyle = st.color;
      ctx.lineWidth = lw;
      this.tracePath(ctx, st.points, W, H);
      ctx.stroke();
    } else if (st.tool === "highlighter") {
      ctx.globalAlpha = 0.45;
      ctx.strokeStyle = st.color;
      ctx.lineWidth = lw * 3;
      this.tracePath(ctx, st.points, W, H);
      ctx.stroke();
    } else if (st.tool === "rect") {
      this.drawRect(ctx, st, W, H);
    } else {
      this.drawMosaic(ctx, st, W, H, useCache);
    }
    ctx.restore();
  }

  /** annotation box: subtle fill + solid border (two corners in st.points) */
  private drawRect(ctx: CanvasRenderingContext2D, st: EditStroke, W: number, H: number) {
    if (st.points.length < 2) return;
    const a = st.points[0];
    const b = st.points[1];
    const x0 = Math.min(a.x, b.x) * W;
    const y0 = Math.min(a.y, b.y) * H;
    const x1 = Math.max(a.x, b.x) * W;
    const y1 = Math.max(a.y, b.y) * H;
    const lw = Math.max(1, st.size * W);
    ctx.globalAlpha = 0.15;
    ctx.fillStyle = st.color;
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = st.color;
    ctx.lineWidth = lw;
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  }

  /** pixelates the source image and reveals it through a stroke-shaped mask */
  private drawMosaic(
    ctx: CanvasRenderingContext2D,
    st: EditStroke,
    W: number,
    H: number,
    useCache: boolean
  ) {
    if (!this.sourceBmp) return;
    const block = Math.max(2, st.size * W);
    let small: HTMLCanvasElement | undefined = useCache ? this.mosaicCache.get(st) : undefined;
    if (!small) {
      small = document.createElement("canvas");
      small.width = Math.max(1, Math.round(W / block));
      small.height = Math.max(1, Math.round(H / block));
      const sctx = small.getContext("2d")!;
      sctx.imageSmoothingEnabled = true;
      sctx.drawImage(this.sourceBmp, 0, 0, small.width, small.height);
      if (useCache) this.mosaicCache.set(st, small);
    }
    // pixelated full-size version
    const full = document.createElement("canvas");
    full.width = W;
    full.height = H;
    const fctx = full.getContext("2d")!;
    fctx.imageSmoothingEnabled = false;
    fctx.drawImage(small, 0, 0, W, H);
    // stroke-shaped mask
    const mask = document.createElement("canvas");
    mask.width = W;
    mask.height = H;
    const mctx = mask.getContext("2d")!;
    mctx.strokeStyle = "#fff";
    mctx.lineWidth = Math.max(2, st.size * W) * 1.15;
    mctx.lineCap = "round";
    mctx.lineJoin = "round";
    this.tracePath(mctx, st.points, W, H);
    mctx.stroke();
    fctx.globalCompositeOperation = "destination-in";
    fctx.drawImage(mask, 0, 0);
    ctx.drawImage(full, 0, 0);
  }

  // ---------- pointer input ----------

  private wireOverlay() {
    const ov = this.overlay;
    ov.addEventListener("pointerdown", (e) => {
      if (!this.active || e.button !== 0) return;
      e.preventDefault();
      ov.setPointerCapture(e.pointerId);
      const p = this.toNorm(e);
      if (!p) return;
      this.drawing = true;
      this.current = { tool: this.tool, color: this.color, size: this.sizeRel, points: [p] };
      this.compose();
    });
    ov.addEventListener("pointermove", (e) => {
      if (!this.active || !this.drawing || !this.current) return;
      const p = this.toNorm(e);
      if (!p) return;
      if (this.current.tool === "rect") {
        // rubber-band: the rectangle always keeps exactly two corners
        this.current.points = [this.current.points[0], p];
        this.compose();
        return;
      }
      const pts = this.current.points;
      const last = pts[pts.length - 1];
      const dx = p.x - last.x;
      const dy = p.y - last.y;
      if (dx * dx + dy * dy < 1e-6) return; // ~1px minimum spacing
      pts.push(p);
      this.compose();
    });
    const finish = () => {
      if (!this.drawing) return;
      this.drawing = false;
      const st = this.current;
      this.current = null;
      if (st) this.commitStroke(st);
    };
    ov.addEventListener("pointerup", finish);
    ov.addEventListener("pointercancel", finish);
    ov.addEventListener("contextmenu", (e) => e.preventDefault());
    // wheel still zooms while editing (anchor = cursor)
    ov.addEventListener(
      "wheel",
      (e) => {
        if (!this.active) return;
        e.preventDefault();
        const rect = ov.getBoundingClientRect();
        const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 300 : 1;
        const delta = Math.max(-150, Math.min(150, e.deltaY * unit));
        this.viewer.wheelZoom(delta, e.clientX - rect.left, e.clientY - rect.top);
      },
      { passive: false }
    );
  }

  private toNorm(e: PointerEvent): { x: number; y: number } | null {
    const rect = this.overlay.getBoundingClientRect();
    return this.viewer.stageToNorm(e.clientX - rect.left, e.clientY - rect.top);
  }

  // ---------- saving ----------

  async save(overwrite: boolean) {
    if (!this.active || !this.meta || this.saving) return;
    // commit an in-flight stroke so Ctrl+S never loses it
    if (this.drawing && this.current) {
      this.drawing = false;
      const st = this.current;
      this.current = null;
      this.commitStroke(st);
    }
    if (this.strokes.length === 0) {
      this.app.toast("没有可保存的编辑内容");
      return;
    }

    let target = this.meta.path;
    const origFormat = this.meta.format;
    if (overwrite && !REENCODABLE.has(origFormat)) {
      this.app.toast(
        `${origFormat.toUpperCase()} 格式不支持覆盖保存，已打开另存为（建议 JPG/PNG/WEBP）`
      );
      overwrite = false;
    }

    if (overwrite) {
      const ok = await confirmDialog(
        "保存修改",
        `覆盖保存将永久修改原文件，无法撤销：\n${target}\n\n是否继续？`
      );
      if (!ok) return;
    } else {
      const m = this.meta;
      const dot = m.name.lastIndexOf(".");
      const base = dot > 0 ? m.name.slice(0, dot) : m.name;
      const ext = REENCODABLE.has(origFormat) && dot > 0 ? m.name.slice(dot) : ".png";
      const sepIdx = Math.max(m.path.lastIndexOf("/"), m.path.lastIndexOf("\\"));
      const dir = sepIdx > 0 ? m.path.slice(0, sepIdx + 1) : "";
      const sel = await dialogSave({
        title: "另存为",
        defaultPath: dir + base + "_edited" + ext,
        filters: [{ name: "图像", extensions: ["jpg", "jpeg", "png", "webp"] }],
      });
      if (typeof sel !== "string") return;
      target = sel;
    }

    const ext = target.slice(target.lastIndexOf(".") + 1).toLowerCase();
    if (!["jpg", "jpeg", "jfif", "png", "webp"].includes(ext)) {
      this.app.toast("仅支持保存为 JPG / PNG / WEBP 格式");
      return;
    }

    this.saving = true;
    try {
      const b64 = await this.renderToBase64(target);
      await invoke("write_image_file", { path: target, data: b64 });
      if (overwrite) {
        this.app.toast("已保存");
        const path = this.meta.path;
        this.exit();
        await this.app.reloadAfterSave(path);
      } else {
        const name = target.slice(Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\")) + 1);
        this.app.toast(`已另存为：${name}`);
      }
    } catch (e) {
      this.app.toast(String(e));
    } finally {
      this.saving = false;
    }
  }

  /**
   * Renders image (full resolution, same EXIF orientation as the preview)
   * plus all strokes into an encoded file, returned as base64.
   */
  private async renderToBase64(targetPath: string): Promise<string> {
    if (!this.meta) throw new Error("没有打开的图像");
    const s = getSettings();
    const resp = await invoke<ArrayBuffer>("load_image", {
      path: this.meta.path,
      maxW: 0,
      maxH: 0,
      filter: "lanczos",
      exifRotation: s.exifRotation,
    });
    const dv = new DataView(resp);
    const metaLen = dv.getUint32(0, true);
    const meta: LoadMeta = JSON.parse(new TextDecoder().decode(resp.slice(4, 4 + metaLen)));
    const W = meta.width;
    const H = meta.height;
    if (W === 0 || H === 0) throw new Error("图像尺寸无效");

    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d")!;
    const rgba = new Uint8ClampedArray(resp, 4 + metaLen, W * H * 4);
    const imgData = ctx.createImageData(W, H);
    imgData.data.set(rgba);
    ctx.putImageData(imgData, 0, 0);
    // strokes are normalized → they scale uniformly to the full resolution
    for (const st of this.strokes) this.drawStroke(ctx, st, W, H, false);

    const isJpeg = /^(jpe?g|jfif)$/i.test(extOf(targetPath));
    const isWebp = extOf(targetPath) === "webp";
    const mime = isJpeg ? "image/jpeg" : isWebp ? "image/webp" : "image/png";
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, mime, 0.92));
    if (!blob) throw new Error("图像编码失败");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return bytesToBase64(bytes);
  }
}

function extOf(path: string): string {
  return path.slice(path.lastIndexOf(".") + 1).toLowerCase();
}
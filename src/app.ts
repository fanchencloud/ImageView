import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { AppSettings, FolderEntry, LoadMeta, ViewMode } from "./types";
import { MODE_ORDER, formatSize } from "./types";
import { getSettings, saveSettings } from "./settings";
import { Viewer, type GifSource } from "./viewer";
import { Editor } from "./editor";

const IMAGE_EXTS = ["jpg", "jpeg", "jfif", "png", "gif", "bmp", "webp", "tif", "tiff", "ico", "hdr", "dds", "tga"];
const PREVIEW_CAP = 4096; // max delivered dimension for fast navigation
const HIGHRES_CAP = 8192; // max delivered dimension for 1:1 viewing

interface CacheEntry {
  meta: LoadMeta;
  bitmap: ImageBitmap;
  gif?: GifSource;
}

export class App {
  viewer: Viewer;
  editor: Editor;
  files: string[] = [];
  index = -1;
  folder = "";
  meta: LoadMeta | null = null;

  private cache = new Map<string, CacheEntry>();
  private loadSeq = 0;
  private upgraded = new Set<string>();
  private upgradeTimer: number | null = null;
  private slideTimer: number | null = null;
  private boundsSaveTimer: number | null = null;

  // UI hooks (wired by ui.ts / main.ts)
  onStatusUpdate: () => void = () => {};
  onMetaChange: (meta: LoadMeta | null) => void = () => {};
  onFilesChange: () => void = () => {};
  toast: (msg: string) => void = () => {};
  onSlideshowChange: () => void = () => {};
  /** edit mode started/stopped (UI swaps the toolbars) */
  onEditChange: (active: boolean) => void = () => {};

  constructor(private stage: HTMLElement) {
    this.viewer = new Viewer(document.getElementById("canvas") as HTMLCanvasElement, stage);
    this.viewer.onZoomChange = () => this.onStatusUpdate();
    this.editor = new Editor(this);
    this.editor.onStateChange = (active) => this.onEditChange(active);
    const win = getCurrentWindow();
    win.onResized(() => this.scheduleBoundsSave());
    win.onMoved(() => this.scheduleBoundsSave());
  }

  // ---------- opening ----------

  async openPath(path: string) {
    let kind = "missing";
    try {
      kind = await invoke<string>("path_kind", { path });
    } catch {
      /* ignore */
    }
    if (kind === "dir") return this.openFolder(path);
    if (kind === "missing") {
      this.toast(`路径不存在: ${path}`);
      return;
    }
    const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const dir = i > 0 ? path.slice(0, i) : ".";
    const name = path.slice(i + 1);
    if (!this.isImageExt(name)) {
      this.toast(`不支持的文件类型: ${name}`);
      return;
    }
    await this.openFolder(dir, path);
  }

  private isImageExt(name: string): boolean {
    const i = name.lastIndexOf(".");
    if (i < 0) return false;
    return IMAGE_EXTS.includes(name.slice(i + 1).toLowerCase());
  }

  async openDialog() {
    const sel = await dialogOpen({
      multiple: false,
      directory: false,
      title: "打开图像",
      filters: [{ name: "图像", extensions: IMAGE_EXTS }],
    });
    if (typeof sel === "string") await this.openPath(sel);
  }

  async openFolderDialog() {
    const sel = await dialogOpen({
      multiple: false,
      directory: true,
      title: "打开文件夹",
      defaultPath: this.folder || getSettings().lastFolder || undefined,
    });
    if (typeof sel === "string") await this.openFolder(sel);
  }

  async openFolder(dir: string, firstFile?: string) {
    if (this.editor.active) {
      this.toast("编辑中：请先保存或按 Esc 退出编辑");
      return;
    }
    const s = getSettings();
    let entries: FolderEntry[] = [];
    try {
      entries = await invoke<FolderEntry[]>("scan_folder", {
        path: dir,
        sortBy: s.sortBy,
        descending: s.sortDescending,
      });
    } catch (e) {
      this.toast(String(e));
      return;
    }
    this.folder = dir;
    this.files = entries.map((e) => e.path);
    this.index = -1;
    this.meta = null;
    this.onFilesChange();
    void saveSettings({ lastFolder: dir });
    if (this.files.length === 0) {
      this.meta = null;
      this.index = -1;
      this.viewer.setSource(null);
      this.onMetaChange(null);
      this.toast("此文件夹中没有图像文件");
      this.onStatusUpdate();
      return;
    }
    let idx = 0;
    if (firstFile) {
      const i = this.files.indexOf(firstFile);
      if (i >= 0) idx = i;
    }
    await this.gotoClamped(idx, idx >= this.index ? 1 : -1);
  }

  // ---------- navigation ----------

  private stepSize(): number {
    const m = this.viewer.getMode();
    return m === "dualL2R" || m === "dualR2L" ? 2 : 1;
  }

  async next(viaSlide = false) {
    const len = this.files.length;
    if (len === 0) return;
    const s = getSettings();
    let idx = this.index + this.stepSize();
    if (idx >= len) {
      if (viaSlide && s.slideshowLoop) {
        idx = 0;
      } else {
        if (viaSlide && !s.slideshowLoop) {
          this.stopSlideshow();
          this.toast("幻灯片已停止");
        } else {
          this.toast("最后一张图片");
        }
        return;
      }
    }
    await this.gotoClamped(idx, 1);
  }

  async prev(viaSlide = false) {
    const len = this.files.length;
    if (len === 0) return;
    const s = getSettings();
    let idx = this.index - this.stepSize();
    if (idx < 0) {
      if (viaSlide && s.slideshowLoop) {
        idx = len - 1;
      } else {
        if (viaSlide && !s.slideshowLoop) {
          this.stopSlideshow();
          this.toast("幻灯片已停止");
        } else {
          this.toast("第一张图片");
        }
        return;
      }
    }
    await this.gotoClamped(idx, -1);
  }

  async first() {
    if (this.files.length === 0) return;
    await this.gotoClamped(0, -1);
  }

  async last() {
    if (this.files.length === 0) return;
    await this.gotoClamped(this.files.length - 1, 1);
  }

  async jump(delta: number) {
    if (this.files.length === 0) return;
    const idx = Math.min(Math.max(this.index + delta, 0), this.files.length - 1);
    await this.gotoClamped(idx, delta > 0 ? 1 : -1);
  }

  async randomJump(dir: 1 | -1) {
    if (this.files.length < 2) return;
    let i = this.index;
    while (i === this.index) i = Math.floor(Math.random() * this.files.length);
    await this.gotoClamped(i, dir);
  }

  async nextFolder() {
    await this.switchFolder(1);
  }

  async prevFolder() {
    await this.switchFolder(-1);
  }

  private async switchFolder(dir: 1 | -1) {
    if (!this.folder) return;
    try {
      const folders = await invoke<string[]>("list_sibling_image_folders", {
        path: this.meta?.path || this.folder,
      });
      if (folders.length < 2) {
        this.toast(dir > 0 ? "没有下一个文件夹" : "没有上一个文件夹");
        return;
      }
      const cur = folders.indexOf(this.folder);
      const ni = cur + dir;
      if (ni < 0 || ni >= folders.length) {
        this.toast(dir > 0 ? "已经是最后一个文件夹" : "已经是第一个文件夹");
        return;
      }
      await this.openFolder(folders[ni]);
    } catch (e) {
      this.toast(String(e));
    }
  }

  private async gotoClamped(idx: number, fxDir: number) {
    if (this.editor.active) {
      this.toast("编辑中：请先保存或按 Esc 退出编辑");
      return;
    }
    if (this.files.length === 0) return;
    const target = Math.min(Math.max(idx, 0), this.files.length - 1);
    if (target === this.index && this.meta) return;

    const s = getSettings();
    const path = this.files[target];
    this.index = target;
    this.onFilesChange();

    if (s.pageFx !== "none" && this.viewer.hasImage()) {
      this.viewer.beginPageFx(s.pageFx, fxDir);
    }
    await this.loadAndShow(path);
    this.prefetchNext();
    this.maybeUpgradeResolution();
  }

  // ---------- loading ----------

  private previewMax(): { w: number; h: number } {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.min(Math.round(this.stage.clientWidth * dpr), PREVIEW_CAP);
    const h = Math.min(Math.round(this.stage.clientHeight * dpr), PREVIEW_CAP);
    return { w: Math.max(w, 64), h: Math.max(h, 64) };
  }

  async loadAndShow(path: string) {
    // No loading indicator by design: the previous image stays on screen
    // until the new one is fully ready, then swaps in. The seq guard keeps
    // abandoned (superseded) loads from overwriting the latest one.
    const seq = ++this.loadSeq;
    const s = getSettings();
    const cached = this.cache.get(path);
    if (cached) {
      if (seq !== this.loadSeq) return;
      this.showEntry(cached);
      return;
    }
    try {
      let entry: CacheEntry;
      if (path.toLowerCase().endsWith(".gif")) {
        entry = await this.loadGif(path);
      } else {
        const { w, h } = this.previewMax();
        entry = await this.loadStill(path, w, h, s.interpolation, s.exifRotation);
      }
      if (seq !== this.loadSeq) return;
      this.cacheSet(path, entry);
      this.showEntry(entry);
    } catch (e) {
      if (seq !== this.loadSeq) return;
      this.toast(String(e));
      this.meta = null;
      this.onMetaChange(null);
      this.onStatusUpdate();
    }
  }

  private async bitmapFromRgba(rgba: Uint8ClampedArray, w: number, h: number): Promise<ImageBitmap> {
    const tmp = document.createElement("canvas");
    tmp.width = w;
    tmp.height = h;
    const ctx = tmp.getContext("2d")!;
    const imgData = ctx.createImageData(w, h);
    imgData.data.set(rgba);
    ctx.putImageData(imgData, 0, 0);
    return createImageBitmap(tmp);
  }

  private async loadStill(
    path: string,
    maxW: number,
    maxH: number,
    filter: string,
    exifRotation: boolean
  ): Promise<CacheEntry> {
    const resp = await invoke<ArrayBuffer>("load_image", { path, maxW, maxH, filter, exifRotation });
    const dv = new DataView(resp);
    const metaLen = dv.getUint32(0, true);
    const meta: LoadMeta = JSON.parse(new TextDecoder().decode(resp.slice(4, 4 + metaLen)));
    const rgba = new Uint8ClampedArray(resp, 4 + metaLen, meta.width * meta.height * 4);
    const bitmap = await this.bitmapFromRgba(rgba, meta.width, meta.height);
    return { meta, bitmap };
  }

  private async loadGif(path: string): Promise<CacheEntry> {
    const { w, h } = this.previewMax();
    const s = getSettings();
    const resp = await invoke<ArrayBuffer>("load_gif_frames", {
      path,
      maxW: w,
      maxH: h,
      filter: s.interpolation,
    });
    const dv = new DataView(resp);
    const metaLen = dv.getUint32(0, true);
    const meta: LoadMeta = JSON.parse(new TextDecoder().decode(resp.slice(4, 4 + metaLen)));
    let off = 4 + metaLen;
    const count = dv.getUint32(off, true);
    off += 4;
    const frames: ImageBitmap[] = [];
    const delays: number[] = [];
    for (let i = 0; i < count; i++) {
      const delay = dv.getUint32(off, true);
      const fw = dv.getUint32(off + 4, true);
      const fh = dv.getUint32(off + 8, true);
      off += 12;
      const rgba = new Uint8ClampedArray(resp, off, fw * fh * 4);
      off += fw * fh * 4;
      frames.push(await this.bitmapFromRgba(rgba, fw, fh));
      delays.push(delay);
    }
    meta.frameCount = count;
    return { meta, bitmap: frames[0], gif: { frames, delays } };
  }

  private showEntry(entry: CacheEntry, keepView = false) {
    this.meta = entry.meta;
    this.onMetaChange(entry.meta);
    this.viewer.setSource(entry.bitmap, entry.gif ?? null, keepView);
    this.updateNeighbor();
    this.onStatusUpdate();
  }

  private updateNeighbor() {
    const m = this.viewer.getMode();
    if (m !== "dualL2R" && m !== "dualR2L") {
      this.viewer.setNeighbor(null);
      return;
    }
    const ni = m === "dualL2R" ? this.index + 1 : this.index - 1;
    if (ni < 0 || ni >= this.files.length) {
      this.viewer.setNeighbor(null);
      return;
    }
    const np = this.files[ni];
    const cached = this.cache.get(np);
    if (cached) {
      this.viewer.setNeighbor(cached.bitmap);
      return;
    }
    this.viewer.setNeighbor(null);
    const { w, h } = this.previewMax();
    const s = getSettings();
    this.loadStill(np, w, h, s.interpolation, s.exifRotation)
      .then((e) => {
        this.cacheSet(np, e);
        const cur = this.viewer.getMode();
        const off = cur === "dualL2R" ? 1 : -1;
        if (cur === m && this.files[this.index + off] === np) {
          this.viewer.setNeighbor(e.bitmap);
        }
      })
      .catch(() => {});
  }

  private prefetchNext() {
    const ni = this.index + this.stepSize();
    if (ni >= this.files.length || ni < 0) return;
    const np = this.files[ni];
    if (this.cache.has(np) || np.toLowerCase().endsWith(".gif")) return;
    const { w, h } = this.previewMax();
    const s = getSettings();
    this.loadStill(np, w, h, s.interpolation, s.exifRotation)
      .then((e) => this.cacheSet(np, e))
      .catch(() => {});
  }

  /** re-request at higher resolution when viewing near 1:1 */
  private maybeUpgradeResolution() {
    if (this.upgradeTimer) clearTimeout(this.upgradeTimer);
    this.upgradeTimer = window.setTimeout(() => {
      const m = this.viewer.getMode();
      const percent = this.viewer.getZoomPercent();
      const needFull = m === "actual" || percent >= 96;
      if (!needFull || !this.meta || !this.meta.downscaled) return;
      if (this.editor.active) return; // never swap the source mid-edit
      if (this.upgraded.has(this.meta.path)) return;
      this.upgraded.add(this.meta.path);
      const path = this.meta.path;
      const s = getSettings();
      this.loadStill(path, HIGHRES_CAP, HIGHRES_CAP, s.interpolation, s.exifRotation)
        .then((e) => {
          if (this.meta?.path !== path) return;
          this.cacheSet(path, e);
          this.showEntry(e, true); // keep current view
        })
        .catch(() => {});
    }, 450);
  }

  private cacheSet(path: string, entry: CacheEntry) {
    this.cache.set(path, entry);
    if (this.cache.size > 4) {
      const first = this.cache.keys().next().value;
      if (first !== undefined && first !== path) {
        const old = this.cache.get(first);
        old?.bitmap.close();
        old?.gif?.frames.forEach((f) => f.close());
        this.cache.delete(first);
      }
    }
  }

  // ---------- mode & view ----------

  async setViewMode(mode: ViewMode) {
    this.viewer.setMode(mode);
    void saveSettings({ viewMode: mode });
    this.updateNeighbor();
    this.onStatusUpdate();
    this.maybeUpgradeResolution();
  }

  async cycleViewMode() {
    const cur = this.viewer.getMode();
    const i = MODE_ORDER.indexOf(cur);
    await this.setViewMode(MODE_ORDER[(i + 1) % MODE_ORDER.length]);
  }

  async refreshFolder() {
    if (!this.folder) return;
    const cur = this.meta?.path;
    await this.openFolder(this.folder, cur);
  }

  // ---------- slideshow ----------

  startSlideshow() {
    const s = getSettings();
    if (s.slideshowInterval <= 0) return;
    this.stopSlideshowSilent();
    const tick = () => {
      const st = getSettings();
      if (st.slideshowRandom) {
        void this.randomJump(1);
      } else {
        void this.next(true);
      }
      this.slideTimer = window.setTimeout(tick, st.slideshowInterval * 1000);
    };
    this.slideTimer = window.setTimeout(tick, s.slideshowInterval * 1000);
    this.onSlideshowChange();
  }

  private stopSlideshowSilent() {
    if (this.slideTimer !== null) {
      clearTimeout(this.slideTimer);
      this.slideTimer = null;
    }
  }

  stopSlideshow() {
    this.stopSlideshowSilent();
    this.onSlideshowChange();
  }

  toggleSlideshow() {
    const s = getSettings();
    if (s.slideshowInterval > 0 && this.slideTimer !== null) {
      this.stopSlideshow();
      this.toast("停止幻灯片");
    } else if (s.slideshowInterval > 0) {
      this.startSlideshow();
      this.toast(`幻灯片放映：${s.slideshowInterval} 秒`);
    } else {
      void saveSettings({ slideshowInterval: 5 });
      this.startSlideshow();
      this.toast("幻灯片放映：5 秒");
    }
  }

  async setSlideshowInterval(sec: number) {
    await saveSettings({ slideshowInterval: sec });
    if (sec <= 0) {
      this.stopSlideshow();
      this.toast("停止幻灯片");
    } else {
      this.startSlideshow();
      this.toast(`幻灯片放映：${sec} 秒`);
    }
  }

  // ---------- edit mode (experimental) ----------

  async enterEdit() {
    if (this.editor.active) return;
    if (!this.meta || !this.viewer.hasImage()) {
      this.toast("请先打开一张图片");
      return;
    }
    if (this.meta.animated) {
      this.toast("GIF 暂不支持编辑");
      return;
    }
    const m = this.viewer.getMode();
    if (m === "dualL2R" || m === "dualR2L") {
      this.toast("双页模式下暂不支持编辑");
      return;
    }
    this.editor.enter(this.meta);
    this.toast("编辑模式：拖动绘制 · 滚轮缩放 · Esc 退出");
  }

  async exitEditRequest() {
    if (!this.editor.active) return;
    if (this.editor.isDirty()) {
      const ok = await confirmDialog("退出编辑", "有未保存的修改，退出后将全部丢失。\n确定退出吗？");
      if (!ok) return;
    }
    this.editor.exit();
  }

  /** after an overwrite save: drop the stale cache and reload the file */
  async reloadAfterSave(path: string) {
    this.cacheDelete(path);
    this.upgraded.delete(path);
    await this.loadAndShow(path);
  }

  // ---------- file operations ----------

  async deleteCurrent() {
    if (!this.meta) return;
    const path = this.meta.path;
    const ok = await confirmDialog("删除", `是否将该文件删除至回收站？\n${path}`);
    if (!ok) return;
    try {
      await invoke("delete_to_trash", { path });
      this.cacheDelete(path);
      this.toast("已删除");
      const wasLast = this.index >= this.files.length - 1;
      this.files = this.files.filter((p) => p !== path);
      this.onFilesChange();
      if (this.files.length === 0) {
        this.meta = null;
        this.index = -1;
        this.viewer.setSource(null);
        this.onMetaChange(null);
        this.onStatusUpdate();
        return;
      }
      this.index = Math.min(this.index, this.files.length - 1);
      if (wasLast) this.index = Math.max(0, this.index - 1);
      await this.loadAndShow(this.files[this.index]);
    } catch (e) {
      this.toast(String(e));
    }
  }

  private cacheDelete(path: string) {
    const e = this.cache.get(path);
    e?.bitmap.close();
    e?.gif?.frames.forEach((f) => f.close());
    this.cache.delete(path);
  }

  async copyCurrentImage() {
    if (!this.meta) return;
    try {
      await invoke("copy_image_to_clipboard", { path: this.meta.path });
      this.toast("已复制到剪贴板");
    } catch (e) {
      const msg = String(e);
      if (msg.includes("WINDOWS_PATH_FALLBACK")) {
        try {
          await writeText(this.meta.path);
          this.toast("已复制文件路径到剪贴板");
        } catch {
          this.toast("复制失败");
        }
      } else {
        this.toast(msg);
      }
    }
  }

  async copyExifText() {
    if (!this.meta) return;
    const m = this.meta;
    const lines = [
      `文件名: ${m.name}`,
      `尺寸: ${m.origWidth} x ${m.origHeight}`,
      `格式: ${m.format.toUpperCase()}`,
      `大小: ${formatSize(m.fileSize)}`,
      `修改时间: ${m.modified}`,
      ...m.exif.map((e) => `${e.label}: ${e.value}`),
    ];
    try {
      await writeText(lines.join("\n"));
      this.toast("已复制图片/EXIF 信息");
    } catch {
      this.toast("复制失败");
    }
  }

  async setWallpaper() {
    if (!this.meta) return;
    try {
      await invoke("set_wallpaper", { path: this.meta.path });
      this.toast("已设为桌面背景");
    } catch (e) {
      this.toast(String(e));
    }
  }

  // ---------- window ----------

  private scheduleBoundsSave() {
    if (this.boundsSaveTimer) clearTimeout(this.boundsSaveTimer);
    this.boundsSaveTimer = window.setTimeout(async () => {
      try {
        const win = getCurrentWindow();
        const size = await win.innerSize();
        const pos = await win.outerPosition();
        await saveSettings({ windowBounds: [pos.x, pos.y, size.width, size.height] });
      } catch {
        /* ignore */
      }
    }, 800);
  }

  async toggleFullscreen() {
    const el = document.getElementById("stage-wrap")!;
    if (!document.fullscreenElement) {
      await el.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
  }

  // ---------- startup ----------

  async init() {
    const s = getSettings();
    this.viewer.setMode(s.viewMode);
    this.viewer.setStretchSmall(s.stretchSmall);

    let paths: string[] = [];
    try {
      paths = await invoke<string[]>("take_pending_paths");
    } catch {
      /* ignore */
    }
    await listen("imageview://open-paths", async () => {
      try {
        const p = await invoke<string[]>("take_pending_paths");
        if (p.length) await this.openPath(p[p.length - 1]);
      } catch {
        /* ignore */
      }
    });

    if (paths.length > 0) {
      await this.openPath(paths[paths.length - 1]);
    }
    // A fresh launch deliberately does NOT restore lastFolder — the empty
    // hint (drag & drop / F2 / F) is shown instead. lastFolder is still kept
    // in settings and used as the folder-dialog's initial directory.
    this.onStatusUpdate();
  }
}

// ---------- confirm dialog (shared with ui.ts) ----------
let confirmResolver: ((v: boolean) => void) | null = null;

export function confirmDialog(title: string, body: string): Promise<boolean> {
  const modal = document.getElementById("confirm-modal")!;
  document.getElementById("confirm-title")!.textContent = title;
  const bodyEl = document.getElementById("confirm-body")!;
  bodyEl.textContent = "";
  body.split("\n").forEach((line) => {
    const div = document.createElement("div");
    div.textContent = line;
    bodyEl.appendChild(div);
  });
  modal.classList.remove("hidden");
  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

export function resolveConfirm(v: boolean) {
  document.getElementById("confirm-modal")!.classList.add("hidden");
  confirmResolver?.(v);
  confirmResolver = null;
}

export type { AppSettings };
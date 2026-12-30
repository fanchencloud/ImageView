import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { AppSettings, LoadMeta, ViewMode } from "./types";
import { MODE_ORDER, formatSize } from "./types";
import { getSettings, saveSettings } from "./settings";
import { Viewer } from "./viewer";
import { ImageCache, dispose, type CacheEntry } from "./cache";

const IMAGE_EXTS = ["jpg", "jpeg", "jfif", "png", "gif", "bmp", "webp", "tif", "tiff", "ico", "hdr", "dds", "tga"];
const PREVIEW_CAP = 4096; // max delivered dimension for fast navigation
const HIGHRES_CAP = 8192; // max delivered dimension for 1:1 viewing

export class App {
  viewer: Viewer;
  files: string[] = [];
  index = -1;
  folder = "";
  meta: LoadMeta | null = null;

  private cache = new ImageCache();
  private folderSeq = 0;
  private upgrading = new WeakSet<LoadMeta>();
  private loadSeq = 0;
  private upgradeTimer: number | null = null;
  private slideTimer: number | null = null;
  private boundsSaveTimer: number | null = null;

  // UI hooks (wired by ui.ts / main.ts)
  onZoomUpdate: (percent: number) => void = () => {};
  onStatusUpdate: () => void = () => {};
  onMetaChange: (meta: LoadMeta | null) => void = () => {};
  onFilesChange: () => void = () => {};
  toast: (msg: string) => void = () => {};
  onSlideshowChange: () => void = () => {};

  constructor(private stage: HTMLElement) {
    this.viewer = new Viewer(document.getElementById("canvas") as HTMLCanvasElement, stage);
    this.viewer.onZoomChange = (percent) => {
      this.onZoomUpdate(percent);
      this.maybeUpgradeResolution();
    };
    const win = getCurrentWindow();
    win.onResized(() => this.scheduleBoundsSave());
    win.onMoved(() => this.scheduleBoundsSave());
  }

  // ---------- opening ----------

  async openPath(path: string) {
    const seq = ++this.folderSeq;
    try {
      const [dir, file] = await invoke<[string, string | null]>("resolve_path", { path });
      if (seq === this.folderSeq) await this.openFolder(dir, file ?? undefined);
    } catch (e) {
      if (seq === this.folderSeq) this.toast(String(e));
    }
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
    const s = getSettings();
    const seq = ++this.folderSeq;
    let files: string[];
    try {
      files = await invoke<string[]>("scan_folder", {
        path: dir,
        sortBy: s.sortBy,
        descending: s.sortDescending,
      });
    } catch (e) {
      if (seq === this.folderSeq) this.toast(String(e));
      return;
    }
    if (seq !== this.folderSeq) return;
    const idx = firstFile ? files.indexOf(firstFile) : 0;
    if (idx < 0) {
      this.toast(`未找到图像: ${firstFile}`);
      return;
    }
    this.resetImages();
    this.folder = dir;
    this.files = files;
    this.index = -1;
    this.onFilesChange();
    if (s.lastFolder !== dir) void saveSettings({ lastFolder: dir });
    if (files.length === 0) {
      this.stopSlideshow();
      this.toast("此文件夹中没有图像文件");
      return;
    }
    await this.gotoClamped(idx, 1);
  }

  private resetImages() {
    ++this.loadSeq;
    this.meta = null;
    this.viewer.setSource(null);
    this.cache.clear();
    this.onMetaChange(null);
  }

  async changeDecodeSettings(patch: Partial<Pick<AppSettings, "interpolation" | "exifRotation">>) {
    void saveSettings(patch);
    this.resetImages();
    if (this.index >= 0) await this.gotoClamped(this.index, 1);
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
    let idx = this.index > 0 ? Math.max(0, this.index - this.stepSize()) : -1;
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
    const last = this.files.length - 1;
    await this.gotoClamped(last - last % this.stepSize(), 1);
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
      const seq = ++this.folderSeq;
      const folders = await invoke<string[]>("list_sibling_image_folders", {
        path: this.folder,
      });
      if (seq !== this.folderSeq) return;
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
    if (this.files.length === 0) return;
    const target = Math.min(Math.max(idx, 0), this.files.length - 1);
    if (target === this.index && this.meta?.path === this.files[target]) return;

    const s = getSettings();
    const path = this.files[target];
    this.index = target;
    this.onFilesChange();

    const seq = ++this.loadSeq;
    try {
      const entry = await this.preview(path);
      if (seq !== this.loadSeq || !entry) return;
      if (s.pageFx !== "none" && this.viewer.hasImage()) {
        this.viewer.beginPageFx(s.pageFx, fxDir);
      }
      this.showEntry(entry);
      this.prefetchNext();
    } catch (e) {
      if (seq !== this.loadSeq) return;
      this.meta = null;
      this.viewer.setSource(null);
      this.onMetaChange(null);
      this.toast(String(e));
    } finally {
      this.trimCache();
    }
  }

  // ---------- loading ----------

  private previewMax(): { w: number; h: number } {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.min(Math.round(this.stage.clientWidth * dpr), PREVIEW_CAP);
    const h = Math.min(Math.round(this.stage.clientHeight * dpr), PREVIEW_CAP);
    return { w: Math.max(w, 64), h: Math.max(h, 64) };
  }

  private neighborPath() {
    return this.stepSize() === 2 ? this.files[this.index + 1] : undefined;
  }

  private trimCache() {
    const target = this.files[this.index];
    const neighbor = this.neighborPath();
    this.cache.trim(entry => this.viewer.usesBitmap(entry.bitmap) ||
      entry.meta.path === target || entry.meta.path === neighbor);
  }

  private preview(path: string, asNeighbor = false) {
    const gif = path.toLowerCase().endsWith(".gif");
    const poster = asNeighbor && gif;
    // A dual-page GIF poster must never satisfy a request for the animation.
    const key = poster ? path + "\0poster" : path;
    const wanted = () => {
      if (poster) return path === this.neighborPath();
      return path === this.files[this.index] || (!gif && (
        path === this.neighborPath() || path === this.files[this.index + this.stepSize()]
      ));
    };
    return this.cache.load(key, () => {
      if (gif && !poster) return this.loadGif(path);
      const { w, h } = this.previewMax();
      const s = getSettings();
      return this.loadStill(path, w, h, s.interpolation, s.exifRotation);
    }, wanted);
  }

  private bitmapFromRgba(rgba: Uint8ClampedArray<ArrayBuffer>, w: number, h: number) {
    return createImageBitmap(new ImageData(rgba, w, h));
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
    try {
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
    } catch (error) {
      frames.forEach(frame => frame.close());
      throw error;
    }
    meta.frameCount = count;
    return { meta, bitmap: frames[0], gif: { frames, delays } };
  }

  private showEntry(entry: CacheEntry, keepView = false) {
    this.meta = entry.meta;
    this.viewer.setSource(entry.bitmap, entry.gif ?? null, keepView, entry.meta);
    this.onMetaChange(entry.meta);
    this.updateNeighbor();
  }

  private updateNeighbor() {
    const path = this.neighborPath();
    const seq = this.loadSeq;
    this.viewer.setNeighbor(null);
    if (!path || !this.meta) {
      this.trimCache();
      return;
    }
    void this.preview(path, true)
      .then(entry => {
        if (entry && seq === this.loadSeq && path === this.neighborPath()) {
          this.viewer.setNeighbor(entry.bitmap, entry.meta);
        }
      })
      .catch(() => {}) // An unreadable neighbor must not hide the main page.
      .finally(() => this.trimCache());
  }

  private prefetchNext() {
    const path = this.files[this.index + this.stepSize()];
    if (!path || path.toLowerCase().endsWith(".gif")) return;
    void this.preview(path).catch(() => {}).finally(() => this.trimCache());
  }

  private maybeUpgradeResolution() {
    if (this.upgradeTimer !== null) {
      clearTimeout(this.upgradeTimer);
      this.upgradeTimer = null;
    }
    const meta = this.meta;
    if (!meta?.downscaled || meta.animated || this.upgrading.has(meta)) return;
    const available = Math.max(meta.width, meta.height);
    const needed = Math.max(meta.origWidth, meta.origHeight) * this.viewer.getZoomPercent() / 100;
    if (available >= HIGHRES_CAP || needed <= available + 1) return;

    this.upgradeTimer = window.setTimeout(async () => {
      this.upgradeTimer = null;
      const wanted = () => this.meta === meta && this.files[this.index] === meta.path;
      if (!wanted()) return;
      this.upgrading.add(meta);
      const s = getSettings();
      try {
        const entry = await this.cache.decode(
          () => this.loadStill(meta.path, HIGHRES_CAP, HIGHRES_CAP, s.interpolation, s.exifRotation),
          wanted
        );
        if (!entry) return;
        if (!wanted()) {
          dispose(entry);
          return;
        }
        this.showEntry(entry, true);
        this.cache.put(meta.path, entry);
        this.trimCache();
      } catch {
        // Keep the preview. A later zoom or navigation can retry.
      } finally {
        this.upgrading.delete(meta);
      }
    }, 450);
  }

  // ---------- mode & view ----------

  async setViewMode(mode: ViewMode) {
    this.viewer.setMode(mode);
    void saveSettings({ viewMode: mode });
    this.updateNeighbor();
    this.onStatusUpdate();
  }

  async cycleViewMode() {
    const cur = this.viewer.getMode();
    const i = MODE_ORDER.indexOf(cur);
    await this.setViewMode(MODE_ORDER[(i + 1) % MODE_ORDER.length]);
  }

  async refreshFolder() {
    if (!this.folder) return;
    const cur = this.files[this.index];
    await this.openFolder(this.folder, cur);
  }

  // ---------- slideshow ----------

  startSlideshow() {
    const s = getSettings();
    if (s.slideshowInterval <= 0) return;
    this.stopSlideshowSilent();
    const tick = async () => {
      const timer = this.slideTimer;
      const st = getSettings();
      if (st.slideshowRandom) {
        await this.randomJump(1);
      } else {
        await this.next(true);
      }
      if (timer === null || timer !== this.slideTimer) return;
      this.slideTimer = window.setTimeout(tick, st.slideshowInterval * 1000);
    };
    this.slideTimer = window.setTimeout(tick, s.slideshowInterval * 1000);
    this.onSlideshowChange();
  }

  get slideshowRunning() {
    return this.slideTimer !== null;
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
    void saveSettings({ slideshowInterval: sec });
    if (sec <= 0) {
      this.stopSlideshow();
      this.toast("停止幻灯片");
    } else {
      this.startSlideshow();
      this.toast(`幻灯片放映：${sec} 秒`);
    }
  }

  // ---------- file operations ----------

  async deleteCurrent() {
    if (!this.meta || this.meta.path !== this.files[this.index] || confirmResolver) return;
    this.stopSlideshow();
    const path = this.meta.path;
    const ok = await confirmDialog("删除", `是否将该文件删除至回收站？\n${path}`);
    if (!ok || this.meta?.path !== path || this.files[this.index] !== path) return;
    try {
      await invoke("delete_to_trash", { path });
      this.toast("已删除");
      const removed = this.files.indexOf(path);
      if (removed < 0) return;
      const selected = this.files[this.index];
      this.files.splice(removed, 1);
      this.resetImages();
      this.index = -1;
      this.onFilesChange();
      if (this.files.length) {
        await this.gotoClamped(selected === path ? removed : this.files.indexOf(selected), 1);
      }
    } catch (e) {
      this.toast(String(e));
    }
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
        if (await win.isMaximized() || await win.isMinimized() || document.fullscreenElement) return;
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

    const openPending = async () => {
      try {
        const paths = await invoke<string[]>("take_pending_paths");
        if (paths.length) await this.openPath(paths[paths.length - 1]);
      } catch (e) {
        this.toast(String(e));
      }
    };
    // Subscribe before draining so a second instance cannot slip between them.
    await listen("imageview://open-paths", openPending);
    await openPending();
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
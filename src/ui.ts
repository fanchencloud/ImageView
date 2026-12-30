import { getCurrentWindow } from "@tauri-apps/api/window";
import type { App } from "./app";
import { getSettings, saveSettings } from "./settings";
import type { LoadMeta, PageFx, SortBy, ViewMode } from "./types";
import { MODE_LABELS, formatSize } from "./types";
import { resolveConfirm } from "./app";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// Side paging zones: single clicks in the left/right PAGING_ZONE fractions
// of the stage page prev/next (when 单击两侧翻页 is on). Double-clicks inside
// these zones must NOT maximize the window — rapid side clicks are paging
// gestures, and the browser's dblclick would otherwise fire as a side effect.
const PAGING_ZONE = 0.2;

// Pending delayed-close timer for context-menu submenus (module scope so a
// freshly opened menu can cancel a stale timer from the previous one).
let cmCloseTimer: number | null = null;

// ---------- inline SVG icons ----------
const ICONS: Record<string, string> = {
  open: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 6a1 1 0 0 1 1-1h4l2 2h6a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6z"/></svg>',
  folder: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 5a1 1 0 0 1 1-1h4l2 2h6a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5z"/></svg>',
  prev: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 4l-6 6 6 6"/></svg>',
  next: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M8 4l6 6-6 6"/></svg>',
  zoomIn: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="9" cy="9" r="5.5"/><path d="M13.5 13.5L17 17M9 6.8v4.4M6.8 9h4.4"/></svg>',
  zoomOut: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="9" cy="9" r="5.5"/><path d="M13.5 13.5L17 17M6.8 9h4.4"/></svg>',
  rotL: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5 8a6 6 0 1 1 1.5 5.5"/><path d="M5 4v4h4"/></svg>',
  rotR: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M15 8a6 6 0 1 0-1.5 5.5"/><path d="M15 4v4h-4"/></svg>',
  flipH: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M10 3v14M6 7l-3 3 3 3M14 7l3 3-3 3" stroke-dasharray="2 1.6"/></svg>',
  play: '<svg viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l8 5-8 5V5z"/></svg>',
  stop: '<svg viewBox="0 0 20 20" fill="currentColor"><rect x="6" y="6" width="8" height="8" rx="1"/></svg>',
  exif: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="10" cy="10" r="7"/><path d="M10 9v5M10 6.2v.2"/></svg>',
  wallpaper: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="4" width="14" height="10" rx="1"/><path d="M3 11l4-3 3 2 4-4 3 3"/></svg>',
  trash: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10M8.5 9v4M11.5 9v4"/></svg>',
  pin: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 3h4l-1 5 3 3H6l3-3-1-5zM10 11v6"/></svg>',
  gear: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="10" cy="10" r="2.6"/><path d="M10 3v2M10 15v2M3 10h2M15 10h2M5 5l1.4 1.4M13.6 13.6L15 15M15 5l-1.4 1.4M6.4 13.6L5 15"/></svg>',
  help: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="10" cy="10" r="7"/><path d="M8 8a2 2 0 1 1 2.6 1.9c-.5.2-.6.6-.6 1.1M10 14v.2"/></svg>',
};

function btn(id: string, icon: string, title: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = "tb-btn";
  b.id = id;
  b.title = title;
  b.innerHTML = icon;
  return b;
}

function sep(): HTMLElement {
  const d = document.createElement("div");
  d.className = "tb-sep";
  return d;
}

export class UI {
  private app: App;
  private toolbar: HTMLElement;
  private hideTimer: number | null = null;
  private toastTimer: number | null = null;
  exifVisible = false;
  immersive = false;
  private lastTitle = "";

  constructor(app: App) {
    this.app = app;
    this.toolbar = $("toolbar");
    this.buildToolbar();
    this.buildEmptyHint();
    this.wireWindowControls();
    this.wireToolbarHover();
    this.wireStageMouse();
    this.wireDragDrop();
    this.wireModals();

    app.onZoomUpdate = percent => {
      $("st-zoom").textContent = app.meta ? `${percent.toFixed(0)}%` : "";
    };
    app.onStatusUpdate = () => this.updateStatus();
    app.onMetaChange = (m) => this.onMetaChange(m);
    app.onFilesChange = () => this.updateStatus();
    app.toast = (msg) => this.toast(msg);
    app.onSlideshowChange = () => this.updateSlideshowBtn();

    this.updateStatus();
    this.updateSlideshowBtn();
    if (getSettings().toolbarMode === "hover") {
      // one-time discovery: reveal the toolbar briefly on startup, then hide
      this.toolbar.classList.remove("hidden-ui");
      this.hideTimer = window.setTimeout(() => {
        this.hideTimer = null;
        this.toolbar.classList.add("hidden-ui");
      }, 2600);
    } else {
      this.showToolbar();
    }
  }

  // ---------- toolbar ----------

  private buildToolbar() {
    const t = this.toolbar;
    t.innerHTML = "";
    const a = this.app;

    t.appendChild(btn("tb-open", ICONS.open, "打开图片 (F2)"));
    t.appendChild(btn("tb-folder", ICONS.folder, "打开文件夹 (F)"));
    t.appendChild(sep());
    t.appendChild(btn("tb-prev", ICONS.prev, "上一张 (←)"));
    t.appendChild(btn("tb-next", ICONS.next, "下一张 (→)"));
    t.appendChild(sep());
    t.appendChild(btn("tb-zoomout", ICONS.zoomOut, "缩小 (-)"));
    t.appendChild(btn("tb-zoomin", ICONS.zoomIn, "放大 (+)"));
    const modeBtn = btn("tb-mode", "", "切换浏览方式");
    modeBtn.id = "tb-mode";
    const label = document.createElement("span");
    label.id = "tb-mode-label";
    label.textContent = MODE_LABELS[getSettings().viewMode];
    modeBtn.appendChild(label);
    t.appendChild(modeBtn);
    t.appendChild(sep());
    t.appendChild(btn("tb-rotl", ICONS.rotL, "逆时针旋转 (Alt+←)"));
    t.appendChild(btn("tb-rotr", ICONS.rotR, "顺时针旋转 (Alt+→)"));
    t.appendChild(btn("tb-fliph", ICONS.flipH, "水平翻转 (Ctrl+M)"));
    t.appendChild(sep());
    t.appendChild(btn("tb-slide", ICONS.play, "幻灯片放映"));
    t.appendChild(btn("tb-exif", ICONS.exif, "EXIF 信息 (Tab)"));
    t.appendChild(btn("tb-wall", ICONS.wallpaper, "设为桌面壁纸"));
    t.appendChild(btn("tb-del", ICONS.trash, "删除 (Del)"));
    t.appendChild(btn("tb-pin", ICONS.pin, "总在最前端"));
    t.appendChild(sep());
    t.appendChild(btn("tb-gear", ICONS.gear, "设置 (F5)"));
    t.appendChild(btn("tb-help", ICONS.help, "热键帮助 (F1)"));

    $("tb-open").onclick = () => void a.openDialog();
    $("tb-folder").onclick = () => void a.openFolderDialog();
    $("tb-prev").onclick = () => void a.prev();
    $("tb-next").onclick = () => void a.next();
    $("tb-zoomin").onclick = () => a.viewer.zoomIn();
    $("tb-zoomout").onclick = () => a.viewer.zoomOut();
    $("tb-mode").onclick = () => void a.cycleViewMode();
    $("tb-rotl").onclick = () => a.viewer.rotateBy(-90);
    $("tb-rotr").onclick = () => a.viewer.rotateBy(90);
    $("tb-fliph").onclick = () => a.viewer.setFlipH(!a.viewer.flipH);
    $("tb-slide").onclick = () => a.toggleSlideshow();
    $("tb-exif").onclick = () => this.toggleExif();
    $("tb-wall").onclick = () => void a.setWallpaper();
    $("tb-del").onclick = () => void a.deleteCurrent();
    $("tb-pin").onclick = () => {
      const s = getSettings();
      void saveSettings({ alwaysOnTop: !s.alwaysOnTop });
      $("tb-pin").classList.toggle("active", !s.alwaysOnTop);
      this.toast(!s.alwaysOnTop ? "总在最前端：开" : "总在最前端：关");
    };
    $("tb-gear").onclick = () => this.openSettings();
    $("tb-help").onclick = () => this.openHelp();

    $("tb-pin").classList.toggle("active", getSettings().alwaysOnTop);
  }

  private buildEmptyHint() {
    const stage = $("stage");
    const hint = document.createElement("div");
    hint.id = "empty-hint";
    hint.innerHTML =
      '<div class="big">拖放图片或文件夹到此处</div><div class="small">F2 打开图片 · F 打开文件夹 · F1 查看热键</div>';
    stage.appendChild(hint);
  }

  // ---------- toolbar visibility ----------

  showToolbar() {
    if (this.immersive) return;
    if (getSettings().toolbarMode === "always") {
      this.toolbar.classList.remove("hidden-ui");
      if (this.hideTimer) {
        clearTimeout(this.hideTimer);
        this.hideTimer = null;
      }
    }
    // In "hover" mode the toolbar is revealed exclusively by the hover-strip
    // handlers (wireToolbarHover); generic mouse/wheel activity no longer
    // pops it up.
  }

  private wireToolbarHover() {
    const wrap = $("stage-wrap");
    const STRIP_H = 48; // hover band height along the top edge of the stage
    const show = () => {
      this.toolbar.classList.remove("hidden-ui");
      if (this.hideTimer) {
        clearTimeout(this.hideTimer);
        this.hideTimer = null;
      }
    };
    const scheduleHide = () => {
      if (this.immersive || getSettings().toolbarMode !== "hover") return;
      if (this.hideTimer) return;
      this.hideTimer = window.setTimeout(() => {
        this.hideTimer = null;
        this.toolbar.classList.add("hidden-ui");
      }, 400);
    };
    // Coordinate-based hover detection on purpose: an absolutely positioned
    // strip element would sit above the stage and swallow its mouse/wheel
    // events (panning, zoom, click paging would die in the top band).
    window.addEventListener("mousemove", (e) => {
      if (this.immersive || getSettings().toolbarMode !== "hover") return;
      const wr = wrap.getBoundingClientRect();
      const inZone =
        e.clientY >= wr.top &&
        e.clientY < wr.top + STRIP_H &&
        e.clientX >= wr.left &&
        e.clientX < wr.right;
      let over = inZone;
      if (!over && !this.toolbar.classList.contains("hidden-ui")) {
        const r = this.toolbar.getBoundingClientRect();
        over =
          e.clientX >= r.left &&
          e.clientX <= r.right &&
          e.clientY >= r.top &&
          e.clientY <= r.bottom;
      }
      if (over) show();
      else scheduleHide();
    });
    // pointer leaving the window entirely → treat as leaving the zone
    document.addEventListener("mouseleave", scheduleHide);
  }

  toggleImmersive() {
    this.immersive = !this.immersive;
    document.body.classList.toggle("immersive", this.immersive);
    if (this.immersive) {
      this.toolbar.classList.add("hidden-ui");
      if (this.hideTimer) {
        clearTimeout(this.hideTimer);
        this.hideTimer = null;
      }
    } else {
      this.showToolbar();
    }
    this.toast(this.immersive ? "沉浸式模式：开（按 ` 键退出）" : "沉浸式模式：关");
  }

  // ---------- status ----------

  updateStatus() {
    const a = this.app;
    const m = a.meta;
    $("st-file").textContent = m ? m.name : a.folder || "";
    $("st-index").textContent =
      a.files.length > 0 && m ? `${a.index + 1} / ${a.files.length}` : "";
    $("st-dims").textContent = m ? `${m.origWidth} × ${m.origHeight}` : "";
    const pct = a.viewer.getZoomPercent();
    $("st-zoom").textContent = m ? `${pct.toFixed(0)}%` : "";
    $("st-info").textContent = m
      ? `${m.format.toUpperCase()} · ${formatSize(m.fileSize)} · ${m.modified}`
      : "";
    // empty hint visibility
    const hint = $("empty-hint");
    if (hint) hint.style.display = a.viewer.hasImage() ? "none" : "block";
    // title
    const title = m ? `${m.name} - ImageView` : "ImageView";
    if (title !== this.lastTitle) {
      this.lastTitle = title;
      void getCurrentWindow().setTitle(title);
    }
    // mode label
    const label = $("tb-mode-label");
    if (label) label.textContent = MODE_LABELS[a.viewer.getMode()];
  }

  private onMetaChange(_m: LoadMeta | null) {
    this.updateStatus();
    if (this.exifVisible) this.renderExif();
  }

  // ---------- EXIF panel ----------

  toggleExif() {
    this.exifVisible = !this.exifVisible;
    $("exif-panel").classList.toggle("hidden", !this.exifVisible);
    if (this.exifVisible) this.renderExif();
  }

  private renderExif() {
    const body = $("exif-body");
    body.innerHTML = "";
    const m = this.app.meta;
    if (!m) {
      body.innerHTML = '<div class="exif-row"><span class="exif-value">没有打开的图像</span></div>';
      return;
    }
    const rows: [string, string][] = [
      ["文件名", m.name],
      ["尺寸", `${m.origWidth} × ${m.origHeight}`],
      ["格式", m.format.toUpperCase()],
      ["大小", formatSize(m.fileSize)],
      ["修改时间", m.modified],
    ];
    if (m.animated) rows.push(["动画帧数", String(m.frameCount)]);
    for (const e of m.exif) rows.push([e.label, e.value]);
    for (const [label, value] of rows) {
      const row = document.createElement("div");
      row.className = "exif-row";
      const l = document.createElement("span");
      l.className = "exif-label";
      l.textContent = label;
      const v = document.createElement("span");
      v.className = "exif-value";
      v.textContent = value;
      row.appendChild(l);
      row.appendChild(v);
      body.appendChild(row);
    }
  }

  // ---------- toast ----------

  toast(msg: string) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => t.classList.add("hidden"), 2200);
  }

  // ---------- slideshow indicator ----------

  private updateSlideshowBtn() {
    const b = $("tb-slide");
    if (!b) return;
    const running = this.app.slideshowRunning;
    b.innerHTML = running ? ICONS.stop : ICONS.play;
    b.classList.toggle("active", running);
    b.title = running ? "停止幻灯片 (Ctrl+0)" : "幻灯片放映";
  }

  // ---------- window controls ----------

  private wireWindowControls() {
    const win = getCurrentWindow();
    $("btn-min").onclick = () => void win.minimize();
    $("btn-max").onclick = () => void win.toggleMaximize();
    $("btn-close").onclick = () => void win.close();
  }

  // ---------- stage mouse ----------

  private wireStageMouse() {
    const stage = $("stage");
    const a = this.app;

    // wheel: zoom or paging
    stage.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const s = getSettings();
        if (s.wheelMode === "paging") {
          if (e.deltaY > 0) void a.next();
          else if (e.deltaY < 0) void a.prev();
        } else {
          const rect = stage.getBoundingClientRect();
          const cx = e.clientX - rect.left;
          const cy = e.clientY - rect.top;
          // normalize delta across devices: line/page modes → px-equivalents
          const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 300 : 1;
          // clamp single-event spikes (momentum/free-spin wheels)
          const delta = Math.max(-150, Math.min(150, e.deltaY * unit));
          a.viewer.wheelZoom(delta, cx, cy);
        }
        this.showToolbar();
      },
      { passive: false }
    );

    // drag to pan + click zones
    let dragging = false;
    let moved = false;
    let lastX = 0;
    let lastY = 0;
    let downX = 0;
    let downY = 0;

    stage.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      dragging = true;
      moved = false;
      lastX = downX = e.clientX;
      lastY = downY = e.clientY;
      stage.classList.add("panning");
    });

    window.addEventListener("mousemove", (e) => {
      this.showToolbar();
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      if (Math.abs(e.clientX - downX) > 4 || Math.abs(e.clientY - downY) > 4) moved = true;
      if (moved) a.viewer.panBy(dx, dy);
    });

    window.addEventListener("mouseup", (e) => {
      if (!dragging) return;
      dragging = false;
      stage.classList.remove("panning");
      if (!moved && e.button === 0) {
        // click: side paging or toggle toolbar
        const s = getSettings();
        const rect = stage.getBoundingClientRect();
        const x = (e.clientX - rect.left) / rect.width;
        if (s.clickSidesPaging && a.viewer.hasImage()) {
          if (x < PAGING_ZONE) void a.prev();
          else if (x > 1 - PAGING_ZONE) void a.next();
          else this.showToolbar();
        } else {
          this.showToolbar();
        }
      }
    });

    // double click: maximize/restore — but NOT inside the side paging zones.
    // With 单击两侧翻页 on, rapid side clicks are paging gestures; the browser
    // still fires dblclick for them, which would unexpectedly maximize the
    // window. The centre band keeps the classic double-click-to-maximize.
    stage.addEventListener("dblclick", (e) => {
      const s = getSettings();
      if (s.clickSidesPaging) {
        const rect = stage.getBoundingClientRect();
        const x = (e.clientX - rect.left) / rect.width;
        if (x < PAGING_ZONE || x > 1 - PAGING_ZONE) return;
      }
      void getCurrentWindow().toggleMaximize();
    });

    // context menu
    stage.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.showContextMenu(e.clientX, e.clientY);
    });

    // resize observer for canvas
    const ro = new ResizeObserver(() => {
      a.viewer.requestRender();
    });
    ro.observe(stage);
  }

  // ---------- context menu ----------

  showContextMenu(clientX: number, clientY: number) {
    const menu = $("context-menu");
    const a = this.app;
    const v = a.viewer;
    const s = getSettings();
    menu.innerHTML = "";

    type CmRow = {
      label: string;
      action: () => void;
      check?: boolean;
      key?: string;
      danger?: boolean;
    };
    type CmSubEntry = CmRow | { sep: true };

    const hideMenu = () => this.hideContextMenu();
    const closeSubs = () => {
      menu.querySelectorAll(".cm-submenu").forEach((el) => el.remove());
      menu.querySelectorAll(".sub-open").forEach((el) => el.classList.remove("sub-open"));
    };

    // Delay closing on mouseleave so the pointer can cross the small gap
    // between a parent item and its floating submenu.
    const cancelClose = () => {
      if (cmCloseTimer !== null) {
        window.clearTimeout(cmCloseTimer);
        cmCloseTimer = null;
      }
    };
    cancelClose();
    menu.onmouseenter = cancelClose;
    menu.onmouseleave = () => {
      cancelClose();
      cmCloseTimer = window.setTimeout(() => {
        cmCloseTimer = null;
        closeSubs();
      }, 180);
    };

    const makeSep = () => {
      const d = document.createElement("div");
      d.className = "cm-sep";
      return d;
    };

    const makeRow = (
      label: string,
      opts: { check?: boolean; key?: string; danger?: boolean; arrow?: boolean },
      onClick?: () => void
    ) => {
      const el = document.createElement("div");
      el.className = "cm-item" + (opts.danger ? " danger" : "") + (opts.arrow ? " has-sub" : "");
      const check = document.createElement("span");
      check.className = "cm-check";
      check.textContent = opts.check ? "✓" : "";
      const text = document.createElement("span");
      text.className = "cm-label";
      text.textContent = label;
      el.appendChild(check);
      el.appendChild(text);
      if (opts.key) {
        const k = document.createElement("span");
        k.className = "cm-key";
        k.textContent = opts.key;
        el.appendChild(k);
      }
      if (opts.arrow) {
        const ar = document.createElement("span");
        ar.className = "cm-arrow";
        ar.textContent = "▸";
        el.appendChild(ar);
      }
      if (onClick) el.onclick = onClick;
      return el;
    };

    const openSubmenu = (anchor: HTMLElement, entries: CmSubEntry[]) => {
      cancelClose();
      closeSubs();
      anchor.classList.add("sub-open");
      const sub = document.createElement("div");
      sub.className = "cm-submenu";
      for (const e of entries) {
        if ("sep" in e) {
          sub.appendChild(makeSep());
          continue;
        }
        sub.appendChild(
          makeRow(
            e.label,
            { check: e.check, key: e.key, danger: e.danger },
            () => {
              hideMenu();
              e.action();
            }
          )
        );
      }
      menu.appendChild(sub);
      const r = anchor.getBoundingClientRect();
      const sw = sub.offsetWidth;
      const sh = sub.offsetHeight;
      let left = r.right + 2;
      if (left + sw > window.innerWidth - 4) left = r.left - sw - 2;
      let top = r.top - 4;
      if (top + sh > window.innerHeight - 4) top = window.innerHeight - sh - 4;
      sub.style.left = `${Math.max(4, left)}px`;
      sub.style.top = `${Math.max(4, top)}px`;
    };

    const subRow = (label: string, entries: CmSubEntry[], key?: string) => {
      const el = makeRow(label, { arrow: true, key });
      el.onmouseenter = () => openSubmenu(el, entries);
      el.onclick = () => openSubmenu(el, entries);
      return el;
    };

    const topRow = (
      label: string,
      action: () => void,
      opts: { check?: boolean; key?: string; danger?: boolean } = {}
    ) => {
      const el = makeRow(label, opts, () => {
        hideMenu();
        action();
      });
      el.onmouseenter = () => closeSubs();
      return el;
    };

    // 顶部图标栏（打开 / 文件夹 / 删除 / 信息 / 帮助 / 设置）
    const topbar = document.createElement("div");
    topbar.className = "cm-topbar";
    const iconBtn = (title: string, icon: string, action: () => void) => {
      const b = document.createElement("button");
      b.className = "cm-icon-btn";
      b.title = title;
      b.innerHTML = icon;
      b.onclick = () => {
        hideMenu();
        action();
      };
      topbar.appendChild(b);
    };
    iconBtn("打开图片 (F2)", ICONS.open, () => void a.openDialog());
    iconBtn("打开文件夹 (F)", ICONS.folder, () => void a.openFolderDialog());
    iconBtn("删除 (Del)", ICONS.trash, () => void a.deleteCurrent());
    iconBtn("图片信息 (Tab)", ICONS.exif, () => this.toggleExif());
    iconBtn("热键帮助 (F1)", ICONS.help, () => this.openHelp());
    iconBtn("设置 (F5)", ICONS.gear, () => this.openSettings());
    menu.appendChild(topbar);
    menu.appendChild(makeSep());

    // 排序方式 ▸
    const sorts: [SortBy, string][] = [
      ["name", "文件名"],
      ["date", "修改日期"],
      ["size", "大小"],
      ["type", "类型"],
    ];
    const sortEntries: CmSubEntry[] = sorts.map(([k, label]) => ({
      label,
      check: s.sortBy === k,
      action: () => {
        void saveSettings({ sortBy: k });
        void a.refreshFolder();
      },
    }));
    sortEntries.push({ sep: true });
    sortEntries.push({
      label: "降序",
      check: s.sortDescending,
      action: () => {
        void saveSettings({ sortDescending: !s.sortDescending });
        void a.refreshFolder();
      },
    });
    menu.appendChild(subRow("排序方式", sortEntries));

    // 旋转图像 ▸
    menu.appendChild(
      subRow("旋转图像", [
        { label: "不旋转", check: v.rotation === 0, key: "Alt+↑", action: () => v.setRotation(0) },
        { label: "逆时针旋转 90°", key: "Alt+←", action: () => v.rotateBy(-90) },
        { label: "顺时针旋转 90°", key: "Alt+→", action: () => v.rotateBy(90) },
        { label: "旋转 180°", check: v.rotation === 180, key: "Alt+↓", action: () => v.setRotation(180) },
      ])
    );

    // 图像处理 ▸
    menu.appendChild(
      subRow("图像处理", [
        { label: "反相", check: v.invert, key: "Ctrl+I", action: () => v.setInvert(!v.invert) },
        { label: "Gamma 补偿...", key: "Ctrl+G", action: () => this.openGamma() },
        { label: "垂直翻转", check: v.flipV, key: "Ctrl+F", action: () => v.setFlipV(!v.flipV) },
        { label: "水平翻转", check: v.flipH, key: "Ctrl+M", action: () => v.setFlipH(!v.flipH) },
      ])
    );

    // 浏览模式 ▸
    const modes: [ViewMode, string][] = [
      ["actual", "原始大小 (100%)"],
      ["fit", "适合窗口"],
      ["fitWidth", "适合宽度"],
      ["dualL2R", "智能双页 (左→右)"],
      ["dualR2L", "智能双页 (右←左)"],
    ];
    const modeEntries: CmSubEntry[] = modes.map(([m, label]) => ({
      label,
      check: v.getMode() === m,
      action: () => void a.setViewMode(m),
    }));
    modeEntries.push({ sep: true });
    modeEntries.push({
      label: "拉伸小图",
      check: s.stretchSmall,
      key: "Z",
      action: () => {
        void saveSettings({ stretchSmall: !s.stretchSmall });
        v.setStretchSmall(!s.stretchSmall);
      },
    });
    menu.appendChild(subRow("浏览模式", modeEntries));

    // 翻页效果 ▸
    const fxs: [PageFx, string][] = [
      ["none", "无效果"],
      ["fade", "淡出"],
      ["slide", "滑动"],
      ["flip", "翻转"],
    ];
    menu.appendChild(
      subRow(
        "翻页效果",
        fxs.map(([fx, label]) => ({
          label,
          check: s.pageFx === fx,
          action: () => {
            void saveSettings({ pageFx: fx });
          },
        }))
      )
    );

    // 幻灯片放映 ▸
    const intervals = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 30, 60];
    const slideEntries: CmSubEntry[] = intervals.map((sec) => ({
      label: sec === 0 ? "停止放映" : `${sec} 秒`,
      check: (a.slideshowRunning ? s.slideshowInterval : 0) === sec,
      key: sec > 0 && sec <= 9 ? `Ctrl+${sec}` : undefined,
      action: () => void a.setSlideshowInterval(sec),
    }));
    slideEntries.push({ sep: true });
    slideEntries.push({
      label: "循环",
      check: s.slideshowLoop,
      action: () => {
        void saveSettings({ slideshowLoop: !s.slideshowLoop });
      },
    });
    slideEntries.push({
      label: "随机",
      check: s.slideshowRandom,
      action: () => {
        void saveSettings({ slideshowRandom: !s.slideshowRandom });
      },
    });
    menu.appendChild(subRow("幻灯片放映", slideEntries));

    menu.appendChild(makeSep());

    // 信息 / 显示
    menu.appendChild(topRow("图片信息", () => this.toggleExif(), { check: this.exifVisible, key: "Tab" }));
    menu.appendChild(topRow("沉浸式模式", () => this.toggleImmersive(), { check: this.immersive, key: "`" }));
    menu.appendChild(makeSep());

    // 文件操作
    menu.appendChild(topRow("复制图像", () => void a.copyCurrentImage(), { key: "Ctrl+C" }));
    menu.appendChild(topRow("复制 EXIF 信息", () => void a.copyExifText(), { key: "Ctrl+Shift+C" }));
    menu.appendChild(topRow("设为桌面壁纸", () => void a.setWallpaper()));
    menu.appendChild(topRow("删除", () => void a.deleteCurrent(), { key: "Del", danger: true }));
    menu.appendChild(makeSep());

    // 其他
    menu.appendChild(topRow("热键帮助", () => this.openHelp(), { key: "F1" }));
    menu.appendChild(topRow("设置...", () => this.openSettings(), { key: "F5" }));
    menu.appendChild(topRow("退出", () => void getCurrentWindow().close(), { key: "X" }));

    // position
    menu.classList.remove("hidden");
    const wrap = $("stage-wrap").getBoundingClientRect();
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    let x = clientX - wrap.left;
    let y = clientY - wrap.top;
    if (x + mw > wrap.width) x = wrap.width - mw - 4;
    if (y + mh > wrap.height) y = wrap.height - mh - 4;
    menu.style.left = `${Math.max(4, x)}px`;
    menu.style.top = `${Math.max(4, y)}px`;
  }

  hideContextMenu() {
    const menu = $("context-menu");
    menu.classList.add("hidden");
    menu.querySelectorAll(".cm-submenu").forEach((el) => el.remove());
    menu.querySelectorAll(".sub-open").forEach((el) => el.classList.remove("sub-open"));
  }

  // ---------- modals ----------

  private wireModals() {
    // close menus on outside click
    window.addEventListener("mousedown", (e) => {
      const menu = $("context-menu");
      if (!menu.classList.contains("hidden") && !menu.contains(e.target as Node)) {
        this.hideContextMenu();
      }
    });

    $("exif-close").onclick = () => this.toggleExif();
    $("settings-close").onclick = () => $("settings-modal").classList.add("hidden");
    $("help-close").onclick = () => $("help-modal").classList.add("hidden");
    $("confirm-yes").onclick = () => resolveConfirm(true);
    $("confirm-no").onclick = () => resolveConfirm(false);

    // gamma
    const slider = $("gamma-slider") as HTMLInputElement;
    const valEl = $("gamma-value");
    slider.oninput = () => {
      const g = parseFloat(slider.value);
      valEl.textContent = g.toFixed(2);
      this.app.viewer.setGamma(g);
    };
    $("gamma-reset").onclick = () => {
      slider.value = "1";
      valEl.textContent = "1.00";
      this.app.viewer.setGamma(1);
    };
    $("gamma-close").onclick = () => $("gamma-modal").classList.add("hidden");
  }

  openGamma() {
    $("gamma-modal").classList.remove("hidden");
  }

  openHelp() {
    const body = $("help-body");
    if (body.childElementCount === 0) {
      const groups: [string, [string, string][]][] = [
        ["浏览导航", [
          ["← / →", "上一张 / 下一张"],
          ["Home / End", "首张 / 末张"],
          ["Ctrl+PageUp/Down", "上/下 10 张"],
          ["Ctrl+Alt+PageUp/Down", "随机跳转"],
          ["[ / ]", "上一个 / 下一个文件夹"],
        ]],
        ["视图", [
          ["0", "原始大小 (100%)"],
          ["9", "适合窗口"],
          ["8", "适合宽度"],
          ["7 / 6", "智能双页 左→右 / 右←左"],
          ["Z", "拉伸小图"],
          ["+ / -", "放大 / 缩小"],
          ["Ctrl + / -", "放大 / 缩小 1%"],
          ["*", "100%"],
          ["Ctrl+K", "锁定缩放"],
          ["鼠标滚轮", "缩放 / 翻页（可在设置切换）"],
          ["拖拽", "平移图片"],
          ["双击", "最大化 / 还原"],
          ["Alt+Enter", "全屏"],
          ["`", "沉浸式模式（隐藏界面）"],
        ]],
        ["图像", [
          ["Alt+↑/↓/←/→", "旋转"],
          ["Ctrl+F / Ctrl+M", "垂直 / 水平翻转"],
          ["Ctrl+I", "反相"],
          ["Ctrl+G", "Gamma 补偿"],
        ]],
        ["文件", [
          ["F2", "打开图片"],
          ["F", "打开文件夹"],
          ["Del", "删除至回收站"],
          ["Ctrl+C", "复制图像"],
          ["Ctrl+Shift+C", "复制 EXIF 信息"],
        ]],
        ["其他", [
          ["Tab", "EXIF 信息"],
          ["Ctrl+0", "停止幻灯片"],
          ["Ctrl+1~9", "幻灯片 1~9 秒"],
          ["F5", "设置"],
          ["F1", "热键帮助"],
          ["X", "退出"],
          ["Esc", "关闭面板 / 退出全屏"],
        ]],
      ];
      for (const [title, rows] of groups) {
        const g = document.createElement("div");
        g.className = "set-group";
        const t = document.createElement("div");
        t.className = "set-group-title";
        t.textContent = title;
        g.appendChild(t);
        const grid = document.createElement("div");
        grid.className = "help-grid";
        for (const [k, d] of rows) {
          const row = document.createElement("div");
          row.className = "help-row";
          row.innerHTML = `<span class="k"></span><span class="d"></span>`;
          row.querySelector(".k")!.textContent = k;
          row.querySelector(".d")!.textContent = d;
          grid.appendChild(row);
        }
        g.appendChild(grid);
        body.appendChild(g);
      }
    }
    $("help-modal").classList.remove("hidden");
  }

  openSettings() {
    this.renderSettings();
    $("settings-modal").classList.remove("hidden");
  }

  private renderSettings() {
    const body = $("settings-body");
    body.innerHTML = "";
    const s = getSettings();
    const a = this.app;

    const group = (title: string) => {
      const g = document.createElement("div");
      g.className = "set-group";
      const t = document.createElement("div");
      t.className = "set-group-title";
      t.textContent = title;
      g.appendChild(t);
      body.appendChild(g);
      return g;
    };
    const row = (g: HTMLElement, label: string, control: HTMLElement) => {
      const r = document.createElement("div");
      r.className = "set-row";
      const l = document.createElement("label");
      l.textContent = label;
      r.appendChild(l);
      r.appendChild(control);
      g.appendChild(r);
      return r;
    };
    const checkbox = (checked: boolean, onChange: (v: boolean) => void) => {
      const c = document.createElement("input");
      c.type = "checkbox";
      c.checked = checked;
      c.onchange = () => onChange(c.checked);
      return c;
    };
    const select = <T extends string>(options: [T, string][], value: T, onChange: (v: T) => void) => {
      const sel = document.createElement("select");
      for (const [v, label] of options) {
        const o = document.createElement("option");
        o.value = v;
        o.textContent = label;
        if (v === value) o.selected = true;
        sel.appendChild(o);
      }
      sel.onchange = () => onChange(sel.value as T);
      return sel;
    };

    // 浏览
    const gView = group("浏览");
    row(gView, "浏览方式", select<ViewMode>(
      [["actual", "原始大小 (100%)"], ["fit", "适合窗口"], ["fitWidth", "适合宽度"], ["dualL2R", "智能双页 (左→右)"], ["dualR2L", "智能双页 (右←左)"]],
      s.viewMode,
      (v) => void a.setViewMode(v)
    ));
    row(gView, "拉伸小图", checkbox(s.stretchSmall, (v) => {
      void saveSettings({ stretchSmall: v });
      a.viewer.setStretchSmall(v);
    }));
    row(gView, "插值算法", select([["bilinear", "Bilinear（快）"], ["bicubic", "Bicubic（慢，高品质）"], ["lanczos", "Lanczos（慢，高品质）"]],
      s.interpolation,
      (v) => void a.changeDecodeSettings({ interpolation: v })
    ));
    row(gView, "翻页效果", select([["none", "无"], ["fade", "淡出"], ["slide", "滑动"], ["flip", "翻转"]],
      s.pageFx,
      (v) => void saveSettings({ pageFx: v })
    ));
    row(gView, "单击两侧翻页", checkbox(s.clickSidesPaging, (v) => void saveSettings({ clickSidesPaging: v })));
    row(gView, "鼠标滚轮", select([["zoom", "缩放"], ["paging", "翻页"]], s.wheelMode, (v) => void saveSettings({ wheelMode: v })));

    // 排序
    const gSort = group("排序");
    row(gSort, "排序方式", select([["name", "文件名"], ["date", "修改日期"], ["size", "大小"], ["type", "类型"]],
      s.sortBy,
      (v) => { void saveSettings({ sortBy: v }); void a.refreshFolder(); }
    ));
    row(gSort, "降序", checkbox(s.sortDescending, (v) => {
      void saveSettings({ sortDescending: v });
      void a.refreshFolder();
    }));

    // 图像
    const gImg = group("图像");
    row(gImg, "根据 EXIF 自动旋转", checkbox(s.exifRotation, (v) => void a.changeDecodeSettings({ exifRotation: v })));

    // 幻灯片
    const gSlide = group("幻灯片");
    row(gSlide, "间隔（秒）", select([["0", "停止"], ["1", "1"], ["2", "2"], ["3", "3"], ["5", "5"], ["10", "10"], ["15", "15"], ["30", "30"], ["60", "60"]],
      String(a.slideshowRunning ? s.slideshowInterval : 0),
      (v) => void a.setSlideshowInterval(parseInt(v))
    ));
    row(gSlide, "循环", checkbox(s.slideshowLoop, (v) => void saveSettings({ slideshowLoop: v })));
    row(gSlide, "随机", checkbox(s.slideshowRandom, (v) => void saveSettings({ slideshowRandom: v })));

    // 窗口
    const gWin = group("窗口");
    row(gWin, "工具栏显示", select([["hover", "鼠标悬停时显示"], ["always", "一直显示"]],
      s.toolbarMode,
      (v) => {
        void saveSettings({ toolbarMode: v });
        if (v === "hover") this.toolbar.classList.add("hidden-ui");
        else this.showToolbar();
      }
    ));
    row(gWin, "总在最前端", checkbox(s.alwaysOnTop, (v) => {
      void saveSettings({ alwaysOnTop: v });
      $("tb-pin").classList.toggle("active", v);
    }));

    // 最近文件夹
    if (s.recentFolders.length > 0) {
      const gRecent = group("最近文件夹");
      for (const f of s.recentFolders.slice(0, 8)) {
        const r = document.createElement("div");
        r.className = "set-row";
        const b = document.createElement("button");
        b.textContent = f;
        b.style.cssText = "flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:var(--panel-2);border:1px solid var(--border);color:var(--text);border-radius:5px;padding:4px 8px;cursor:pointer;font:inherit;";
        b.onclick = () => {
          $("settings-modal").classList.add("hidden");
          void a.openFolder(f);
        };
        r.appendChild(b);
        gRecent.appendChild(r);
      }
    }
  }

  // ---------- drag & drop ----------

  private wireDragDrop() {
    const win = getCurrentWindow();
    win.onDragDropEvent(({ payload }) => {
      if (payload.type === "drop" && payload.paths.length > 0) {
        void this.app.openPath(payload.paths[0]);
      }
    });
  }
}
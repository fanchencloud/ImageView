import { getCurrentWindow } from "@tauri-apps/api/window";
import type { App } from "./app";
import type { UI } from "./ui";
import { getSettings, saveSettings } from "./settings";

function isModalOpen(): boolean {
  return !!document.querySelector(".modal:not(.hidden)");
}

function isTypingTarget(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  const tag = t.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable;
}

function hasTextSelection(): boolean {
  const s = window.getSelection();
  return !!s && !s.isCollapsed && s.toString().length > 0;
}

export function initKeys(app: App, ui: UI) {
  const v = app.viewer;

  window.addEventListener("keydown", (e) => {
    if (isTypingTarget(e)) return;

    const key = e.key;
    const ctrl = e.ctrlKey;
    const alt = e.altKey;
    const shift = e.shiftKey;

    // Esc: close topmost UI
    if (key === "Escape") {
      const menu = document.getElementById("context-menu")!;
      if (!menu.classList.contains("hidden")) {
        ui.hideContextMenu();
        e.preventDefault();
        return;
      }
      for (const id of ["settings-modal", "help-modal", "gamma-modal", "confirm-modal"]) {
        const el = document.getElementById(id)!;
        if (!el.classList.contains("hidden")) {
          el.classList.add("hidden");
          e.preventDefault();
          return;
        }
      }
      if (app.editor.active) {
        e.preventDefault();
        void app.exitEditRequest();
        return;
      }
      if (ui.exifVisible) {
        ui.toggleExif();
        e.preventDefault();
        return;
      }
      if (ui.immersive) {
        ui.toggleImmersive();
        e.preventDefault();
        return;
      }
      if (document.fullscreenElement) {
        void app.toggleFullscreen();
        e.preventDefault();
      }
      return;
    }

    // While a modal is open, ignore other keys
    if (isModalOpen()) return;

    // Edit mode: only the editing shortcuts stay live; every viewer
    // shortcut (navigation, rotation, zoom, …) is swallowed.
    if (app.editor.active) {
      if (ctrl && !alt) {
        if (key === "z" || key === "Z") {
          e.preventDefault();
          if (shift) app.editor.redo();
          else app.editor.undo();
          return;
        }
        if (key === "y" || key === "Y") {
          e.preventDefault();
          app.editor.redo();
          return;
        }
        if (key === "s" || key === "S") {
          e.preventDefault();
          void app.editor.save(true);
          return;
        }
        return; // swallow other Ctrl combos
      }
      return; // swallow everything else while editing
    }

    // Alt+Enter: fullscreen
    if (alt && key === "Enter") {
      e.preventDefault();
      void app.toggleFullscreen();
      return;
    }

    // F-keys
    if (key === "F1") {
      e.preventDefault();
      ui.openHelp();
      return;
    }
    if (key === "F5") {
      e.preventDefault();
      ui.openSettings();
      return;
    }
    if (key === "F2") {
      e.preventDefault();
      void app.openDialog();
      return;
    }

    // Ctrl combinations
    if (ctrl && !alt) {
      switch (key) {
        case "PageDown":
          e.preventDefault();
          void app.jump(10);
          return;
        case "PageUp":
          e.preventDefault();
          void app.jump(-10);
          return;
        case "+":
        case "=":
          e.preventDefault();
          v.zoomStep1(1);
          ui.updateStatus();
          return;
        case "-":
        case "_":
          e.preventDefault();
          v.zoomStep1(-1);
          ui.updateStatus();
          return;
        case "k":
        case "K":
          e.preventDefault();
          v.setZoomLocked(!v.zoomLocked);
          ui.toast(v.zoomLocked ? "锁定缩放：开" : "锁定缩放：关");
          return;
        case "i":
        case "I":
          if (!hasTextSelection()) {
            e.preventDefault();
            v.setInvert(!v.invert);
          }
          return;
        case "g":
        case "G":
          e.preventDefault();
          ui.openGamma();
          return;
        case "f":
        case "F":
          if (!hasTextSelection()) {
            e.preventDefault();
            v.setFlipV(!v.flipV);
          }
          return;
        case "m":
        case "M":
          if (!hasTextSelection()) {
            e.preventDefault();
            v.setFlipH(!v.flipH);
          }
          return;
        case "c":
        case "C": {
          if (hasTextSelection()) return; // let native copy work
          e.preventDefault();
          if (shift) void app.copyExifText();
          else void app.copyCurrentImage();
          return;
        }
        default:
          break;
      }
      // Ctrl+Alt+PageUp/Down: random
      if (ctrl && alt && key === "PageDown") {
        e.preventDefault();
        void app.randomJump(1);
        return;
      }
      if (ctrl && alt && key === "PageUp") {
        e.preventDefault();
        void app.randomJump(-1);
        return;
      }
      // Ctrl+0..9: slideshow
      if (/^[0-9]$/.test(key)) {
        e.preventDefault();
        const sec = parseInt(key);
        void app.setSlideshowInterval(sec);
        return;
      }
      return;
    }

    // Ctrl+Alt random (without ctrl handled above; some layouts)
    if (ctrl && alt) return;

    // Alt combinations: rotation
    if (alt) {
      switch (key) {
        case "ArrowUp":
          e.preventDefault();
          v.setRotation(0);
          return;
        case "ArrowDown":
          e.preventDefault();
          v.setRotation(180);
          return;
        case "ArrowLeft":
          e.preventDefault();
          v.rotateBy(-90);
          return;
        case "ArrowRight":
          e.preventDefault();
          v.rotateBy(90);
          return;
        default:
          return;
      }
    }

    // Tab: EXIF
    if (key === "Tab") {
      e.preventDefault();
      ui.toggleExif();
      return;
    }

    // Navigation
    switch (key) {
      case "ArrowRight":
        e.preventDefault();
        void app.next();
        return;
      case "ArrowLeft":
        e.preventDefault();
        void app.prev();
        return;
      case "Home":
        e.preventDefault();
        void app.first();
        return;
      case "End":
        e.preventDefault();
        void app.last();
        return;
      case "[":
        e.preventDefault();
        void app.prevFolder();
        return;
      case "]":
        e.preventDefault();
        void app.nextFolder();
        return;
      default:
        break;
    }

    // Single keys (no modifiers)
    if (ctrl || alt || shift) return;
    switch (key) {
      case "+":
      case "=":
        e.preventDefault();
        v.zoomIn();
        ui.updateStatus();
        return;
      case "-":
      case "_":
        e.preventDefault();
        v.zoomOut();
        ui.updateStatus();
        return;
      case "*":
        e.preventDefault();
        v.setZoomPercent(100);
        ui.updateStatus();
        return;
      case "0":
        e.preventDefault();
        void app.setViewMode("actual");
        return;
      case "9":
        e.preventDefault();
        void app.setViewMode("fit");
        return;
      case "8":
        e.preventDefault();
        void app.setViewMode("fitWidth");
        return;
      case "7":
        e.preventDefault();
        void app.setViewMode("dualL2R");
        return;
      case "6":
        e.preventDefault();
        void app.setViewMode("dualR2L");
        return;
      case "z":
      case "Z": {
        e.preventDefault();
        const s = getSettings();
        void saveSettings({ stretchSmall: !s.stretchSmall });
        v.setStretchSmall(!s.stretchSmall);
        ui.toast(`拉伸小图像：${!s.stretchSmall ? "开" : "关"}`);
        return;
      }
      case "f":
      case "F":
        e.preventDefault();
        void app.openFolderDialog();
        return;
      case "`":
        e.preventDefault();
        ui.toggleImmersive();
        return;
      case "e":
      case "E":
        e.preventDefault();
        void app.enterEdit();
        return;
      case "Delete":
        e.preventDefault();
        void app.deleteCurrent();
        return;
      case "x":
      case "X":
        e.preventDefault();
        void getCurrentWindow().close();
        return;
      default:
        break;
    }
  });
}
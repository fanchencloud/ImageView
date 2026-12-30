import { invoke } from "@tauri-apps/api/core";
import type { AppSettings, ViewMode } from "./types";
import { MODE_ORDER } from "./types";

function defaults(): AppSettings {
  return {
    viewMode: "fit",
    stretchSmall: false,
    interpolation: "lanczos",
    exifRotation: true,
    sortBy: "name",
    sortDescending: false,
    slideshowInterval: 0,
    slideshowLoop: true,
    slideshowRandom: false,
    pageFx: "fade",
    clickSidesPaging: true,
    wheelMode: "zoom",
    toolbarMode: "hover",
    alwaysOnTop: false,
    lastFolder: "",
    recentFolders: [],
    windowBounds: null,
  };
}

let current: AppSettings = defaults();

export function getSettings(): AppSettings {
  return current;
}

function toRust(s: AppSettings): Record<string, unknown> {
  return {
    viewMode: MODE_ORDER.indexOf(s.viewMode),
    stretchSmall: s.stretchSmall,
    interpolation: s.interpolation,
    exifRotation: s.exifRotation,
    sortBy: s.sortBy,
    sortDescending: s.sortDescending,
    slideshowInterval: s.slideshowInterval,
    slideshowLoop: s.slideshowLoop,
    slideshowRandom: s.slideshowRandom,
    pageFx: s.pageFx,
    clickSidesPaging: s.clickSidesPaging,
    wheelMode: s.wheelMode,
    toolbarMode: s.toolbarMode,
    alwaysOnTop: s.alwaysOnTop,
    lastFolder: s.lastFolder,
    recentFolders: s.recentFolders,
    windowBounds: s.windowBounds,
  };
}

function fromRust(raw: Record<string, unknown>): AppSettings {
  const d = defaults();
  const modeIdx = typeof raw.viewMode === "number" ? (raw.viewMode as number) : -1;
  return {
    viewMode: modeIdx >= 0 && modeIdx < MODE_ORDER.length ? MODE_ORDER[modeIdx] : d.viewMode,
    stretchSmall: typeof raw.stretchSmall === "boolean" ? raw.stretchSmall : d.stretchSmall,
    interpolation: (["bilinear", "bicubic", "lanczos"] as const).includes(raw.interpolation as never)
      ? (raw.interpolation as AppSettings["interpolation"])
      : d.interpolation,
    exifRotation: typeof raw.exifRotation === "boolean" ? raw.exifRotation : d.exifRotation,
    sortBy: (["name", "date", "size", "type"] as const).includes(raw.sortBy as never)
      ? (raw.sortBy as AppSettings["sortBy"])
      : d.sortBy,
    sortDescending: typeof raw.sortDescending === "boolean" ? raw.sortDescending : d.sortDescending,
    slideshowInterval: typeof raw.slideshowInterval === "number" ? raw.slideshowInterval : 0,
    slideshowLoop: typeof raw.slideshowLoop === "boolean" ? raw.slideshowLoop : d.slideshowLoop,
    slideshowRandom: typeof raw.slideshowRandom === "boolean" ? raw.slideshowRandom : d.slideshowRandom,
    pageFx: (["none", "fade", "slide", "flip"] as const).includes(raw.pageFx as never)
      ? (raw.pageFx as AppSettings["pageFx"])
      : d.pageFx,
    clickSidesPaging: typeof raw.clickSidesPaging === "boolean" ? raw.clickSidesPaging : d.clickSidesPaging,
    wheelMode: raw.wheelMode === "paging" ? "paging" : "zoom",
    toolbarMode: raw.toolbarMode === "always" ? "always" : "hover",
    alwaysOnTop: typeof raw.alwaysOnTop === "boolean" ? raw.alwaysOnTop : d.alwaysOnTop,
    lastFolder: typeof raw.lastFolder === "string" ? raw.lastFolder : "",
    recentFolders: Array.isArray(raw.recentFolders) ? (raw.recentFolders as string[]) : [],
    windowBounds: Array.isArray(raw.windowBounds) ? (raw.windowBounds as [number, number, number, number]) : null,
  };
}

export async function loadSettings(): Promise<AppSettings> {
  try {
    const raw = await invoke<Record<string, unknown>>("get_settings");
    current = fromRust(raw);
  } catch (e) {
    console.warn("load settings failed, using defaults", e);
    current = defaults();
  }
  return current;
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<void> {
  // Handlers holding the previous settings must see a stable snapshot.
  current = { ...current, ...patch };
  try {
    await invoke("save_settings", { settings: toRust(current) });
  } catch (e) {
    console.error("save settings failed", e);
  }
}

export function modeIndex(mode: ViewMode): number {
  return MODE_ORDER.indexOf(mode);
}
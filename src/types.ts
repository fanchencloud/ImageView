export interface ExifItem {
  label: string;
  value: string;
}

export interface LoadMeta {
  path: string;
  name: string;
  origWidth: number;
  origHeight: number;
  /** delivered (possibly downscaled) width */
  width: number;
  height: number;
  format: string;
  fileSize: number;
  modified: string;
  animated: boolean;
  frameCount: number;
  downscaled: boolean;
  exif: ExifItem[];
}

export interface FolderEntry {
  name: string;
  path: string;
  size: number;
  modified: string;
  modifiedSecs: number;
}

export type ViewMode = "actual" | "fit" | "fitWidth" | "dualL2R" | "dualR2L";

export type Interpolation = "bilinear" | "bicubic" | "lanczos";
export type PageFx = "none" | "fade" | "slide" | "flip";
export type SortBy = "name" | "date" | "size" | "type";

export interface AppSettings {
  viewMode: ViewMode;
  stretchSmall: boolean;
  interpolation: Interpolation;
  exifRotation: boolean;
  sortBy: SortBy;
  sortDescending: boolean;
  /** seconds; 0 = stopped */
  slideshowInterval: number;
  slideshowLoop: boolean;
  slideshowRandom: boolean;
  pageFx: PageFx;
  clickSidesPaging: boolean;
  wheelMode: "zoom" | "paging";
  /** toolbar visibility: revealed by top hover strip, or always visible */
  toolbarMode: "hover" | "always";
  alwaysOnTop: boolean;
  lastFolder: string;
  recentFolders: string[];
  windowBounds: [number, number, number, number] | null;
}

export const MODE_LABELS: Record<ViewMode, string> = {
  actual: "原始大小 (100%)",
  fit: "适合窗口",
  fitWidth: "适合宽度",
  dualL2R: "智能双页 (左→右)",
  dualR2L: "智能双页 (右←左)",
};

export const MODE_ORDER: ViewMode[] = ["actual", "fit", "fitWidth", "dualL2R", "dualR2L"];

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
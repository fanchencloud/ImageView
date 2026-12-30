import type { LoadMeta } from "./types";
import type { GifSource } from "./viewer";

export interface CacheEntry {
  meta: LoadMeta;
  bitmap: ImageBitmap;
  gif?: GifSource;
}

export function dispose(entry: CacheEntry) {
  // The primary bitmap of a GIF is also frames[0].
  if (entry.gif) entry.gif.frames.forEach(frame => frame.close());
  else entry.bitmap.close();
}

function bytes(entry: CacheEntry) {
  return entry.meta.width * entry.meta.height * 4 * (entry.gif?.frames.length ?? 1);
}

/** Map iteration order is least recently used first. Visible pages may exceed
 * the soft budget, but are never evicted while the canvas is using them. */
export class ImageCache {
  private entries = new Map<string, CacheEntry>();
  private pending = new Map<string, Promise<CacheEntry | null>>();
  private used = 0;
  private active = 0;
  private waiting: Array<() => void> = [];

  constructor(private budget = 256 * 1024 * 1024, private maxEntries = 12) {}

  get(key: string) {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  put(key: string, entry: CacheEntry) {
    if (this.entries.get(key) === entry) return;
    this.delete(key);
    this.entries.set(key, entry);
    this.used += bytes(entry);
  }

  trim(protectedEntry: (entry: CacheEntry) => boolean) {
    for (const [key, entry] of this.entries) {
      if (this.used <= this.budget && this.entries.size <= this.maxEntries) break;
      if (!protectedEntry(entry)) this.delete(key);
    }
  }

  delete(key: string) {
    this.pending.delete(key);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.used -= bytes(entry);
    dispose(entry);
  }

  clear() {
    this.pending.clear();
    for (const key of this.entries.keys()) this.delete(key);
  }

  // Bound both IPC payloads and native decodes. Recheck relevance after waiting
  // so holding an arrow key doesn't leave a backlog of abandoned requests.
  async decode(load: () => Promise<CacheEntry>, wanted: () => boolean) {
    if (this.active >= 2) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active++;
    try {
      if (!wanted()) return null;
      const entry = await load();
      if (wanted()) return entry;
      dispose(entry);
      return null;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  load(key: string, load: () => Promise<CacheEntry>, wanted: () => boolean) {
    const hit = this.get(key);
    if (hit) return Promise.resolve(hit);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const request: Promise<CacheEntry | null> = Promise.resolve().then(() =>
      this.decode(load, () => this.pending.get(key) === request && wanted())
    ).then(entry => {
      if (!entry) return null;
      if (this.pending.get(key) !== request) {
        dispose(entry);
        return null;
      }
      this.put(key, entry);
      return entry;
    }).finally(() => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }
}

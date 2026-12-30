import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { resolve } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { buildSync } from "esbuild";

const imports = ["api/core", "api/window", "api/event", "plugin-dialog", "plugin-clipboard-manager"];
const bundle = buildSync({
  stdin: {
    contents: ["app", "cache", "ui", "settings", "keys"].map(name => `export * from "./src/${name}";`).join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true, format: "esm", write: false,
  alias: Object.fromEntries(imports.map(name => ["@tauri-apps/" + name, resolve("tests/tauri.mjs")])),
});
const { App, UI, ImageCache, saveSettings, getSettings, resolveConfirm, initKeys } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

let app, viewer, timers, frames, draws, translations, reads, keydown;
const stage = { clientWidth: 1200, clientHeight: 900 };
const ctx = {
  save() {}, restore() {}, setTransform() {}, clearRect() {}, rotate() {}, scale() {}, putImageData() {},
  drawImage(img, ...args) { assert.ok(!img.closed); draws.push(args); },
  translate(x) { translations.push(x); },
  getImageData() { reads++; return { data: new Uint8ClampedArray(4) }; },
};
const element = () => ({
  style: {}, classList: { contains: () => true, remove() {}, add() {} },
  appendChild() {}, getContext: () => ctx,
});
function entry(path, width = 1000, height = 600, origWidth = width, origHeight = height) {
  return {
    meta: { path, name: path, format: "jpg", width, height, origWidth, origHeight, downscaled: width < origWidth },
    bitmap: { width, height, close() { assert.ok(!this.closed); this.closed = true; } },
  };
}
function render() {
  frames.splice(0).forEach(fn => fn(performance.now()));
}
async function fire(ms) {
  const timer = [...timers].find(([, t]) => t.ms === ms);
  assert.ok(timer, `expected ${ms} ms timer`);
  timers.delete(timer[0]);
  await timer[1].fn();
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
beforeEach(async () => {
  timers = new Map();
  frames = [];
  draws = [];
  translations = [];
  reads = 0;
  let id = 0;
  globalThis.document = { getElementById: element, createElement: element, querySelector: () => null };
  globalThis.window = {
    titles: [], deleted: [], devicePixelRatio: 1,
    setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    addEventListener(event, fn) { if (event === "keydown") keydown = fn; },
  };
  globalThis.clearTimeout = key => timers.delete(key);
  globalThis.requestAnimationFrame = fn => frames.push(fn);
  await saveSettings({ pageFx: "none", slideshowLoop: false, slideshowInterval: 1, stretchSmall: false });
  app = new App(stage);
  viewer = app.viewer;
  app.loadStill = async path => entry(path);
});

test("absolute and one-point zoom work from a non-default scale", () => {
  viewer.setSource(entry("a").bitmap);
  render();
  viewer.zoomIn();
  viewer.zoomStep1(1);
  assert.equal(viewer.getZoomPercent(), 121);
  viewer.setZoomPercentAt(100, 123, 345);
  assert.equal(viewer.getZoomPercent(), 100);
  viewer.zoomStep1(-1);
  assert.equal(viewer.getZoomPercent(), 99);
});

test("preview uses original dimensions and upgrades only on demand, retrying after failure", async () => {
  const preview = entry("a", 1200, 800, 6000, 4000);
  let upgrades = 0;
  app.files = ["a"];
  app.loadStill = async (path, maxW) => {
    if (maxW === 1200) return preview;
    if (++upgrades === 1) throw new Error("temporary failure");
    return entry(path, 6000, 4000);
  };
  await app.first();
  render();
  assert.equal(viewer.getZoomPercent(), 20);
  assert.equal(timers.size, 0);
  viewer.zoomIn();
  render();
  await fire(450);
  assert.equal(app.meta.width, 1200);
  viewer.setZoomPercent(100);
  render();
  await fire(450);
  render();
  assert.equal(preview.bitmap.closed, true);
  assert.equal(viewer.getZoomPercent(), 100);
  assert.equal(app.meta.width, 6000);
});

test("pan and rotation reuse the processed pixels and do not resend titles", async () => {
  const ui = Object.create(UI.prototype);
  ui.app = app;
  app.onMetaChange = app.onStatusUpdate = () => ui.updateStatus();
  app.files = ["a"];
  await app.first();
  viewer.setGamma(1.3);
  render();
  assert.equal(reads, 1);
  viewer.rotateBy(90);
  for (let i = 0; i < 10; i++) { viewer.panBy(2, 1); render(); }
  ui.updateStatus();
  assert.equal(reads, 1);
  assert.deepEqual(window.titles, ["a - ImageView"]);
  viewer.setInvert(true);
  render();
  assert.equal(reads, 2);
});

test("both reading directions use the full page width and pair the same pages", async () => {
  app.files = ["A", "B", "C", "D"];
  for (const mode of ["dualL2R", "dualR2L"]) {
    await app.setViewMode(mode);
    await app.first();
    await settle();
    render();
    assert.equal(viewer.neighbor, app.cache.get("B").bitmap);
    assert.deepEqual(draws.slice(-2).map(args => args[2]), [588, 588]);
    assert.deepEqual(translations.slice(-2), mode === "dualL2R" ? [294, 906] : [906, 294]);
    await app.last();
    assert.equal(app.meta.path, "C");
  }
});

test("a GIF poster is never used as an animation, and actual size keeps playback", async () => {
  app.files = ["A", "B.gif"];
  const animation = entry("B.gif", 600, 400, 3000, 2000);
  animation.meta.animated = true;
  animation.gif = { frames: [animation.bitmap, entry("frame2").bitmap], delays: [30, 40] };
  app.loadGif = async () => animation;
  await app.setViewMode("dualL2R");
  await app.first();
  await settle();
  assert.notEqual(viewer.neighbor, animation.bitmap);
  await app.setViewMode("actual");
  await app.next();
  render();
  assert.equal(viewer.gif, animation.gif);
  assert.deepEqual([...timers.values()].map(t => t.ms), [30]);
  await fire(30);
  await app.prev();
  await app.next();
  assert.equal(viewer.gifIndex, 0);
  app.resetImages();
  assert.ok(animation.gif.frames.every(frame => frame.closed));
});

test("LRU accounts for bytes and protects visible pages", () => {
  const cache = new ImageCache(8);
  const a = entry("A", 1, 1), b = entry("B", 1, 1), c = entry("C", 1, 1);
  for (const e of [a, b]) cache.put(e.meta.path, e);
  cache.get("A");
  cache.put("C", c);
  cache.trim(() => false);
  assert.ok(b.bitmap.closed);
  cache.put("D", entry("D", 2, 2));
  cache.trim(e => e === a || e === c);
  assert.ok(!a.bitmap.closed && !c.bitmap.closed);
  assert.equal(cache.get("D"), undefined);
});

test("foreground shares prefetch and ignores late results after Home", async () => {
  app.cache = new ImageCache(5 * 1024 * 1024);
  const loadB = deferred(), loadC = deferred();
  const calls = [];
  app.files = ["A", "B", "C"];
  app.loadStill = async path => {
    calls.push(path);
    return path === "B" ? loadB.promise : path === "C" ? loadC.promise : entry(path);
  };
  await app.first();
  const a = viewer.source;
  const next = app.next();
  loadB.resolve(entry("B"));
  await next;
  await settle();
  await app.first();
  const c = entry("C");
  loadC.resolve(c);
  await settle();
  assert.deepEqual(calls, ["A", "B", "C"]);
  assert.equal(viewer.source, a);
  assert.ok(!a.closed && c.bitmap.closed);
  render();
});

test("switching to an empty directory invalidates pending loads", async () => {
  const old = deferred();
  app.files = ["A"];
  app.loadStill = () => old.promise;
  const first = app.first();
  await settle();
  window.scan = () => [];
  await app.openFolder("empty");
  const a = entry("A");
  old.resolve(a);
  await first;
  assert.ok(a.bitmap.closed);
  assert.equal(app.meta, null);
  assert.equal(viewer.hasImage(), false);
});

test("non-looping slides stop permanently at the last image", async () => {
  app.files = ["A", "B"];
  await app.first();
  app.startSlideshow();
  await fire(1000);
  assert.equal(app.meta.path, "B");
  await fire(1000);
  assert.equal(app.slideshowRunning, false);
  assert.equal(timers.size, 0);
});

test("deleting last, first, then only image selects the nearest survivor", async () => {
  app.files = ["A", "B", "C"];
  await app.last();
  for (const expected of ["B", "B", undefined]) {
    if (window.deleted.length === 1) await app.first();
    const deletion = app.deleteCurrent();
    resolveConfirm(true);
    await deletion;
    assert.equal(app.meta?.path, expected);
  }
  assert.deepEqual(window.deleted, ["C", "A", "B"]);
  assert.equal(app.index, -1);
});

test("Z keeps saved settings and viewer in sync", () => {
  initKeys(app, { toast() {} });
  for (const enabled of [true, false]) {
    keydown({ key: "z", preventDefault() {} });
    assert.equal(getSettings().stretchSmall, enabled);
    assert.equal(viewer.stretchSmall, enabled);
  }
});

test("queued work is bounded and obsolete images are skipped", async () => {
  const cache = new ImageCache();
  const left = deferred(), right = deferred();
  const first = cache.decode(() => left.promise, () => true);
  const second = cache.decode(() => right.promise, () => true);
  let wanted = true;
  const third = cache.decode(() => assert.fail("obsolete image decoded"), () => wanted);
  wanted = false;
  left.resolve(entry("A"));
  right.resolve(entry("B"));
  await Promise.all([first, second]);
  assert.equal(await third, null);
});

test("decode setting changes discard the old preview and pending prefetch", async () => {
  app.files = ["A", "B"];
  const pending = deferred();
  const old = entry("B");
  app.loadStill = async (path, _w, _h, filter) => {
    if (path === "B" && filter === "lanczos") return pending.promise;
    return { ...entry(path), filter };
  };
  await app.first();
  await settle();
  const a = viewer.source;
  await app.changeDecodeSettings({ interpolation: "bilinear" });
  pending.resolve(old);
  await settle();
  assert.ok(a.closed && old.bitmap.closed);
  assert.equal(app.cache.get("A").filter, "bilinear");
  assert.equal(app.cache.get("B").filter, "bilinear");
});

test("HiDPI actual size maps each image pixel to one screen pixel", () => {
  window.devicePixelRatio = 2;
  viewer.setMode("actual");
  viewer.setSource(entry("a").bitmap);
  render();
  assert.equal(viewer.getZoomPercent(), 100);
  assert.deepEqual(draws.at(-1).slice(-2), [500, 300]);
});

test("stopping while a slide is loading does not restart its timer", async () => {
  const pending = deferred();
  app.files = ["A", "B"];
  app.loadStill = async path => path === "B" ? pending.promise : entry(path);
  await app.first();
  app.startSlideshow();
  const tick = fire(1000);
  app.stopSlideshow();
  pending.resolve(entry("B"));
  await tick;
  assert.equal(timers.size, 0);
});

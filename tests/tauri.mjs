// No native commands are executed in the frontend tests.
export const getCurrentWindow = () => ({
  onMoved() {},
  onResized() {},
  setTitle(title) { window.titles.push(title); },
});
export async function invoke(name, args) {
  if (name === "save_settings") return;
  if (name === "delete_to_trash") return window.deleted.push(args.path);
  if (name === "scan_folder") return window.scan(args.path);
  throw new Error(`Unexpected IPC: ${name}`);
}
export function listen() {}
export function open() {}
export function writeText() {}

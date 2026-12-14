import { loadSettings } from "./settings";
import { App } from "./app";
import { UI } from "./ui";
import { initKeys } from "./keys";

async function main() {
  await loadSettings();
  const stage = document.getElementById("stage")!;
  const app = new App(stage);
  const ui = new UI(app);
  initKeys(app, ui);
  await app.init();
}

main().catch((e) => {
  console.error("startup failed", e);
});
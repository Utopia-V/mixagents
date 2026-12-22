import { copyFile, mkdir } from "node:fs/promises";

const source = new URL("../src/console/web/", import.meta.url);
const target = new URL("../plugin/mixagents-broker/dist/console/web/", import.meta.url);
await mkdir(target, { recursive: true });
for (const file of ["index.html", "style.css", "app.js"]) {
  await copyFile(new URL(file, source), new URL(file, target));
}

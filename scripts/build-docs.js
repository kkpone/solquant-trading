import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const pub = path.join(root, "public");
const docs = path.join(root, "docs");

fs.mkdirSync(docs, { recursive: true });
for (const file of fs.readdirSync(pub)) {
  const src = path.join(pub, file);
  const dst = path.join(docs, file);
  if (fs.statSync(src).isFile()) {
    fs.copyFileSync(src, dst);
  }
}
fs.writeFileSync(path.join(docs, ".nojekyll"), "");
console.log("Built static GitHub Pages bundle in docs/");

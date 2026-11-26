// Vercel build step (see vercel.json): copies the static files in public/assets to vercel-public/, which Vercel serves
// from its CDN. The pages are NOT copied: they are templates that the server fills in (api/index.js).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "vercel-public");
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(root, "public", "assets"), path.join(out, "assets"), { recursive: true });
const files = fs.readdirSync(out, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
console.log(`vercel-public/: ${files} static files copied from public/assets`);

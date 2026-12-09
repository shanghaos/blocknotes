import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasEnglishTranslation } from "../src/i18n.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const missing = new Map();

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(file);
      continue;
    }
    if (!/\.(js|jsx|ts|tsx)$/.test(entry.name) || file.endsWith(path.join("src", "i18n.js"))) continue;
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(/\b(?:t|translate)\(\s*(["'])([^"']+)\1/g)) {
      const raw = match[2];
      let message = raw;
      try {
        message = match[1] === "\"" ? JSON.parse(`"${raw}"`) : raw.replace(/\\(['\\nrt])/g, (_, escape) => ({ "'": "'", "\\": "\\", n: "\n", r: "\r", t: "\t" })[escape]);
      } catch { /* keep the raw literal when it is not a simple string */ }
      if (/[\u3400-\u9fff]/.test(message) && !hasEnglishTranslation(message)) {
        const list = missing.get(message) || [];
        list.push(path.relative(root, file));
        missing.set(message, list);
      }
    }
  }
}

walk(path.join(root, "src"));

if (missing.size) {
  for (const [message, files] of [...missing.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    console.error(`[i18n] missing English translation for ${JSON.stringify(message)} (${[...new Set(files)].join(", ")})`);
  }
  console.error(`[i18n] ${missing.size} message(s) need translation.`);
  process.exit(1);
}

console.log("[i18n] all static Chinese messages have English translations.");

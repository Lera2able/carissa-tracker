import { promises as fs } from "fs";
import path from "path";

const repoRoot = process.cwd();
const outDir = path.join(repoRoot, "site-dist");

const EXCLUDED_DIRS = new Set([
  ".git",
  ".github",
  "cloudflare-ai-worker",
  "supabase",
  "handover",
  "site-dist",
  "node_modules",
]);

const ALLOWED_EXTS = new Set([
  ".html",
  ".js",
  ".css",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".txt",
  ".json",
  ".xml",
  ".pdf",
  ".docx",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".eot",
  ".docx",
  ".doc",
  ".xlsx",
  ".xls",
  ".pptx",
  ".ppt",
  ".csv",
  ".zip",
]);

async function ensureCleanDir(dir) {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
}

async function copyRecursive(srcDir, destDir, rel = "") {
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const relPath = rel ? path.join(rel, entry.name) : entry.name;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, relPath);

    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(relPath) || EXCLUDED_DIRS.has(entry.name)) continue;
      await fs.mkdir(destPath, { recursive: true });
      await copyRecursive(srcPath, destDir, relPath);
      continue;
    }

    const ext = path.extname(entry.name).toLowerCase();
    if (!ALLOWED_EXTS.has(ext)) continue;

    await fs.mkdir(path.dirname(destPath), { recursive: true });
    await fs.copyFile(srcPath, destPath);
  }
}

await ensureCleanDir(outDir);
await copyRecursive(repoRoot, outDir);


// Inject the SPIP dashboard button loader into the published index.html.
// (The teacher dashboard is rendered by the bundled app.js; spip-button.js
// adds the SPIP card to it at runtime. Editing index.html here keeps the
// 1 MB bundle untouched.)
const indexPath = path.join(outDir, "index.html");
let indexHtml = await fs.readFile(indexPath, "utf8");
const SPIP_TAG = '<script src="./spip-button.js?v=20261127openspip"></script>';
const MOD_TAG = '<script src="./moderation-button.js?v=20261203a"></script>';
const DOCS_TAG = '<script src="./my-documents-button.js?v=20261205a"></script>';
const EMAIL_TAG = '<script src="./send-email-button.js?v=20261205a"></script>';
{
  const marker = indexHtml.match(/<script src="\.\/app\.js[^"]*"><\/script>/);
  if (!marker) throw new Error("app.js script tag not found in index.html");
  let inject = "";
  if (!indexHtml.includes("spip-button.js")) inject += "\n" + SPIP_TAG;
  if (!indexHtml.includes("moderation-button.js")) inject += "\n" + MOD_TAG;
  if (!indexHtml.includes("my-documents-button.js")) inject += "\n" + DOCS_TAG;
  if (!indexHtml.includes("send-email-button.js")) inject += "\n" + EMAIL_TAG;
  if (inject) {
    indexHtml = indexHtml.replace(marker[0], marker[0] + inject);
    await fs.writeFile(indexPath, indexHtml);
    console.log("Injected dashboard button loader(s) into index.html:" + inject);
  }
}

console.log(`Prepared static publish directory: ${outDir}`);


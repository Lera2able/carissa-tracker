#!/usr/bin/env node
// Copies the Carissa storage buckets from the old Supabase project to the new one.
// Node 18+ (uses built-in fetch). No npm install needed.
//   node 03-copy-storage.mjs            copy
//   node 03-copy-storage.mjs --dry-run  list only
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const env = {};
for (const line of readFileSync(join(here, "config.env"), "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}
const need = ["OLD_REF", "OLD_SERVICE_ROLE_KEY", "NEW_REF", "NEW_SERVICE_ROLE_KEY"];
for (const k of need) if (!env[k]) { console.error(`Set ${k} in config.env`); process.exit(1); }

const dry = process.argv.includes("--dry-run");
const BUCKETS = ["carissa-resources", "spip-uploads", "email-attachments"]; // Carissa only. Other buckets belong to other projects.
const oldU = `https://${env.OLD_REF}.supabase.co/storage/v1`;
const newU = `https://${env.NEW_REF}.supabase.co/storage/v1`;
const hdr = (key, extra = {}) => ({ apikey: key, Authorization: `Bearer ${key}`, ...extra });
const oldH = (x) => hdr(env.OLD_SERVICE_ROLE_KEY, x);
const newH = (x) => hdr(env.NEW_SERVICE_ROLE_KEY, x);
const enc = (p) => p.split("/").map(encodeURIComponent).join("/");

async function j(res) { const t = await res.text(); try { return JSON.parse(t); } catch { return t; } }

async function listAll(bucket, prefix = "") {
  const files = [];
  for (let offset = 0; ; offset += 100) {
    const res = await fetch(`${oldU}/object/list/${bucket}`, {
      method: "POST", headers: oldH({ "Content-Type": "application/json" }),
      body: JSON.stringify({ prefix, limit: 100, offset, sortBy: { column: "name", order: "asc" } }),
    });
    if (!res.ok) throw new Error(`list ${bucket}/${prefix}: ${res.status} ${await res.text()}`);
    const items = await res.json();
    for (const it of items) {
      const path = prefix ? `${prefix}/${it.name}` : it.name;
      if (it.id === null) files.push(...(await listAll(bucket, path))); // folder
      else files.push({ path, mime: it.metadata?.mimetype, size: it.metadata?.size });
    }
    if (items.length < 100) break;
  }
  return files;
}

async function ensureBucket(bucket) {
  const src = await j(await fetch(`${oldU}/bucket/${bucket}`, { headers: oldH() }));
  if (!src || src.error) throw new Error(`old bucket ${bucket} not found: ${JSON.stringify(src)}`);
  const body = { id: bucket, name: bucket, public: !!src.public, file_size_limit: src.file_size_limit ?? null, allowed_mime_types: src.allowed_mime_types ?? null };
  const res = await fetch(`${newU}/bucket`, { method: "POST", headers: newH({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  const out = await j(res);
  if (res.ok) console.log(`  created bucket ${bucket} (public=${body.public})`);
  else if (/already exists|Duplicate/i.test(JSON.stringify(out))) console.log(`  bucket ${bucket} already exists`);
  else throw new Error(`create bucket ${bucket}: ${res.status} ${JSON.stringify(out)}`);
}

let copied = 0, failed = 0;
for (const bucket of BUCKETS) {
  console.log(`\n== ${bucket}`);
  const files = await listAll(bucket);
  console.log(`  ${files.length} files`);
  if (dry) { files.forEach((f) => console.log(`   ${f.path} (${f.size ?? "?"} bytes)`)); continue; }
  await ensureBucket(bucket);
  for (const f of files) {
    try {
      const dl = await fetch(`${oldU}/object/${bucket}/${enc(f.path)}`, { headers: oldH() });
      if (!dl.ok) throw new Error(`download ${dl.status}`);
      const buf = Buffer.from(await dl.arrayBuffer());
      const up = await fetch(`${newU}/object/${bucket}/${enc(f.path)}`, {
        method: "POST",
        headers: newH({ "Content-Type": f.mime || dl.headers.get("content-type") || "application/octet-stream", "x-upsert": "true" }),
        body: buf,
      });
      if (!up.ok) throw new Error(`upload ${up.status} ${await up.text()}`);
      copied++; console.log(`  ok  ${f.path}`);
    } catch (e) { failed++; console.error(`  FAIL ${f.path}: ${e.message}`); }
  }
}
console.log(`\nCopied ${copied}, failed ${failed}${dry ? " (dry run, nothing written)" : ""}`);
process.exit(failed ? 1 : 0);

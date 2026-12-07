/**
 * Carissa Tracker API Worker
 *
 * Exposes:
 * - POST /api/ai
 * - POST /api/auth/teacher/login
 * - GET  /api/auth/teacher/session
 * - POST /api/auth/teacher/logout
 * - POST /api/auth/learner/login
 * - GET  /api/auth/learner/session
 * - POST /api/auth/learner/logout
 * - GET  /api/learner-results/teacher
 * - GET  /api/learner-results/me
 * - POST /api/learner-results/upsert
 *
 * Keeps privileged Supabase access on the server and removes browser-side
 * direct access to `carissa_learner_activity_results`.
 */

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import PostalMime from "postal-mime";

const DEFAULT_SUPABASE_URL = "https://vousucfboetqtppjywlg.supabase.co";
const EMAIL_SENDER_DOMAIN = "carissaprimary.co.za";
const DEFAULT_EMAIL_FROM = `noreply@${EMAIL_SENDER_DOMAIN}`;
const MAX_EMAIL_RECIPIENTS = 50;
const MAX_EMAIL_ATTACHMENTS = 10;
const MAX_EMAIL_ATTACHMENT_BYTES_BASE64 = 4 * 1024 * 1024; // ~4 MB per attachment (base64 chars)
const COOKIE_NAMES = {
  teacher: "carissa_tracker_teacher_session",
  learner: "carissa_tracker_learner_session",
  onti: "carissa_tracker_onti_session",
};
const TEACHER_SESSION_MAX_AGE = 60 * 60 * 12;
const TEACHER_PERSIST_MAX_AGE = 60 * 60 * 24 * 30;
const LEARNER_SESSION_MAX_AGE = 60 * 60 * 8;
const READING_AGE_KEY = [
  { w: 12, age: 6.0 },
  { w: 30, age: 7.0 },
  { w: 50, age: 8.0 },
  { w: 70, age: 9.0 },
  { w: 80, age: 10.083 },
  { w: 92, age: 11.0 },
  { w: 102, age: 12.0 },
  { w: 115, age: 13.0 },
  { w: 121, age: 13.75 },
];

function getSupabaseUrl(env) {
  return env.SUPABASE_URL || DEFAULT_SUPABASE_URL;
}

function getServiceRoleKey(env) {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set on the Worker.");
  }
  return env.SUPABASE_SERVICE_ROLE_KEY;
}

function getSessionSecret(env) {
  if (!env.SESSION_SECRET) {
    throw new Error("SESSION_SECRET is not set on the Worker.");
  }
  return env.SESSION_SECRET;
}

function jsonResponse(obj, status = 200, origin = "*", extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-allow-credentials": "true",
      ...extraHeaders,
    },
  });
}

function safeJsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch (_e) {
    return fallback;
  }
}

function pdfResponse(pdfBytes, filename, origin = "*", extraHeaders = {}) {
  return new Response(pdfBytes, {
    status: 200,
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="${filename}"`,
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-allow-credentials": "true",
      ...extraHeaders,
    },
  });
}

function normalizeOrigin(origin, allowedOrigin) {
  return origin && origin === allowedOrigin ? origin : allowedOrigin;
}

function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (!name) continue;
    out[name] = rest.join("=");
  }
  return out;
}

function bytesToBase64Url(bytes) {
  let binary = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (const byte of arr) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(value) {
  const base64 = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "===".slice((base64.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function importHmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function signValue(secret, value) {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return bytesToBase64Url(sig);
}

async function encodeSignedSession(env, payload) {
  const body = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await signValue(getSessionSecret(env), body);
  return `${body}.${sig}`;
}

async function decodeSignedSession(env, rawToken) {
  if (!rawToken || !String(rawToken).includes(".")) return null;
  const [body, sig] = String(rawToken).split(".", 2);
  const expected = await signValue(getSessionSecret(env), body);
  if (expected !== sig) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(body)));
    if (!parsed?.exp || Number(parsed.exp) < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function createSessionCookie(env, name, payload, maxAge) {
  const token = await encodeSignedSession(env, payload);
  return `${name}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function clearCookie(name) {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

function classSlug(className) {
  return String(className || "")
    .toLowerCase()
    .replace(/grade\s*/i, "g")
    .replace(/[^a-z0-9]+/g, "")
    .replace(/^g/, "g");
}

function parseLearnerCredentials(username, pin) {
  const cleanUser = String(username || "").trim().toLowerCase();
  const cleanPin = String(pin || "").trim();
  const match = cleanUser.match(/^(g[a-z0-9]+)-(\d{2})$/i);
  if (!match) return null;
  const learnerNumber = Number.parseInt(match[2], 10);
  if (!learnerNumber || cleanPin !== String(learnerNumber).padStart(4, "0")) return null;
  return {
    username: cleanUser,
    pin: cleanPin,
    learnerNumber,
    classSlug: match[1].toLowerCase(),
  };
}

async function findLearnerIdentityFromLiveData(env, username, pin) {
  const parsed = parseLearnerCredentials(username, pin);
  if (!parsed) return null;
  const rows = await supabaseGet(env, "carissa_learner_payments", {
    learner_username: `eq.${parsed.username}`,
    learner_number: `eq.${parsed.learnerNumber}`,
    limit: "1",
  });
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return null;
  const className = String(row.class_name || "").trim();
  const surname = String(row.surname || "").trim();
  const firstname = String(row.firstname || "").trim();
  if (!className || !surname || !firstname) return null;
  if (classSlug(className) !== parsed.classSlug) return null;
  return {
    type: "learner",
    username: parsed.username,
    class_name: className,
    surname,
    firstname,
    original_surname: surname,
    original_firstname: firstname,
    learner_number: parsed.learnerNumber,
  };
}

function deriveLearnerIdentity(username, pin, profile = {}) {
  const parsed = parseLearnerCredentials(username, pin);
  if (!parsed) return null;
  const className = String(profile.class_name || "").trim();
  if (!className || classSlug(className) !== parsed.classSlug) return null;
  const surname = String(profile.surname || "").trim();
  const firstname = String(profile.firstname || "").trim();
  if (!surname || !firstname) return null;
  const originalSurname = String(profile.original_surname || surname).trim();
  const originalFirstname = String(profile.original_firstname || firstname).trim();
  return {
    type: "learner",
    username: parsed.username,
    class_name: className,
    surname,
    firstname,
    original_surname: originalSurname,
    original_firstname: originalFirstname,
    learner_number: parsed.learnerNumber,
  };
}

function sanitizeTeacherSession(rows, email) {
  const classNames = [
    ...new Set(
      rows
        .map((row) => String(row?.class_name || "").trim())
        .filter(Boolean)
    ),
  ];
  const merged = rows[0] || {};
  const activeClass = classNames[0] || merged.class_name || null;
  return {
    type: "teacher",
    email: String(email || merged.email || "").trim().toLowerCase(),
    first_name: merged.first_name || null,
    surname: merged.surname || null,
    class_name: activeClass ? String(activeClass).trim() : null,
    class_names: classNames,
    active_class_name: activeClass ? String(activeClass).trim() : null,
    login_enabled: true,
  };
}

function buildSessionPayload(base, maxAge) {
  const now = Math.floor(Date.now() / 1000);
  return {
    ...base,
    issued_at: now,
    exp: now + maxAge,
  };
}

function normalizeReadingName(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function readingAgeFromWords(n) {
  if (n == null || Number.isNaN(Number(n)) || Number(n) < 0) return null;
  const words = Number(n);
  if (words === 0) return "<6y 0m";
  if (words < READING_AGE_KEY[0].w) return "<6y 0m";
  if (words >= READING_AGE_KEY[READING_AGE_KEY.length - 1].w) return "13y 9m+";
  let age = READING_AGE_KEY[0].age;
  for (let i = 0; i < READING_AGE_KEY.length - 1; i++) {
    const current = READING_AGE_KEY[i];
    const next = READING_AGE_KEY[i + 1];
    if (words >= current.w && words < next.w) {
      const ratio = (words - current.w) / (next.w - current.w);
      age = current.age + ratio * (next.age - current.age);
      break;
    }
  }
  const years = Math.floor(age);
  const months = Math.round((age - years) * 12);
  return months === 12 ? `${years + 1}y 0m` : `${years}y ${months}m`;
}

function readingKey(className, surname, firstname, term = "") {
  return [
    normalizeReadingName(className),
    normalizeReadingName(surname),
    normalizeReadingName(firstname),
    normalizeReadingName(term),
  ].join("||");
}

function sanitizeAttachments(rawAttachments) {
  return Array.isArray(rawAttachments)
    ? rawAttachments
        .filter((item) => item && item.url)
        .slice(0, 5)
        .map((item) => ({
          name: String(item.name || "Attachment").slice(0, 200),
          type: String(item.type || "application/octet-stream").slice(0, 120),
          size: Number(item.size || 0) || 0,
          url: String(item.url || ""),
        }))
    : [];
}

function buildAttachmentSummary(attachments) {
  if (!attachments.length) return "";
  return (
    "Attached files:\n" +
    attachments
      .map(
        (file) =>
          `- ${file.name} (${file.type || "file"}, ${file.size || 0} bytes): ${file.url}`
      )
      .join("\n")
  );
}

function buildImageInputs(attachments) {
  return attachments
    .filter(
      (file) =>
        /^image\//i.test(file.type) &&
        /supabase\.co\/storage\/v1\/object\/public\//i.test(file.url)
    )
    .slice(0, 3)
    .map((file) => ({
      type: "image_url",
      image_url: { url: file.url },
    }));
}

function parseClassAndTerm(message) {
  const msg = String(message || "");
  const classMatch = msg.match(/grade\s*([rR]|\d+(?:\.\d+)?)/i);
  const termMatch = msg.match(/term\s*([1-4])/i);
  return {
    className: classMatch ? `Grade ${String(classMatch[1]).toUpperCase()}` : null,
    term: termMatch ? `Term ${termMatch[1]}` : null,
  };
}

function wantsReadingSheetUpdate(message, attachments) {
  const msg = String(message || "").toLowerCase();
  const hasReadingIntent =
    /(1[\s-]*minute|one[\s-]*minute|reading)/i.test(msg) &&
    /(update|change|fix|score|scores|mark|marks)/i.test(msg);
  const hasSheetLikeAttachment = attachments.some((file) => /^image\//i.test(file.type));
  return hasReadingIntent && hasSheetLikeAttachment;
}

function extractJson(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {}
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }
  const objectMatch = raw.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    try {
      return JSON.parse(objectMatch[0]);
    } catch {}
  }
  return null;
}

async function openAIChat(env, messages, options = {}) {
  const resp = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: options.model || "gpt-4o-mini",
      temperature: options.temperature ?? 0.2,
      max_tokens: options.max_tokens ?? 700,
      messages,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    const err = new Error("OpenAI request failed");
    err.details = errText.slice(0, 1200);
    throw err;
  }

  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content;
  return Array.isArray(content)
    ? content.map((part) => part?.text || "").join("\n").trim()
    : String(content || "").trim();
}

async function supabaseRequest(env, method, path, { params = {}, body, prefer } = {}) {
  const url = new URL(`${getSupabaseUrl(env)}/rest/v1/${path}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value != null) url.searchParams.set(key, value);
  });
  const headers = {
    apikey: getServiceRoleKey(env),
    Authorization: `Bearer ${getServiceRoleKey(env)}`,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;
  const resp = await fetch(url.toString(), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await resp.text().catch(() => "");
  if (!resp.ok) {
    throw new Error(`Supabase ${method} failed: ${text || resp.status}`);
  }
  return text ? JSON.parse(text) : null;
}

async function supabaseGet(env, path, params = {}) {
  return supabaseRequest(env, "GET", path, { params });
}

async function supabasePost(env, path, payload, prefer = "return=representation") {
  return supabaseRequest(env, "POST", path, { body: payload, prefer });
}

async function supabasePatch(env, path, params, payload) {
  const parsedParams = typeof params === "string"
    ? Object.fromEntries(new URLSearchParams(params).entries())
    : params;
  return supabaseRequest(env, "PATCH", path, {
    params: parsedParams,
    body: payload,
    prefer: "return=representation",
  });
}

async function supabaseDelete(env, path, params, prefer = "return=representation") {
  const parsedParams = typeof params === "string"
    ? Object.fromEntries(new URLSearchParams(params).entries())
    : params;
  return supabaseRequest(env, "DELETE", path, { params: parsedParams, prefer });
}

// Uploaded SPIP PDFs are stored in Supabase Storage rather than inside the row's
// JSON, so large scans (and Chrome "Print to PDF" files) do not bloat the record
// or the request payload. The record keeps only a lightweight reference.
const SPIP_BUCKET = "spip-uploads";
let spipBucketReady = false;

async function ensureSpipBucket(env) {
  if (spipBucketReady) return;
  try {
    await fetch(`${getSupabaseUrl(env)}/storage/v1/bucket`, {
      method: "POST",
      headers: {
        apikey: getServiceRoleKey(env),
        Authorization: `Bearer ${getServiceRoleKey(env)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: SPIP_BUCKET, name: SPIP_BUCKET, public: false }),
    });
  } catch (_e) {
    // ignore — the bucket usually already exists
  }
  spipBucketReady = true;
}

function decodeDataUrl(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const meta = comma >= 0 ? dataUrl.slice(0, comma) : "";
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const match = /^data:([^;]+);base64$/i.exec(meta);
  const type = match ? match[1] : "application/octet-stream";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return { type, bytes };
}

async function storageUploadSpip(env, objectPath, bytes, contentType) {
  const resp = await fetch(`${getSupabaseUrl(env)}/storage/v1/object/${SPIP_BUCKET}/${objectPath}`, {
    method: "POST",
    headers: {
      apikey: getServiceRoleKey(env),
      Authorization: `Bearer ${getServiceRoleKey(env)}`,
      "Content-Type": contentType || "application/octet-stream",
      "x-upsert": "true",
    },
    body: bytes,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`storage upload failed: ${resp.status} ${text}`);
  }
}

async function storageDownloadSpip(env, objectPath) {
  return fetch(`${getSupabaseUrl(env)}/storage/v1/object/${SPIP_BUCKET}/${objectPath}`, {
    headers: {
      apikey: getServiceRoleKey(env),
      Authorization: `Bearer ${getServiceRoleKey(env)}`,
    },
  });
}

async function getTeacherSession(request, env) {
  const cookies = parseCookies(request.headers.get("Cookie") || "");
  return decodeSignedSession(env, cookies[COOKIE_NAMES.teacher]);
}

async function getLearnerSession(request, env) {
  const cookies = parseCookies(request.headers.get("Cookie") || "");
  return decodeSignedSession(env, cookies[COOKIE_NAMES.learner]);
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

// Best-effort brute-force guard for PIN guessing (per worker instance).
const LOGIN_FAILS = new Map();
const LOGIN_MAX_FAILS = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
function loginGuardKey(request, email) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return `${ip}|${email}`;
}
function loginIsBlocked(key) {
  const now = Date.now();
  const rec = LOGIN_FAILS.get(key);
  if (!rec) return false;
  if (now - rec.first > LOGIN_WINDOW_MS) { LOGIN_FAILS.delete(key); return false; }
  return rec.count >= LOGIN_MAX_FAILS;
}
function loginRecordFail(key) {
  const now = Date.now();
  const rec = LOGIN_FAILS.get(key);
  if (!rec || now - rec.first > LOGIN_WINDOW_MS) LOGIN_FAILS.set(key, { first: now, count: 1 });
  else rec.count += 1;
  if (LOGIN_FAILS.size > 5000) LOGIN_FAILS.clear();
}

async function handleTeacherLogin(request, env, corsOrigin) {
  const body = await readJsonBody(request);
  const email = String(body?.email || "").trim().toLowerCase();
  const pin = String(body?.pin || "").trim();
  const persist = !!body?.persist;
  if (!email || !pin) {
    return jsonResponse({ error: "Missing teacher email or PIN." }, 400, corsOrigin);
  }
  const guardKey = loginGuardKey(request, email);
  if (loginIsBlocked(guardKey)) {
    return jsonResponse({ error: "Too many failed attempts. Please wait 15 minutes and try again." }, 429, corsOrigin);
  }
  const rows = await supabaseGet(env, "carissa_teacher_registrations", {
    email: `ilike.${email}`,
    pin: `eq.${pin}`,
    login_enabled: "eq.true",
    order: "created_at.desc",
  });
  if (!Array.isArray(rows) || !rows.length) {
    loginRecordFail(guardKey);
    return jsonResponse({ error: "Invalid teacher login." }, 401, corsOrigin);
  }
  LOGIN_FAILS.delete(guardKey);
  const maxAge = persist ? TEACHER_PERSIST_MAX_AGE : TEACHER_SESSION_MAX_AGE;
  const session = buildSessionPayload(sanitizeTeacherSession(rows, email), maxAge);
  const cookie = await createSessionCookie(env, COOKIE_NAMES.teacher, session, maxAge);
  return jsonResponse({ session }, 200, corsOrigin, { "Set-Cookie": cookie });
}

async function handleTeacherSession(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  return jsonResponse({ session: session || null }, session ? 200 : 401, corsOrigin);
}

async function handleTeacherLogout(_request, _env, corsOrigin) {
  return jsonResponse({ ok: true }, 200, corsOrigin, {
    "Set-Cookie": clearCookie(COOKIE_NAMES.teacher),
  });
}

async function handleLearnerLogin(request, env, corsOrigin) {
  const body = await readJsonBody(request);
  const learner =
    await findLearnerIdentityFromLiveData(env, body?.username, body?.pin) ||
    deriveLearnerIdentity(body?.username, body?.pin, body?.profile);
  if (!learner) {
    return jsonResponse({ error: "Invalid learner login." }, 401, corsOrigin);
  }
  const session = buildSessionPayload(learner, LEARNER_SESSION_MAX_AGE);
  const cookie = await createSessionCookie(env, COOKIE_NAMES.learner, session, LEARNER_SESSION_MAX_AGE);
  return jsonResponse({ session }, 200, corsOrigin, { "Set-Cookie": cookie });
}

async function handleLearnerSession(request, env, corsOrigin) {
  const session = await getLearnerSession(request, env);
  return jsonResponse({ session: session || null }, session ? 200 : 401, corsOrigin);
}

async function handleLearnerLogout(_request, _env, corsOrigin) {
  return jsonResponse({ ok: true }, 200, corsOrigin, {
    "Set-Cookie": clearCookie(COOKIE_NAMES.learner),
  });
}


// ---------- Onti private dashboard (owner + Onti only) ----------
function ontiProfile(request) {
  const p = String(new URL(request.url).searchParams.get("p") || "onti").toLowerCase();
  return /^[a-z0-9_-]{1,20}$/.test(p) ? p : "onti";
}
function ontiCookieName(profile) {
  return profile === "onti" ? COOKIE_NAMES.onti : `${COOKIE_NAMES.onti}_${profile}`;
}

async function getOntiAccess(request, env) {
  const profile = ontiProfile(request);
  const cookies = parseCookies(request.headers.get("Cookie") || "");
  const teacher = await decodeSignedSession(env, cookies[COOKIE_NAMES.teacher]);
  const rows = await supabaseGet(env, "onti_settings", { select: "*", profile: `eq.${profile}`, limit: "1" });
  const settings = Array.isArray(rows) ? rows[0] : null;
  if (!settings) return { role: null, settings: null, profile };
  if (teacher && String(teacher.email || "").toLowerCase() === String(settings.owner_email).toLowerCase()) {
    return { role: "owner", settings, profile };
  }
  const onti = await decodeSignedSession(env, cookies[ontiCookieName(profile)]);
  if (onti && onti.type === "onti" && (onti.profile || "onti") === profile) return { role: "onti", settings, profile };
  return { role: null, settings, profile };
}

async function handleOntiLogin(request, env, corsOrigin) {
  const body = await readJsonBody(request);
  const username = String(body?.username || "").trim().toLowerCase();
  const pin = String(body?.pin || "").trim();
  const profile = ontiProfile(request);
  const rows = await supabaseGet(env, "onti_settings", { select: "*", profile: `eq.${profile}`, limit: "1" });
  const settings = Array.isArray(rows) ? rows[0] : null;
  if (!settings || !username || username !== String(settings.username).toLowerCase() || pin !== String(settings.pin)) {
    return jsonResponse({ error: "Invalid login." }, 401, corsOrigin);
  }
  const maxAge = 60 * 60 * 24 * 14;
  const session = buildSessionPayload({ type: "onti", profile, username: settings.username }, maxAge);
  const cookie = await createSessionCookie(env, ontiCookieName(profile), session, maxAge);
  try { await supabasePost(env, "onti_events", { kind: "login", detail: {}, profile }); } catch {}
  return jsonResponse({ role: "onti" }, 200, corsOrigin, { "Set-Cookie": cookie });
}

async function handleOntiData(request, env, corsOrigin) {
  const { role, settings, profile } = await getOntiAccess(request, env);
  if (!role) return jsonResponse({ error: "Not signed in." }, 401, corsOrigin);
  const pf = { profile: `eq.${profile}` };
  const [subjects, marks, activities] = await Promise.all([
    supabaseGet(env, "onti_subjects", { select: "*", ...pf, order: "sort.asc" }),
    supabaseGet(env, "onti_marks", { select: "*", ...pf, order: "taken_on.desc.nullslast,created_at.desc" }),
    supabaseGet(env, "onti_activities", { select: "*", ...pf, order: "due_on.asc.nullslast,created_at.asc" }),
  ]);
  const attempts = await supabaseGet(env, "onti_attempts", { select: "*", ...pf, order: "finished_at.desc", limit: "200" });
  const out = { role, subjects, marks, activities, attempts, username: settings.username };
  if (role === "owner") {
    out.pin = settings.pin;
    out.events = await supabaseGet(env, "onti_events", { select: "*", ...pf, order: "created_at.desc", limit: "150" });
  }
  return jsonResponse(out, 200, corsOrigin);
}

const ONTI_TABLES = { subject: "onti_subjects", mark: "onti_marks", activity: "onti_activities" };
const ONTI_FIELDS = {
  subject: ["name", "paper", "exam_date", "total_marks", "sort", "scope"],
  mark: ["subject_id", "title", "kind", "mark", "total", "taken_on", "notes"],
  activity: ["subject_id", "title", "kind", "due_on", "done", "notes"],
};

async function handleOntiSave(request, env, corsOrigin) {
  const { role, profile } = await getOntiAccess(request, env);
  if (!role) return jsonResponse({ error: "Not signed in." }, 401, corsOrigin);
  const body = await readJsonBody(request);
  const op = String(body?.op || "");
  const entity = String(body?.entity || "");
  if (op === "set_pin") {
    if (role !== "owner") return jsonResponse({ error: "Not allowed." }, 403, corsOrigin);
    const pin = String(body?.pin || "").trim();
    if (pin !== "" && !/^\d{4,8}$/.test(pin)) return jsonResponse({ error: "PIN must be 4 to 8 digits, or empty for no PIN." }, 400, corsOrigin);
    await supabasePatch(env, "onti_settings", { profile: `eq.${profile}` }, { pin });
    return jsonResponse({ ok: true }, 200, corsOrigin);
  }
  const table = ONTI_TABLES[entity];
  if (!table) return jsonResponse({ error: "Unknown item." }, 400, corsOrigin);
  if (role === "onti") {
    // Onti may only tick activities done or not done.
    if (!(entity === "activity" && op === "update" && body?.id && Object.keys(body?.values || {}).every((k) => k === "done"))) {
      return jsonResponse({ error: "Only your parent can change this." }, 403, corsOrigin);
    }
  }
  const values = {};
  for (const k of ONTI_FIELDS[entity]) {
    if (body?.values && k in body.values) values[k] = body.values[k] === "" ? null : body.values[k];
  }
  if (op === "create") {
    const rows = await supabasePost(env, table, { ...values, profile });
    return jsonResponse({ row: Array.isArray(rows) ? rows[0] : rows }, 200, corsOrigin);
  }
  if (op === "update" && body?.id) {
    const rows = await supabasePatch(env, table, { id: `eq.${body.id}`, profile: `eq.${profile}` }, values);
    return jsonResponse({ row: Array.isArray(rows) ? rows[0] : rows }, 200, corsOrigin);
  }
  if (op === "delete" && body?.id) {
    await supabaseDelete(env, table, { id: `eq.${body.id}`, profile: `eq.${profile}` });
    return jsonResponse({ ok: true }, 200, corsOrigin);
  }
  return jsonResponse({ error: "Bad request." }, 400, corsOrigin);
}


async function handleOntiAttempt(request, env, corsOrigin) {
  const { role, profile } = await getOntiAccess(request, env);
  if (role !== "onti" && role !== "owner") return jsonResponse({ error: "Not signed in." }, 401, corsOrigin);
  const b = await readJsonBody(request);
  if (!b?.bank_key) return jsonResponse({ error: "Missing paper." }, 400, corsOrigin);
  const row = {
    bank_key: String(b.bank_key).slice(0, 80),
    bank_title: String(b.bank_title || "").slice(0, 200),
    subject_name: String(b.subject_name || "").slice(0, 120),
    score: Number(b.score) || 0,
    total: Number(b.total) || 0,
    seconds: Math.max(0, Math.round(Number(b.seconds) || 0)),
    answers: Array.isArray(b.answers) ? b.answers.slice(0, 200) : [],
    started_at: b.started_at || null,
    profile,
  };
  const rows = await supabasePost(env, "onti_attempts", row);
  try {
    await supabasePost(env, "onti_events", { kind: role === "owner" ? "owner_attempt" : "finish", detail: { bank: row.bank_key, score: row.score, total: row.total, seconds: row.seconds }, profile });
  } catch {}
  return jsonResponse({ row: Array.isArray(rows) ? rows[0] : rows }, 200, corsOrigin);
}

async function handleOntiEvent(request, env, corsOrigin) {
  const { role, profile } = await getOntiAccess(request, env);
  if (role !== "onti") return jsonResponse({ ok: true }, 200, corsOrigin);
  const b = await readJsonBody(request);
  const kind = String(b?.kind || "").slice(0, 40);
  if (!["open_practice", "start", "block_done", "view_plan"].includes(kind)) return jsonResponse({ error: "Unknown event." }, 400, corsOrigin);
  await supabasePost(env, "onti_events", { kind, detail: b?.detail && typeof b.detail === "object" ? b.detail : {}, profile });
  return jsonResponse({ ok: true }, 200, corsOrigin);
}

async function handleOntiModerate(request, env, corsOrigin) {
  const { role, profile } = await getOntiAccess(request, env);
  if (role !== "owner") return jsonResponse({ error: "Not allowed." }, 403, corsOrigin);
  const b = await readJsonBody(request);
  if (!b?.id) return jsonResponse({ error: "Missing attempt." }, 400, corsOrigin);
  const vals = {
    mod_comment: String(b.mod_comment || "").slice(0, 2000) || null,
    mod_overrides: b.mod_overrides && typeof b.mod_overrides === "object" ? b.mod_overrides : {},
    final_score: b.final_score == null ? null : Number(b.final_score),
    moderated_at: new Date().toISOString(),
  };
  const rows = await supabasePatch(env, "onti_attempts", { id: `eq.${b.id}`, profile: `eq.${profile}` }, vals);
  return jsonResponse({ row: Array.isArray(rows) ? rows[0] : rows }, 200, corsOrigin);
}

async function handleOntiStatus(request, env, corsOrigin) {
  const rows = await supabaseGet(env, "onti_settings", { select: "pin", profile: `eq.${ontiProfile(request)}`, limit: "1" });
  const pin = Array.isArray(rows) && rows[0] ? String(rows[0].pin || "") : "x";
  return jsonResponse({ pin_required: pin !== "" }, 200, corsOrigin);
}

async function handleOntiLogout(request, _env, corsOrigin) {
  return jsonResponse({ ok: true }, 200, corsOrigin, { "Set-Cookie": clearCookie(ontiCookieName(ontiProfile(request))) });
}

async function fetchAllLearnerResults(env) {
  const rows = await supabaseGet(env, "carissa_learner_activity_results", {
    select: "*",
    order: "updated_at.desc",
  });
  return Array.isArray(rows) ? rows : [];
}

async function handleTeacherResults(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return jsonResponse({ error: "Teacher session required." }, 401, corsOrigin);
  const url = new URL(request.url);
  const requestedClass = String(url.searchParams.get("class_name") || "").trim();
  const adminEmails = await getAdminAllowedEmails(env);
  const isAdmin = !!(session.email && adminEmails.includes(String(session.email).trim().toLowerCase()));
  // Admins may inspect any class; regular teachers are restricted to their linked classes.
  if (requestedClass && !isAdmin && !session.class_names.includes(requestedClass)) {
    return jsonResponse({ error: "You do not have access to that class." }, 403, corsOrigin);
  }
  const rows = await fetchAllLearnerResults(env);
  const allowed = isAdmin
    ? rows
    : rows.filter((row) => session.class_names.includes(String(row.class_name || "").trim()));
  const filtered = requestedClass
    ? allowed.filter((row) => String(row.class_name || "").trim() === requestedClass)
    : allowed;
  return jsonResponse({ results: filtered }, 200, corsOrigin);
}

async function handleLearnerResults(request, env, corsOrigin) {
  const session = await getLearnerSession(request, env);
  if (!session) return jsonResponse({ error: "Learner session required." }, 401, corsOrigin);
  const rows = await fetchAllLearnerResults(env);
  const filtered = rows.filter((row) =>
    String(row.learner_username || "").trim().toLowerCase() === session.username &&
    String(row.class_name || "").trim() === session.class_name &&
    String(row.surname || "").trim().toLowerCase() === String(session.surname || "").trim().toLowerCase() &&
    String(row.firstname || "").trim().toLowerCase() === String(session.firstname || "").trim().toLowerCase()
  );
  return jsonResponse({ results: filtered }, 200, corsOrigin);
}

async function handleLearnerResultUpsert(request, env, corsOrigin) {
  const session = await getLearnerSession(request, env);
  if (!session) return jsonResponse({ error: "Learner session required." }, 401, corsOrigin);
  const body = await readJsonBody(request);
  const assignmentId = String(body?.assignment_id || "").trim();
  if (!assignmentId) {
    return jsonResponse({ error: "Missing assignment_id." }, 400, corsOrigin);
  }
  const assignmentRows = await supabaseGet(env, "carissa_resource_assignments", {
    id: `eq.${assignmentId}`,
    select: "*",
    limit: "1",
  });
  const assignment = Array.isArray(assignmentRows) ? assignmentRows[0] : null;
  if (!assignment) {
    return jsonResponse({ error: "Assignment not found." }, 404, corsOrigin);
  }
  const norm = (v) => String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
  const classMatch = norm(assignment.class_name) === norm(session.class_name);
  const currentNameMatch =
    norm(assignment.surname) === norm(session.surname) &&
    norm(assignment.firstname) === norm(session.firstname);
  // Allow submissions even if the learner name was corrected after the assignment was created.
  // We store original_* in the learner session cookie during login/profile updates.
  const originalNameMatch =
    norm(assignment.surname) === norm(session.original_surname || session.surname) &&
    norm(assignment.firstname) === norm(session.original_firstname || session.firstname);
  const sameLearner = classMatch && (currentNameMatch || originalNameMatch);
  if (!sameLearner) {
    return jsonResponse({ error: "This assignment does not belong to the current learner." }, 403, corsOrigin);
  }
  const score = Math.max(0, Number.parseInt(body?.score ?? 0, 10) || 0);
  const maxScore = Math.max(1, Number.parseInt(body?.max_score ?? 100, 10) || 100);
  const resultStatus = String(body?.result_status || "in_progress").trim() === "completed"
    ? "completed"
    : "in_progress";
  const payload = {
    assignment_id: assignment.id,
    learner_username: session.username,
    class_name: session.class_name,
    surname: session.surname,
    firstname: session.firstname,
    resource_id: assignment.resource_id || body?.resource_id || null,
    result_status: resultStatus,
    score,
    max_score: maxScore,
    learner_notes: body?.learner_notes ? String(body.learner_notes).slice(0, 5000) : null,
    submitted_at: body?.submitted_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  // Full answer sheet (used by the Grade 4 mock exam so teachers can review what the learner wrote).
  if (body?.answer_data && typeof body.answer_data === "object") {
    try {
      const raw = JSON.stringify(body.answer_data);
      if (raw.length <= 40000) payload.answer_data = body.answer_data;
    } catch (_e) {}
  }
  const existingRows = await supabaseGet(env, "carissa_learner_activity_results", {
    assignment_id: `eq.${assignment.id}`,
    learner_username: `eq.${session.username}`,
    limit: "1",
  });
  const existing = Array.isArray(existingRows) ? existingRows[0] : null;

  // One-attempt enforcement (assessments only):
  // For assessment-style activities we block re-submission after completion; the only way to allow
  // another try is for the teacher to reset the mark (deletes result + sets assignment to assigned).
  if (existing?.id && String(existing.result_status || "").trim().toLowerCase() === "completed") {
    let isAssessment = false;
    try {
      const resourceId = assignment.resource_id || null;
      if (resourceId != null) {
        const resourceRows = await supabaseGet(env, "carissa_resources", {
          id: `eq.${resourceId}`,
          select: "title,url",
          limit: "1",
        });
        const resource = Array.isArray(resourceRows) ? resourceRows[0] : null;
        const t = String(resource?.title || "").toLowerCase();
        const u = String(resource?.url || "").toLowerCase();
        isAssessment = t.includes("assessment") || u.includes("assessment") || u.includes("mock-exam");
      }
    } catch (_e) {}
    if (isAssessment) {
      return jsonResponse(
        {
          error:
            "This assessment has already been submitted. If you need another try, please ask your teacher to reset your mark.",
        },
        409,
        corsOrigin
      );
    }
  }

  let savedRows;
  if (existing?.id) {
    savedRows = await supabasePatch(env, "carissa_learner_activity_results", { id: `eq.${existing.id}` }, payload);
  } else {
    savedRows = await supabasePost(env, "carissa_learner_activity_results", {
      ...payload,
      created_at: new Date().toISOString(),
    });
  }
  const result = Array.isArray(savedRows) ? savedRows[0] || payload : payload;

  // Keep assignment progress consistent for teacher dashboards.
  try {
    await supabasePatch(env, "carissa_resource_assignments", { id: `eq.${assignment.id}` }, {
      status: resultStatus === "completed" ? "completed" : "in_progress",
      updated_at: new Date().toISOString(),
    });
  } catch (_e) {}

  // Term 3 auto-sync (Typing Assessments → Admin "Term 3 assessment" table).
  // We store WPM (/5), Accuracy (/5), and Observation/sign-in (/10) in carissa_elearning_assessments.
  try {
    if (resultStatus === "completed") {
      const resourceId = assignment.resource_id || null;
      let resource = null;
      if (resourceId != null) {
        const resourceRows = await supabaseGet(env, "carissa_resources", {
          id: `eq.${resourceId}`,
          select: "title,url",
          limit: "1",
        });
        resource = Array.isArray(resourceRows) ? resourceRows[0] : null;
      }
      const title = String(resource?.title || "").toLowerCase();
      const url = String(resource?.url || "").toLowerCase();
      const isTypingAssessment = title.includes("typing assessment") || (title.includes("assessment") && url.includes("assessment"));

      if (isTypingAssessment) {
        const notes = String(payload.learner_notes || "");
        const matchNum = (re) => {
          const m = notes.match(re);
          return m ? Number(m[1]) : null;
        };
        const wpm = matchNum(/avg\s*wpm\s*:\s*([0-9]+)/i) ?? matchNum(/wpm\s*:\s*([0-9]+)/i);
        const acc = matchNum(/avg\s*accuracy\s*:\s*([0-9]+)/i) ?? matchNum(/accuracy\s*:\s*([0-9]+)/i) ?? score;

        const wpmScore = (wpm != null && wpm > 15) ? 5 : (wpm != null && wpm >= 10) ? 4 : 3;
        const accScore = (acc >= 90) ? 5 : (acc >= 85) ? 4 : 3;
        const obsScore = 10; // default: learner was able to sign in and complete the assessment

        const term = "Term 3";
        const year = new Date().getFullYear();
        const className = String(session.class_name || "").trim();
        const gradeMatch = className.match(/(\d+)/);
        const gradeNum = gradeMatch ? Number(gradeMatch[1]) : null;
        const phase = (gradeNum != null && gradeNum <= 3) ? "foundation" : "intermediate";
        const dateAssessed = String(payload.submitted_at || new Date().toISOString()).split("T")[0];

        const comments =
          `[AUTO_TYPING_ASSESSMENT]\n` +
          `WPM=${wpm == null ? "" : String(wpm)}\n` +
          `ACC=${String(acc)}\n` +
          `OBS=✓ Signed in\n` +
          `Bands: WPM (<10=3/5, 10–15=4/5, >15=5/5); Accuracy (<85=3/5, 85–90=4/5, 90–100=5/5).`;

        const assessPayload = {
          surname: session.surname,
          firstname: session.firstname,
          class_name: className,
          term,
          year,
          phase,
          date_assessed: dateAssessed,
          assessed_by: "System (Typing Assessment)",
          // DB expects JSON columns to be non-null
          oral_scores: {},
          oral_total: wpmScore,
          prac1_scores: {},
          prac1_total: accScore,
          prac2_scores: {},
          prac2_total: obsScore,
          grand_total: wpmScore + accScore + obsScore,
          comments,
          updated_at: new Date().toISOString(),
        };

        const existingAssessRows = await supabaseGet(env, "carissa_elearning_assessments", {
          class_name: `eq.${className}`,
          surname: `eq.${session.surname}`,
          firstname: `eq.${session.firstname}`,
          term: `eq.${term}`,
          year: `eq.${year}`,
          limit: "1",
        });
        const existingAssess = Array.isArray(existingAssessRows) ? existingAssessRows[0] : null;
        if (existingAssess?.id) {
          await supabasePatch(env, "carissa_elearning_assessments", { id: `eq.${existingAssess.id}` }, assessPayload);
        } else {
          await supabasePost(env, "carissa_elearning_assessments", {
            ...assessPayload,
            created_at: new Date().toISOString(),
          });
        }
      }
    }
  } catch (_e) {}

  return jsonResponse({ result }, 200, corsOrigin);
}

async function handleLearnerProfileUpdate(request, env, corsOrigin) {
  const session = await getLearnerSession(request, env);
  if (!session) return jsonResponse({ error: "Learner session required." }, 401, corsOrigin);
  const body = await readJsonBody(request);
  const newSurname = String(body?.surname || "").trim();
  const newFirstname = String(body?.firstname || "").trim();
  if (!newSurname || !newFirstname) {
    return jsonResponse({ error: "Missing surname or firstname." }, 400, corsOrigin);
  }

  const oldSurname = String(session.surname || "").trim();
  const oldFirstname = String(session.firstname || "").trim();
  if (newSurname === oldSurname && newFirstname === oldFirstname) {
    return jsonResponse({ ok: true, session }, 200, corsOrigin);
  }

  const className = String(session.class_name || "").trim();
  const username = String(session.username || "").trim().toLowerCase();
  const originalSurname = String(session.original_surname || oldSurname).trim();
  const originalFirstname = String(session.original_firstname || oldFirstname).trim();

  const result = await renameLearnerEverywhere(env, {
    className,
    originalSurname,
    originalFirstname,
    oldSurname,
    oldFirstname,
    newSurname,
    newFirstname,
    learnerUsername: username,
  });

  // 3) Issue a new learner session cookie with the updated name.
  const nextSession = buildSessionPayload(
    {
      ...session,
      surname: newSurname,
      firstname: newFirstname,
      original_surname: originalSurname,
      original_firstname: originalFirstname,
    },
    LEARNER_SESSION_MAX_AGE
  );
  const cookie = await createSessionCookie(env, COOKIE_NAMES.learner, nextSession, LEARNER_SESSION_MAX_AGE);
  return jsonResponse({ ok: true, result, session: nextSession }, 200, corsOrigin, { "Set-Cookie": cookie });
}

async function renameLearnerEverywhere(env, {
  className,
  originalSurname,
  originalFirstname,
  oldSurname,
  oldFirstname,
  newSurname,
  newFirstname,
  learnerNo = "",
  learnerUsername = "",
}) {
  const safeClass = String(className || "").trim();
  const safeOriginalSurname = String(originalSurname || "").trim();
  const safeOriginalFirstname = String(originalFirstname || "").trim();
  const safeOldSurname = String(oldSurname || "").trim();
  const safeOldFirstname = String(oldFirstname || "").trim();
  const safeNewSurname = String(newSurname || "").trim();
  const safeNewFirstname = String(newFirstname || "").trim();
  const safeLearnerNo = String(learnerNo || "").trim();
  const safeLearnerUsername = String(learnerUsername || "").trim().toLowerCase();
  const now = new Date().toISOString();

  if (!safeClass || !safeOriginalSurname || !safeOriginalFirstname || !safeNewSurname || !safeNewFirstname) {
    throw new Error("Missing learner identity details.");
  }

  // 1) Upsert override (stable key = original name from register)
  try {
    const existingRows = await supabaseGet(env, "carissa_learner_overrides", {
      class_name: `eq.${safeClass}`,
      original_surname: `eq.${safeOriginalSurname}`,
      original_firstname: `eq.${safeOriginalFirstname}`,
      limit: "1",
    });
    const existing = Array.isArray(existingRows) ? existingRows[0] : null;
    if (existing?.id) {
      await supabasePatch(env, "carissa_learner_overrides", { id: `eq.${existing.id}` }, {
        new_surname: safeNewSurname,
        new_firstname: safeNewFirstname,
        updated_at: now,
      });
    } else if (safeNewSurname !== safeOriginalSurname || safeNewFirstname !== safeOriginalFirstname) {
      await supabasePost(env, "carissa_learner_overrides", {
        class_name: safeClass,
        original_surname: safeOriginalSurname,
        original_firstname: safeOriginalFirstname,
        new_surname: safeNewSurname,
        new_firstname: safeNewFirstname,
        created_at: now,
        updated_at: now,
      });
    }
  } catch (_e) {
    // If overrides table isn't present, we still proceed with direct table updates below.
  }

  // 2) Cascade rename across the main tables used by the app.
  const patchByOldName = async (table) => {
    try {
      await supabasePatch(
        env,
        table,
        {
          class_name: `eq.${safeClass}`,
          surname: `eq.${safeOldSurname}`,
          firstname: `eq.${safeOldFirstname}`,
        },
        { surname: safeNewSurname, firstname: safeNewFirstname, updated_at: now }
      );
    } catch (_e) {}
  };
  const patchByLearnerNo = async (table, numberField) => {
    if (!safeLearnerNo) return;
    try {
      await supabasePatch(
        env,
        table,
        {
          class_name: `eq.${safeClass}`,
          [numberField]: `eq.${safeLearnerNo}`,
        },
        { surname: safeNewSurname, firstname: safeNewFirstname, updated_at: now }
      );
    } catch (_e) {}
  };
  const patchResults = async () => {
    try {
      if (safeLearnerUsername) {
        await supabasePatch(
          env,
          "carissa_learner_activity_results",
          { class_name: `eq.${safeClass}`, learner_username: `eq.${safeLearnerUsername}` },
          { surname: safeNewSurname, firstname: safeNewFirstname, updated_at: now }
        );
        return;
      }
      await supabasePatch(
        env,
        "carissa_learner_activity_results",
        { class_name: `eq.${safeClass}`, surname: `eq.${safeOldSurname}`, firstname: `eq.${safeOldFirstname}` },
        { surname: safeNewSurname, firstname: safeNewFirstname, updated_at: now }
      );
    } catch (_e) {}
  };

  await Promise.all([
    patchByOldName("carissa_resource_assignments"),
    patchByOldName("carissa_elearning_assessments"),
    patchByOldName("carissa_reading_assessments"),
    patchByOldName("carissa_interventions"),
    patchByOldName("carissa_sasams_marks"),
    patchByLearnerNo("carissa_sasams_marks", "learner_no"),
    patchByOldName("carissa_learner_payments"),
    patchByLearnerNo("carissa_learner_payments", "learner_number"),
    patchResults(),
  ]);

  return {
    class_name: safeClass,
    original_surname: safeOriginalSurname,
    original_firstname: safeOriginalFirstname,
    old_surname: safeOldSurname,
    old_firstname: safeOldFirstname,
    new_surname: safeNewSurname,
    new_firstname: safeNewFirstname,
    learner_no: safeLearnerNo || null,
    learner_username: safeLearnerUsername || null,
  };
}

async function handleTeacherLearnerNameUpdate(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return jsonResponse({ error: "Teacher session required." }, 401, corsOrigin);
  const body = await readJsonBody(request);
  const className = String(body?.class_name || "").trim();
  const originalSurname = String(body?.original_surname || "").trim();
  const originalFirstname = String(body?.original_firstname || "").trim();
  const oldSurname = String(body?.old_surname || originalSurname).trim();
  const oldFirstname = String(body?.old_firstname || originalFirstname).trim();
  const newSurname = String(body?.new_surname || "").trim();
  const newFirstname = String(body?.new_firstname || "").trim();
  const learnerNo = String(body?.learner_no || "").trim();
  const learnerUsername = String(body?.learner_username || "").trim().toLowerCase();

  if (!className || !originalSurname || !originalFirstname || !newSurname || !newFirstname) {
    return jsonResponse({ error: "Missing learner rename details." }, 400, corsOrigin);
  }

  const result = await renameLearnerEverywhere(env, {
    className,
    originalSurname,
    originalFirstname,
    oldSurname,
    oldFirstname,
    newSurname,
    newFirstname,
    learnerNo,
    learnerUsername,
  });
  return jsonResponse({ ok: true, result }, 200, corsOrigin);
}

async function mockExamPinRow(env, className) {
  const key = `mock_exam_pin::${className}`;
  const rows = await supabaseGet(env, "carissa_config", { key: `eq.${key}`, select: "*", limit: "1" });
  return { key, row: Array.isArray(rows) ? rows[0] : null };
}

async function handleMockExamPasswordTeacher(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return jsonResponse({ error: "Teacher session required." }, 401, corsOrigin);
  const url = new URL(request.url);
  let className;
  let body = null;
  if (request.method === "POST") {
    body = await readJsonBody(request);
    className = String(body?.class_name || "").trim();
  } else {
    className = String(url.searchParams.get("class_name") || "").trim();
  }
  if (!className || !session.class_names.includes(className)) {
    return jsonResponse({ error: "You do not have access to that class." }, 403, corsOrigin);
  }
  const { key, row } = await mockExamPinRow(env, className);
  if (request.method === "GET") {
    return jsonResponse({ pin: row ? String(row.value || "") : "" }, 200, corsOrigin);
  }
  const pin = String(body?.pin || "").trim();
  if (pin && !/^[A-Za-z0-9]{3,12}$/.test(pin)) {
    return jsonResponse({ error: "Use 3 to 12 letters or numbers." }, 400, corsOrigin);
  }
  if (row) {
    await supabasePatch(env, "carissa_config", { key: `eq.${key}` }, { value: pin, updated_at: new Date().toISOString() });
  } else if (pin) {
    await supabasePost(env, "carissa_config", { key, value: pin }, "return=minimal");
  }
  return jsonResponse({ ok: true, pin }, 200, corsOrigin);
}

const lcTrim = (v) => String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
function sameLearnerNames(aSur, aFirst, bSur, bFirst) {
  if (lcTrim(aSur) !== lcTrim(bSur)) return false;
  const a = lcTrim(aFirst), b = lcTrim(bFirst);
  return a === b || a.startsWith(b + " ") || b.startsWith(a + " ");
}

async function handleMockExamAssign(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return jsonResponse({ error: "Teacher session required." }, 401, corsOrigin);
  const body = await readJsonBody(request);
  const className = String(body?.class_name || "").trim();
  if (!className || !session.class_names.includes(className)) {
    return jsonResponse({ error: "You do not have access to that class." }, 403, corsOrigin);
  }
  const resourceId = body?.resource_id;
  const resRows = await supabaseGet(env, "carissa_resources", { id: `eq.${resourceId}`, select: "id,url,title", limit: "1" });
  const resource = Array.isArray(resRows) ? resRows[0] : null;
  if (!resource || !String(resource.url || "").toLowerCase().includes("mock-exam")) {
    return jsonResponse({ error: "That resource is not the mock exam." }, 400, corsOrigin);
  }
  const learners = (Array.isArray(body?.learners) ? body.learners : []).slice(0, 120)
    .map((l) => ({ surname: String(l?.surname || "").trim(), firstname: String(l?.firstname || "").trim() }))
    .filter((l) => l.surname && l.firstname);
  if (!learners.length) return jsonResponse({ error: "No learners were chosen." }, 400, corsOrigin);

  // Use the name each learner logs in with, so the exam appears on their own dashboard.
  const logins = await supabaseGet(env, "carissa_learner_payments", { class_name: `eq.${className}`, select: "surname,firstname", limit: "2000" });
  const loginRows = Array.isArray(logins) ? logins : [];
  const existing = await supabaseGet(env, "carissa_resource_assignments", { class_name: `eq.${className}`, resource_id: `eq.${resource.id}`, select: "surname,firstname", limit: "5000" });
  const haveRows = Array.isArray(existing) ? existing : [];
  const teacherName = `${session.first_name || ""} ${session.surname || ""}`.trim() || session.email || "Teacher";
  const toCreate = [];
  let skipped = 0;
  for (const l of learners) {
    const login = loginRows.find((r) => sameLearnerNames(r.surname, r.firstname, l.surname, l.firstname));
    const surname = login ? String(login.surname).trim() : l.surname;
    const firstname = login ? String(login.firstname).trim() : l.firstname;
    const dup = haveRows.some((r) => sameLearnerNames(r.surname, r.firstname, surname, firstname)) ||
      toCreate.some((r) => sameLearnerNames(r.surname, r.firstname, surname, firstname));
    if (dup) { skipped++; continue; }
    toCreate.push({ resource_id: resource.id, class_name: className, assign_type: "learner", assigned_by: teacherName, due_date: null, notes: String(resource.title || "English Mock Exam"), surname, firstname });
  }
  for (let i = 0; i < toCreate.length; i += 60) {
    await supabasePost(env, "carissa_resource_assignments", toCreate.slice(i, i + 60), "return=minimal");
  }
  return jsonResponse({ ok: true, created: toCreate.length, skipped }, 200, corsOrigin);
}

async function handleMockExamCheck(request, env, corsOrigin) {
  const session = await getLearnerSession(request, env);
  if (!session) return jsonResponse({ error: "Learner session required." }, 401, corsOrigin);
  const body = await readJsonBody(request);
  const assignmentId = String(body?.assignment_id || "").trim();
  if (!assignmentId) return jsonResponse({ error: "Missing assignment_id." }, 400, corsOrigin);
  const rows = await supabaseGet(env, "carissa_resource_assignments", { id: `eq.${assignmentId}`, select: "class_name", limit: "1" });
  const className = Array.isArray(rows) && rows[0] ? String(rows[0].class_name || "").trim() : "";
  if (!className || className !== session.class_name) {
    return jsonResponse({ error: "That test is not assigned to you." }, 403, corsOrigin);
  }
  const { row } = await mockExamPinRow(env, className);
  const pin = row ? String(row.value || "").trim() : "";
  if (!pin) return jsonResponse({ state: "locked" }, 200, corsOrigin);
  if (body?.pin === undefined || body?.pin === null) return jsonResponse({ state: "required" }, 200, corsOrigin);
  const ok = String(body.pin).trim().toLowerCase() === pin.toLowerCase();
  return jsonResponse({ state: ok ? "ok" : "wrong" }, 200, corsOrigin);
}

async function handleTeacherResultReset(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return jsonResponse({ error: "Teacher session required." }, 401, corsOrigin);
  const body = await readJsonBody(request);
  const assignmentId = String(body?.assignment_id || "").trim();
  if (!assignmentId) {
    return jsonResponse({ error: "Missing assignment_id." }, 400, corsOrigin);
  }

  const assignmentRows = await supabaseGet(env, "carissa_resource_assignments", {
    id: `eq.${assignmentId}`,
    select: "*",
    limit: "1",
  });
  const assignment = Array.isArray(assignmentRows) ? assignmentRows[0] : null;
  if (!assignment) {
    return jsonResponse({ error: "Assignment not found." }, 404, corsOrigin);
  }
  const assignmentClass = String(assignment.class_name || "").trim();
  if (!assignmentClass || !session.class_names.includes(assignmentClass)) {
    return jsonResponse({ error: "You do not have access to that assignment." }, 403, corsOrigin);
  }

  // Delete learner result(s) for this assignment. (Normally 1 row per assignment.)
  await supabaseDelete(env, "carissa_learner_activity_results", {
    assignment_id: `eq.${assignment.id}`,
  }, "return=minimal");

  // Reset assignment status back to assigned (so the teacher sees it as awaiting mark again).
  try {
    await supabasePatch(env, "carissa_resource_assignments", { id: `eq.${assignment.id}` }, {
      status: "assigned",
      updated_at: new Date().toISOString(),
    });
  } catch (_e) {}

  return jsonResponse({ ok: true }, 200, corsOrigin);
}

let _adminAllowCache = { at: 0, emails: [] };
async function getAdminAllowedEmails(env) {
  const now = Date.now();
  if (_adminAllowCache.emails.length && now - _adminAllowCache.at < 5 * 60 * 1000) {
    return _adminAllowCache.emails;
  }
  try {
    const cfg = await supabaseGet(env, "carissa_config", { key: "eq.admin_pin", select: "*", limit: "1" });
    const row = Array.isArray(cfg) ? cfg[0] : null;
    const parsed = safeJsonParse(String(row?.value || "{}"), {});
    const emails = Array.isArray(parsed?.shared_admin_teachers)
      ? parsed.shared_admin_teachers.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean)
      : [];
    _adminAllowCache = { at: now, emails };
    return emails;
  } catch (_e) {
    _adminAllowCache = { at: now, emails: [] };
    return [];
  }
}

const CLASS_RACE_CONFIG_PREFIX = "class_race_progress::";
const CLASS_RACE_LOBBY_PREFIX = "class_race_lobby::";
function classRaceConfigKey(roomId, clientId) {
  return `${CLASS_RACE_CONFIG_PREFIX}${String(roomId || "").trim()}::${String(clientId || "").trim()}`;
}
function classRaceLobbyKey(roomId) {
  return `${CLASS_RACE_LOBBY_PREFIX}${String(roomId || "").trim()}`;
}

async function getClassRaceLobby(env, roomId) {
  const lobbyKey = classRaceLobbyKey(roomId);
  const rows = await supabaseGet(env, "carissa_config", {
    key: `eq.${lobbyKey}`,
    select: "value",
    limit: "1",
  }).catch(() => []);
  const raw = Array.isArray(rows) && rows.length ? rows[0]?.value : null;
  return safeJsonParse(String(raw || "{}"), null);
}

async function upsertClassRaceLobby(env, roomId, patch = {}) {
  const lobbyKey = classRaceLobbyKey(roomId);
  const current = (await getClassRaceLobby(env, roomId)) || {};
  const next = {
    room_id: roomId,
    status: "waiting",
    admin_client_id: "",
    admin_name: "",
    round_id: "",
    countdown_started_at: null,
    go_at: null,
    difficulty: "easy",
    ...current,
    ...patch,
    room_id: roomId,
    updated_at: new Date().toISOString(),
  };

  const exists = await supabaseGet(env, "carissa_config", {
    key: `eq.${lobbyKey}`,
    select: "key",
    limit: "1",
  }).catch(() => []);

  if (Array.isArray(exists) && exists.length) {
    await supabasePatch(env, "carissa_config", { key: `eq.${lobbyKey}` }, { value: JSON.stringify(next) });
  } else {
    await supabasePost(env, "carissa_config", { key: lobbyKey, value: JSON.stringify(next) }, "return=minimal");
  }
  return next;
}

async function handleClassRaceHeartbeat(request, env, corsOrigin) {
  const body = await readJsonBody(request);
  const roomId = String(body?.room_id || "").trim();
  const clientId = String(body?.client_id || "").trim();
  const racerName = String(body?.racer_name || "Learner").trim().slice(0, 40);
  if (!roomId || !clientId) {
    return jsonResponse({ error: "Missing room_id or client_id." }, 400, corsOrigin);
  }

  const rowKey = classRaceConfigKey(roomId, clientId);
  const payload = {
    room_id: roomId,
    client_id: clientId,
    racer_name: racerName || "Learner",
    progress: Math.max(0, Math.min(100, Number(body?.progress || 0))),
    wpm: Math.max(0, Math.min(300, Math.round(Number(body?.wpm || 0)))),
    accuracy: Math.max(0, Math.min(100, Math.round(Number(body?.accuracy || 100)))),
    status: String(body?.status || "racing").trim().toLowerCase(),
    difficulty: String(body?.difficulty || "easy").trim().toLowerCase(),
    updated_at: new Date().toISOString(),
  };

  const existing = await supabaseGet(env, "carissa_config", {
    key: `eq.${rowKey}`,
    select: "key",
    limit: "1",
  });

  if (Array.isArray(existing) && existing.length) {
    await supabasePatch(env, "carissa_config", { key: `eq.${rowKey}` }, { value: JSON.stringify(payload) });
  } else {
    await supabasePost(env, "carissa_config", { key: rowKey, value: JSON.stringify(payload) }, "return=minimal");
  }

  const lobby = await getClassRaceLobby(env, roomId);
  let nextLobby = lobby;
  if (!lobby || !String(lobby.admin_client_id || "").trim()) {
    nextLobby = await upsertClassRaceLobby(env, roomId, {
      admin_client_id: clientId,
      admin_name: racerName || "Learner",
      difficulty: String(body?.difficulty || "easy").trim().toLowerCase() || "easy",
      status: "waiting",
    });
  }

  return jsonResponse({ ok: true, lobby: nextLobby || null }, 200, corsOrigin);
}

async function handleClassRaceRoom(request, env, corsOrigin) {
  const url = new URL(request.url);
  const roomId = String(url.searchParams.get("room_id") || "").trim();
  if (!roomId) return jsonResponse({ error: "Missing room_id." }, 400, corsOrigin);

  const prefix = classRaceConfigKey(roomId, "");
  const rows = await supabaseGet(env, "carissa_config", {
    key: `like.${prefix}*`,
    select: "key,value",
    limit: "60",
  }).catch(() => []);

  const minTs = Date.now() - (2 * 60 * 1000);
  const liveRows = (Array.isArray(rows) ? rows : [])
    .map((row) => safeJsonParse(String(row?.value || "{}"), null))
    .filter((row) => row && String(row.room_id || "") === roomId)
    .filter((row) => {
      const ts = Date.parse(String(row.updated_at || ""));
      return Number.isFinite(ts) && ts >= minTs;
    })
    .sort((a, b) => Number(b.progress || 0) - Number(a.progress || 0))
    .slice(0, 25);

  let lobby = await getClassRaceLobby(env, roomId);
  const adminId = String(lobby?.admin_client_id || "").trim();
  const adminStillLive = !!(adminId && liveRows.some((row) => String(row?.client_id || "") === adminId));
  const lobbyGoAt = Date.parse(String(lobby?.go_at || ""));
  const countdownExpired = Number.isFinite(lobbyGoAt) ? lobbyGoAt < (Date.now() - 10000) : true;
  if ((!lobby || !adminId) && liveRows.length) {
    const first = liveRows[0];
    lobby = await upsertClassRaceLobby(env, roomId, {
      admin_client_id: String(first?.client_id || "").trim(),
      admin_name: String(first?.racer_name || "Learner").trim().slice(0, 40),
      difficulty: String(first?.difficulty || "easy").trim().toLowerCase() || "easy",
      status: "waiting",
    });
  } else if (lobby && !adminStillLive && countdownExpired && liveRows.length) {
    const first = liveRows[0];
    lobby = await upsertClassRaceLobby(env, roomId, {
      admin_client_id: String(first?.client_id || "").trim(),
      admin_name: String(first?.racer_name || "Learner").trim().slice(0, 40),
      difficulty: String(first?.difficulty || lobby?.difficulty || "easy").trim().toLowerCase() || "easy",
      status: "waiting",
    });
  }

  return jsonResponse({ rows: liveRows, lobby: lobby || null }, 200, corsOrigin);
}

async function handleClassRaceLobbyStart(request, env, corsOrigin) {
  const body = await readJsonBody(request);
  const roomId = String(body?.room_id || "").trim();
  const clientId = String(body?.client_id || "").trim();
  const racerName = String(body?.racer_name || "Learner").trim().slice(0, 40);
  const difficulty = String(body?.difficulty || "easy").trim().toLowerCase() || "easy";
  if (!roomId || !clientId) {
    return jsonResponse({ error: "Missing room_id or client_id." }, 400, corsOrigin);
  }

  let lobby = await getClassRaceLobby(env, roomId);
  if (!lobby || !String(lobby.admin_client_id || "").trim()) {
    lobby = await upsertClassRaceLobby(env, roomId, {
      admin_client_id: clientId,
      admin_name: racerName || "Learner",
      difficulty,
      status: "waiting",
    });
  }

  if (String(lobby.admin_client_id || "").trim() !== clientId) {
    return jsonResponse({ error: "Only the room admin can start the race.", lobby }, 403, corsOrigin);
  }

  const now = Date.now();
  const nextLobby = await upsertClassRaceLobby(env, roomId, {
    admin_client_id: clientId,
    admin_name: racerName || "Learner",
    difficulty,
    status: "countdown",
    round_id: `r_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    countdown_started_at: new Date(now).toISOString(),
    go_at: new Date(now + 3200).toISOString(),
  });
  return jsonResponse({ ok: true, lobby: nextLobby }, 200, corsOrigin);
}

async function requireAdminTeacher(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return { ok: false, res: jsonResponse({ error: "Teacher session required." }, 401, corsOrigin) };
  const allowed = await getAdminAllowedEmails(env);
  if (!allowed.includes(String(session.email || "").trim().toLowerCase())) {
    return { ok: false, res: jsonResponse({ error: "Admin access required." }, 403, corsOrigin) };
  }
  return { ok: true, session };
}

async function requireTeacher(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return { ok: false, res: jsonResponse({ error: "Teacher session required." }, 401, corsOrigin) };
  return { ok: true, session };
}

// ---------------------------------------------------------------------------
// Lesson planning (Mrs E. Makandiwona and the Departmental Heads)
// The Lesson Planning tool is limited to named staff. Access is decided on the
// server from the signed teacher session (never from the browser), so nobody
// else can read or write these plans even by calling the API directly.
// Optional: set LESSON_PLAN_EMAILS (comma separated) to also allow exact emails.
// ---------------------------------------------------------------------------
const LESSON_PLAN_EDUCATOR_LABEL = "Mrs E. Makandiwona";

function lessonPlanNorm(v) {
  return String(v || "").toLowerCase().replace(/[^a-z]/g, "");
}

// Staff who can use Lesson Planning: Mrs E. Makandiwona, the Departmental Heads, the Acting Principal and the ICT Coordinator.
// Matched on surname plus first initial (the staff list only gives initials).
const LESSON_PLAN_PEOPLE = [
  { first: "e", surname: "makandiwona", first_full: "ethinah" },
  { first: "m", surname: "makgato" },
  { first: "m", surname: "moyo" },
  { first: "t", surname: "mkhonza" },
  { first: "r", surname: "duma" },
  { first: "s", surname: "zivona" },
  { first: "f", surname: "ngomane" },
  { first: "l", surname: "mogajane" }, // ICT Coordinator
  { first: "r", surname: "mashinini" }, // Acting Principal
  { first: "r", surname: "mashishini" }, // spelling variant
];

function lessonPlanPerson(session) {
  if (!session) return null;
  const first = lessonPlanNorm(session.first_name);
  const sur = lessonPlanNorm(session.surname);
  if (!first || !sur) return null;
  return (
    LESSON_PLAN_PEOPLE.find(
      (p) => sur.includes(p.surname) && first.charAt(0) === p.first && (!p.first_full || first.includes(p.first_full))
    ) || null
  );
}

function lessonPlanAllowed(session, env) {
  if (!session) return false;
  const email = String(session.email || "").trim().toLowerCase();
  const extra = String((env && env.LESSON_PLAN_EMAILS) || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (email && extra.includes(email)) return true;
  return !!lessonPlanPerson(session);
}

function lessonPlanEducatorLabel(session) {
  const person = lessonPlanPerson(session);
  if (person && person.surname === "makandiwona") return LESSON_PLAN_EDUCATOR_LABEL;
  const first = String((session && session.first_name) || "").trim();
  const sur = String((session && session.surname) || "").trim();
  return [first ? first.charAt(0).toUpperCase() + "." : "", sur].filter(Boolean).join(" ");
}

async function requireLessonPlanTeacher(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth;
  if (!lessonPlanAllowed(auth.session, env)) {
    return { ok: false, res: jsonResponse({ error: "Lesson planning is not available for this account." }, 403, corsOrigin) };
  }
  return auth;
}

function lessonPlanRecordsFromRow(row) {
  const list = row && row.data && Array.isArray(row.data.lesson_plans) ? row.data.lesson_plans : [];
  return list.slice().sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
}

async function saveLessonPlanRecords(env, email, name, records) {
  const saved = await supabasePost(
    env,
    "carissa_lesson_plans?on_conflict=teacher_email",
    {
      teacher_email: email,
      teacher_name: name || null,
      data: { lesson_plans: records },
      updated_at: new Date().toISOString(),
    },
    "resolution=merge-duplicates,return=representation"
  );
  const savedRow = Array.isArray(saved) ? saved[0] : saved;
  return lessonPlanRecordsFromRow(savedRow);
}

async function handleLessonPlanAccess(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return jsonResponse({ allowed: false, signedIn: false }, 200, corsOrigin);
  const allowed = lessonPlanAllowed(session, env);
  return jsonResponse(allowed ? { allowed: true, signedIn: true, educator: lessonPlanEducatorLabel(session), dh: lessonPlanPerson(session) && lessonPlanPerson(session).surname === "makandiwona" ? "Mrs M.Moyo" : "" } : { allowed: false, signedIn: true }, 200, corsOrigin);
}

async function handleLessonPlanGet(request, env, corsOrigin) {
  const auth = await requireLessonPlanTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const email = String(auth.session.email || "").trim().toLowerCase();
  if (!email) return jsonResponse({ records: [] }, 200, corsOrigin);
  const rows = await supabaseGet(env, "carissa_lesson_plans", { select: "*", teacher_email: `eq.${email}`, limit: "1" });
  const row = Array.isArray(rows) && rows.length ? rows[0] : null;
  return jsonResponse({ records: lessonPlanRecordsFromRow(row) }, 200, corsOrigin);
}

async function handleLessonPlanSave(request, env, corsOrigin) {
  const auth = await requireLessonPlanTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const body = await readJsonBody(request);
  const email = String(auth.session.email || "").trim().toLowerCase();
  if (!email) return jsonResponse({ error: "Teacher email missing." }, 400, corsOrigin);
  const fields = (body && typeof body.data === "object" && body.data && !Array.isArray(body.data)) ? body.data : null;
  if (!fields) return jsonResponse({ error: "Lesson plan data missing." }, 400, corsOrigin);
  if (JSON.stringify(fields).length > 200000) return jsonResponse({ error: "This lesson plan is too large to save." }, 413, corsOrigin);
  const now = new Date().toISOString();
  const recordId =
    (body && typeof body.id === "string" && body.id.trim()) ||
    (crypto && crypto.randomUUID ? crypto.randomUUID() : "lp-" + Date.now());
  const incoming = {
    id: recordId,
    title: String(body.title || "").trim().slice(0, 200),
    grade: String(body.grade || "").trim().slice(0, 40),
    topic: String(body.topic || "").trim().slice(0, 300),
    updated_at: now,
    fields,
  };
  const name = [auth.session.first_name, auth.session.surname].map((p) => String(p || "").trim()).filter(Boolean).join(" ");
  const rows = await supabaseGet(env, "carissa_lesson_plans", { select: "*", teacher_email: `eq.${email}`, limit: "1" });
  const existing = Array.isArray(rows) && rows.length ? rows[0] : null;
  const current = lessonPlanRecordsFromRow(existing);
  const idx = current.findIndex((r) => r.id === recordId);
  if (idx >= 0) {
    incoming.created_at = current[idx].created_at || now;
    current[idx] = incoming;
  } else {
    incoming.created_at = now;
    current.unshift(incoming);
  }
  const records = await saveLessonPlanRecords(env, email, name, current);
  return jsonResponse({ ok: true, record: incoming, records }, 200, corsOrigin);
}

async function handleLessonPlanDelete(request, env, corsOrigin) {
  const auth = await requireLessonPlanTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const body = await readJsonBody(request);
  const email = String(auth.session.email || "").trim().toLowerCase();
  const id = body && typeof body.id === "string" ? body.id.trim() : "";
  if (!email || !id) return jsonResponse({ error: "Record id missing." }, 400, corsOrigin);
  const rows = await supabaseGet(env, "carissa_lesson_plans", { select: "*", teacher_email: `eq.${email}`, limit: "1" });
  const existing = Array.isArray(rows) && rows.length ? rows[0] : null;
  const current = lessonPlanRecordsFromRow(existing).filter((r) => r.id !== id);
  const records = await saveLessonPlanRecords(env, email, existing?.teacher_name || null, current);
  return jsonResponse({ ok: true, records }, 200, corsOrigin);
}

// ---------------------------------------------------------------------------
// Pre & post moderation records (every signed-in teacher; each sees only their own)
// ---------------------------------------------------------------------------
function moderationRecordsFromRow(row) {
  const list = row && row.data && Array.isArray(row.data.moderation_records) ? row.data.moderation_records : [];
  return list.slice().sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
}

async function saveModerationRecords(env, email, name, records) {
  const saved = await supabasePost(
    env,
    "carissa_moderation_records?on_conflict=teacher_email",
    {
      teacher_email: email,
      teacher_name: name || null,
      data: { moderation_records: records },
      updated_at: new Date().toISOString(),
    },
    "resolution=merge-duplicates,return=representation"
  );
  const savedRow = Array.isArray(saved) ? saved[0] : saved;
  return moderationRecordsFromRow(savedRow);
}

async function handleModerationGet(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const email = String(auth.session.email || "").trim().toLowerCase();
  if (!email) return jsonResponse({ records: [] }, 200, corsOrigin);
  const rows = await supabaseGet(env, "carissa_moderation_records", { select: "*", teacher_email: `eq.${email}`, limit: "1" });
  const row = Array.isArray(rows) && rows.length ? rows[0] : null;
  return jsonResponse({ records: moderationRecordsFromRow(row) }, 200, corsOrigin);
}

async function handleModerationSave(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const body = await readJsonBody(request);
  const email = String(auth.session.email || "").trim().toLowerCase();
  if (!email) return jsonResponse({ error: "Teacher email missing." }, 400, corsOrigin);
  const fields = (body && typeof body.data === "object" && body.data && !Array.isArray(body.data)) ? body.data : null;
  if (!fields) return jsonResponse({ error: "Moderation data missing." }, 400, corsOrigin);
  if (JSON.stringify(fields).length > 200000) return jsonResponse({ error: "This moderation form is too large to save." }, 413, corsOrigin);
  const now = new Date().toISOString();
  const recordId =
    (body && typeof body.id === "string" && body.id.trim()) ||
    (crypto && crypto.randomUUID ? crypto.randomUUID() : "mod-" + Date.now());
  const incoming = {
    id: recordId,
    subject: String(body.subject || "").trim().slice(0, 200),
    grade: String(body.grade || "").trim().slice(0, 40),
    educator: String(body.educator || "").trim().slice(0, 200),
    updated_at: now,
    fields,
  };
  const name = [auth.session.first_name, auth.session.surname].map((p) => String(p || "").trim()).filter(Boolean).join(" ");
  const rows = await supabaseGet(env, "carissa_moderation_records", { select: "*", teacher_email: `eq.${email}`, limit: "1" });
  const existing = Array.isArray(rows) && rows.length ? rows[0] : null;
  const current = moderationRecordsFromRow(existing);
  const idx = current.findIndex((r) => r.id === recordId);
  if (idx >= 0) {
    incoming.created_at = current[idx].created_at || now;
    current[idx] = incoming;
  } else {
    incoming.created_at = now;
    current.unshift(incoming);
  }
  const records = await saveModerationRecords(env, email, name, current);
  return jsonResponse({ ok: true, record: incoming, records }, 200, corsOrigin);
}

async function handleModerationDelete(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const body = await readJsonBody(request);
  const email = String(auth.session.email || "").trim().toLowerCase();
  const id = body && typeof body.id === "string" ? body.id.trim() : "";
  if (!email || !id) return jsonResponse({ error: "Record id missing." }, 400, corsOrigin);
  const rows = await supabaseGet(env, "carissa_moderation_records", { select: "*", teacher_email: `eq.${email}`, limit: "1" });
  const existing = Array.isArray(rows) && rows.length ? rows[0] : null;
  const current = moderationRecordsFromRow(existing).filter((r) => r.id !== id);
  const records = await saveModerationRecords(env, email, existing?.teacher_name || null, current);
  return jsonResponse({ ok: true, records }, 200, corsOrigin);
}

function spipRecordsFromRow(row) {
  if (!row || !row.data) return [];
  if (Array.isArray(row.data.spip_records)) {
    return row.data.spip_records.slice().sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  }
  // legacy single-draft row: wrap its flat form data into a single record
  return [
    {
      id: "legacy-" + (row.updated_at || "draft"),
      className: row.class_name || "",
      subject: row.subject || "",
      created_at: row.created_at || row.updated_at || new Date().toISOString(),
      updated_at: row.updated_at || new Date().toISOString(),
      fields: row.data,
    },
  ];
}

// Strip the heavy base64 file payload from a record before sending it to the
// browser; keep only the metadata. The file itself is fetched on demand from
// /api/spip/attachment so that listing records stays lightweight.
function publicSpipRecord(record) {
  if (!record) return record;
  const out = { ...record };
  const a = out.attachment;
  if (a && typeof a === "object") {
    out.attachment = {
      name: a.name || "",
      type: a.type || "",
      size: Number(a.size) || 0,
      importedVersion: Number(a.importedVersion) || 0,
    };
  } else {
    out.attachment = null;
  }
  return out;
}

function publicSpipRecords(records) {
  return (records || []).map(publicSpipRecord);
}

async function handleSpipDraftGet(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const email = String(auth.session.email || "").trim().toLowerCase();
  if (!email) return jsonResponse({ records: [] }, 200, corsOrigin);
  const rows = await supabaseGet(env, "carissa_spip_drafts", {
    select: "*",
    teacher_email: `eq.${email}`,
    limit: "1",
  });
  const row = Array.isArray(rows) && rows.length ? rows[0] : null;
  return jsonResponse({ records: publicSpipRecords(spipRecordsFromRow(row)) }, 200, corsOrigin);
}

async function handleSpipDraftSave(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const body = await readJsonBody(request);
  const email = String(auth.session.email || "").trim().toLowerCase();
  if (!email) return jsonResponse({ error: "Teacher email missing." }, 400, corsOrigin);
  const name = [auth.session.first_name, auth.session.surname]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(" ");
  const fields = (body && typeof body.data === "object" && body.data) || {};
  const now = new Date().toISOString();
  const recordId =
    (body && typeof body.id === "string" && body.id.trim()) ||
    (crypto && crypto.randomUUID ? crypto.randomUUID() : "rec-" + Date.now());
  const incoming = {
    id: recordId,
    className: String(body?.className || "").trim() || "",
    subject: String(body?.subject || "").trim() || "",
    updated_at: now,
    fields,
  };
  // An uploaded file arrives as a data URL. Store it in Supabase Storage and
  // keep only a reference on the record; if storage is unavailable, fall back to
  // keeping the base64 inline so the upload still succeeds.
  const att = body && body.attachment;
  if (att && typeof att === "object" && typeof att.data === "string" && att.data) {
    const displayName = String(att.name || "spip.pdf");
    try {
      await ensureSpipBucket(env);
      const decoded = decodeDataUrl(att.data);
      const storageFilename = displayName.replace(/[\/\\\u0000-\u001f\u007f]/g, "_").slice(-180) || "spip.pdf";
      const objectPath = `${encodeURIComponent(email)}/${recordId}-${Date.now()}-${encodeURIComponent(storageFilename)}`;
      await storageUploadSpip(env, objectPath, decoded.bytes, decoded.type);
      incoming.attachment = {
        name: displayName,
        type: decoded.type || String(att.type || "application/pdf"),
        size: decoded.bytes.length,
        importedVersion: Number(att.importedVersion) || 0,
        path: objectPath,
      };
    } catch (_e) {
      incoming.attachment = {
        name: displayName,
        type: String(att.type || "application/pdf"),
        size: Number(att.size) || 0,
        importedVersion: Number(att.importedVersion) || 0,
        data: att.data,
      };
    }
  }

  const rows = await supabaseGet(env, "carissa_spip_drafts", {
    select: "*",
    teacher_email: `eq.${email}`,
    limit: "1",
  });
  const existing = Array.isArray(rows) && rows.length ? rows[0] : null;
  const currentRecords = spipRecordsFromRow(existing);
  const idx = currentRecords.findIndex((r) => r.id === recordId);
  if (
    att &&
    typeof att === "object" &&
    !(typeof att.data === "string" && att.data) &&
    idx >= 0 &&
    currentRecords[idx].attachment
  ) {
    const currentAttachment = currentRecords[idx].attachment;
    incoming.attachment = {
      ...currentAttachment,
      importedVersion: Math.max(
        Number(currentAttachment.importedVersion) || 0,
        Number(att.importedVersion) || 0
      ),
    };
  }
  if (idx >= 0) {
    incoming.created_at = currentRecords[idx].created_at || now;
    currentRecords[idx] = { ...currentRecords[idx], ...incoming };
  } else {
    incoming.created_at = now;
    currentRecords.unshift(incoming);
  }

  const row = {
    teacher_email: email,
    teacher_name: name || null,
    class_name: incoming.className || null,
    subject: incoming.subject || null,
    data: { spip_records: currentRecords },
    updated_at: now,
  };
  const saved = await supabasePost(
    env,
    "carissa_spip_drafts?on_conflict=teacher_email",
    row,
    "resolution=merge-duplicates,return=representation"
  );
  const savedRow = Array.isArray(saved) ? saved[0] : saved;
  return jsonResponse(
    { ok: true, record: publicSpipRecord(incoming), records: publicSpipRecords(spipRecordsFromRow(savedRow)) },
    200,
    corsOrigin
  );
}

async function handleSpipDraftDelete(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const body = await readJsonBody(request);
  const email = String(auth.session.email || "").trim().toLowerCase();
  const id = body && typeof body.id === "string" ? body.id.trim() : "";
  if (!email || !id) return jsonResponse({ error: "Record id missing." }, 400, corsOrigin);
  const rows = await supabaseGet(env, "carissa_spip_drafts", {
    select: "*",
    teacher_email: `eq.${email}`,
    limit: "1",
  });
  const existing = Array.isArray(rows) && rows.length ? rows[0] : null;
  const currentRecords = spipRecordsFromRow(existing).filter((r) => r.id !== id);
  const now = new Date().toISOString();
  const row = {
    teacher_email: email,
    teacher_name: existing?.teacher_name || null,
    class_name: currentRecords[0]?.className || null,
    subject: currentRecords[0]?.subject || null,
    data: { spip_records: currentRecords },
    updated_at: now,
  };
  const saved = await supabasePost(
    env,
    "carissa_spip_drafts?on_conflict=teacher_email",
    row,
    "resolution=merge-duplicates,return=representation"
  );
  const savedRow = Array.isArray(saved) ? saved[0] : saved;
  return jsonResponse({ ok: true, records: publicSpipRecords(spipRecordsFromRow(savedRow)) }, 200, corsOrigin);
}

// Serve the file attached to one of the signed-in teacher's SPIP records.
async function handleSpipDraftAttachmentGet(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const email = String(auth.session.email || "").trim().toLowerCase();
  const url = new URL(request.url);
  const id = (url.searchParams.get("id") || "").trim();
  if (!email || !id) return jsonResponse({ error: "Record id missing." }, 400, corsOrigin);
  const rows = await supabaseGet(env, "carissa_spip_drafts", {
    select: "*",
    teacher_email: `eq.${email}`,
    limit: "1",
  });
  const row = Array.isArray(rows) && rows.length ? rows[0] : null;
  const record = spipRecordsFromRow(row).find((r) => r.id === id);
  const attachment = record && record.attachment;
  if (!attachment) {
    return jsonResponse({ error: "No file is attached to this record." }, 404, corsOrigin);
  }
  let bytes = null;
  let contentType = attachment.type || "application/pdf";
  if (typeof attachment.path === "string" && attachment.path) {
    const stored = await storageDownloadSpip(env, attachment.path);
    if (!stored.ok) {
      return jsonResponse({ error: "The stored file could not be found." }, 404, corsOrigin);
    }
    bytes = new Uint8Array(await stored.arrayBuffer());
    contentType = stored.headers.get("content-type") || contentType;
  } else if (typeof attachment.data === "string" && attachment.data) {
    const dataUrl = attachment.data;
    const comma = dataUrl.indexOf(",");
    const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    try {
      const binary = atob(base64);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    } catch (_e) {
      return jsonResponse({ error: "The stored file could not be decoded." }, 500, corsOrigin);
    }
  } else {
    return jsonResponse({ error: "No file is attached to this record." }, 404, corsOrigin);
  }
  const filename = String(attachment.name || "spip.pdf").replace(/["\r\n]/g, "") || "spip.pdf";
  const safeFilename = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encodedFilename = encodeURIComponent(filename).replace(/['()*]/g, (c) =>
    "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
  if (/\.pdf$/i.test(filename)) contentType = "application/pdf";
  else if (/\.docx$/i.test(filename)) {
    contentType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  const disposition = url.searchParams.get("download") === "1" ? "attachment" : "inline";
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": contentType || "application/octet-stream",
      "content-disposition": `${disposition}; filename="${safeFilename}"; filename*=UTF-8''${encodedFilename}`,
      "access-control-allow-origin": corsOrigin,
      "access-control-allow-credentials": "true",
    },
  });
}

function emailAddressOf(value) {
  if (typeof value === "string") return value.trim().toLowerCase();
  if (value && typeof value === "object" && typeof value.email === "string") {
    return value.email.trim().toLowerCase();
  }
  return "";
}

function isValidEmailAddress(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function htmlToPlainText(html) {
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function emailErrorStatus(code) {
  if (code === "E_RATE_LIMIT_EXCEEDED" || code === "E_DAILY_LIMIT_EXCEEDED") return 429;
  if (code === "E_ACCOUNT_SUSPENDED") return 503;
  if (typeof code === "string" && code.startsWith("E_") && code !== "E_DELIVERY_FAILED" && code !== "E_INTERNAL_SERVER_ERROR") {
    return 400;
  }
  return 502;
}

// ---- Sent email folder (history + attachment files) ----
const EMAIL_BUCKET = "email-attachments";
let emailBucketReady = false;
async function ensureEmailBucket(env) {
  if (emailBucketReady) return;
  try {
    await fetch(`${getSupabaseUrl(env)}/storage/v1/bucket`, {
      method: "POST",
      headers: { apikey: getServiceRoleKey(env), Authorization: `Bearer ${getServiceRoleKey(env)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: EMAIL_BUCKET, name: EMAIL_BUCKET, public: false }),
    });
  } catch (_e) { /* bucket usually exists already */ }
  emailBucketReady = true;
}
function emailStorageHeaders(env, contentType) {
  const h = { apikey: getServiceRoleKey(env), Authorization: `Bearer ${getServiceRoleKey(env)}` };
  if (contentType) h["Content-Type"] = contentType;
  return h;
}
function safeStorageName(name) {
  return String(name || "file").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "file";
}
async function saveSentEmail(env, { id, email, name, to, cc, subject, text, files }) {
  await ensureEmailBucket(env);
  const attachments = [];
  for (let i = 0; i < files.length; i += 1) {
    const f = files[i];
    const path = `${id}/${i}-${safeStorageName(f.filename)}`;
    const resp = await fetch(`${getSupabaseUrl(env)}/storage/v1/object/${EMAIL_BUCKET}/${path}`, {
      method: "POST",
      headers: { ...emailStorageHeaders(env, f.type || "application/octet-stream"), "x-upsert": "true" },
      body: f.bytes,
    });
    if (!resp.ok) throw new Error(`attachment upload failed: ${resp.status}`);
    attachments.push({ name: f.filename, type: f.type, size: f.bytes.length, path });
  }
  await supabasePost(env, "carissa_sent_emails", {
    id, teacher_email: email, teacher_name: name || null, to_addrs: to, cc_addrs: cc,
    subject, body_text: text, attachments, status: "sent",
  }, "return=minimal");
  return attachments;
}
// Email trail: an append-only record of every email sent (or attempted) from the
// website. Teachers cannot delete it; only admins can read it.
async function logEmailAudit(env, request, entry) {
  try {
    await supabasePost(env, "carissa_email_audit", {
      sent_by_email: entry.email,
      sent_by_name: entry.name || null,
      to_addrs: entry.to || [],
      cc_addrs: entry.cc || [],
      reply_to: entry.replyTo || null,
      subject: String(entry.subject || "").slice(0, 500),
      body_text: String(entry.text || "").slice(0, 20000),
      attachment_names: entry.attachmentNames || [],
      status: entry.status,
      error: entry.error ? String(entry.error).slice(0, 500) : null,
      ip: request.headers.get("CF-Connecting-IP") || null,
    }, "return=minimal");
  } catch (e) {
    console.error("Could not write the email trail:", e?.message || e);
  }
}
async function handleEmailLog(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const email = String(auth.session.email || "").trim().toLowerCase();
  const isAdmin = (await getAdminAllowedEmails(env)).includes(email);
  if (!isAdmin) return jsonResponse({ error: "Only an admin can see the email trail." }, 403, corsOrigin);
  const params = { select: "*", order: "created_at.desc", limit: "500" };
  const who = String(new URL(request.url).searchParams.get("teacher") || "").trim().toLowerCase();
  if (who && /^[^\s@,()*]+@[^\s@,()*]+$/.test(who)) params.sent_by_email = `eq.${who}`;
  const rows = await supabaseGet(env, "carissa_email_audit", params);
  return jsonResponse({ rows: Array.isArray(rows) ? rows : [] }, 200, corsOrigin);
}
async function handleSentEmailsList(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const email = String(auth.session.email || "").trim().toLowerCase();
  const rows = await supabaseGet(env, "carissa_sent_emails", {
    select: "id,to_addrs,cc_addrs,subject,attachments,created_at",
    teacher_email: `eq.${email}`,
    order: "created_at.desc",
    limit: "300",
  });
  return jsonResponse({ rows: Array.isArray(rows) ? rows : [] }, 200, corsOrigin);
}
async function getOwnSentEmail(env, email, id) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const rows = await supabaseGet(env, "carissa_sent_emails", { select: "*", id: `eq.${id}`, teacher_email: `eq.${email}`, limit: "1" });
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}
async function handleSentEmailGet(request, env, corsOrigin, id) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const row = await getOwnSentEmail(env, String(auth.session.email || "").trim().toLowerCase(), id);
  if (!row) return jsonResponse({ error: "Email not found." }, 404, corsOrigin);
  return jsonResponse({ row }, 200, corsOrigin);
}
async function handleSentEmailAttachment(request, env, corsOrigin, id, index) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const row = await getOwnSentEmail(env, String(auth.session.email || "").trim().toLowerCase(), id);
  const att = row && Array.isArray(row.attachments) ? row.attachments[Number(index)] : null;
  if (!att) return jsonResponse({ error: "Attachment not found." }, 404, corsOrigin);
  const resp = await fetch(`${getSupabaseUrl(env)}/storage/v1/object/${EMAIL_BUCKET}/${att.path}`, { headers: emailStorageHeaders(env) });
  if (!resp.ok) return jsonResponse({ error: "The file could not be found." }, 404, corsOrigin);
  const headers = new Headers({ "access-control-allow-origin": corsOrigin, "access-control-allow-credentials": "true" });
  headers.set("Content-Type", att.type || "application/octet-stream");
  headers.set("Content-Disposition", `attachment; filename="${safeStorageName(att.name)}"`);
  return new Response(resp.body, { status: 200, headers });
}
async function handleSentEmailDelete(request, env, corsOrigin, id) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const email = String(auth.session.email || "").trim().toLowerCase();
  const row = await getOwnSentEmail(env, email, id);
  if (!row) return jsonResponse({ error: "Email not found." }, 404, corsOrigin);
  for (const att of Array.isArray(row.attachments) ? row.attachments : []) {
    try { await fetch(`${getSupabaseUrl(env)}/storage/v1/object/${EMAIL_BUCKET}/${att.path}`, { method: "DELETE", headers: emailStorageHeaders(env) }); } catch (_e) {}
  }
  await supabaseDelete(env, "carissa_sent_emails", { id: `eq.${id}`, teacher_email: `eq.${email}` });
  return jsonResponse({ ok: true }, 200, corsOrigin);
}

// Decode a base64 attachment into real bytes so the file is sent as binary.
// Accepts plain base64, URL-safe base64 and "data:...;base64," prefixes, ignores whitespace.
function decodeAttachmentBase64(input) {
  let b64 = String(input || "").trim();
  const comma = b64.indexOf(",");
  if (/^data:/i.test(b64) && comma >= 0) b64 = b64.slice(comma + 1);
  b64 = b64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!b64 || /[^A-Za-z0-9+/=]/.test(b64)) throw new Error("not valid base64");
  b64 = b64.replace(/=+$/, "");
  if (b64.length % 4 === 1) throw new Error("base64 is incomplete");
  b64 += "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
const MAX_EMAIL_TOTAL_ATTACHMENT_BYTES = 3.5 * 1024 * 1024; // keeps the whole message under the 5 MiB send limit

async function handleEmailSend(request, env, corsOrigin) {
  const auth = await requireTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const sessionEmail = String(auth.session.email || "").trim().toLowerCase();
  const isAdmin = (await getAdminAllowedEmails(env)).includes(sessionEmail);

  if (!env.EMAIL) {
    return jsonResponse({ error: "The EMAIL binding is not configured on this Worker." }, 500, corsOrigin);
  }

  const body = await readJsonBody(request);
  if (!body || typeof body !== "object") {
    return jsonResponse({ error: "Invalid JSON body." }, 400, corsOrigin);
  }

  const rawRecipients = Array.isArray(body.to) ? body.to : [body.to];
  const to = rawRecipients.map(emailAddressOf).filter(Boolean);
  if (!to.length) {
    return jsonResponse({ error: "At least one recipient is required in 'to'." }, 400, corsOrigin);
  }
  const recipientCap = isAdmin ? MAX_EMAIL_RECIPIENTS : 20;
  if (to.length > recipientCap) {
    return jsonResponse({ error: `A maximum of ${recipientCap} recipients is allowed.` }, 400, corsOrigin);
  }
  const invalidRecipient = to.find((address) => !isValidEmailAddress(address));
  if (invalidRecipient) {
    return jsonResponse({ error: `Invalid recipient address: ${invalidRecipient}` }, 400, corsOrigin);
  }

  const rawCc = Array.isArray(body.cc) ? body.cc : [body.cc];
  const cc = rawCc.map(emailAddressOf).filter(Boolean);
  if (cc.length > MAX_EMAIL_RECIPIENTS) {
    return jsonResponse({ error: `A maximum of ${MAX_EMAIL_RECIPIENTS} CC recipients is allowed.` }, 400, corsOrigin);
  }
  const invalidCc = cc.find((address) => !isValidEmailAddress(address));
  if (invalidCc) {
    return jsonResponse({ error: `Invalid CC address: ${invalidCc}` }, 400, corsOrigin);
  }

  // Non-admin teachers always send from the school's admin address, under their own name,
  // and replies go to the address they choose (their own by default). Admins may still choose the sender details.
  const teacherName = [auth.session.first_name, auth.session.surname].filter(Boolean).join(" ").trim();
  if (!isAdmin) {
    body.from = "admin@" + EMAIL_SENDER_DOMAIN;
    body.fromName = teacherName ? `${teacherName} (Carissa Primary)` : "Carissa Primary";
    // Replies go where the teacher chose (optional). An empty choice means replies
    // go to the school's info address; a page that sends no choice keeps the old default.
    body.replyTo = Object.prototype.hasOwnProperty.call(body, "replyTo")
      ? String(body.replyTo || "").trim() || "info@" + EMAIL_SENDER_DOMAIN
      : sessionEmail;
  }
  const fromAddress = emailAddressOf(body.from) || DEFAULT_EMAIL_FROM;
  if (!isValidEmailAddress(fromAddress) || !fromAddress.endsWith(`@${EMAIL_SENDER_DOMAIN}`)) {
    return jsonResponse({ error: `'from' must be an address on ${EMAIL_SENDER_DOMAIN}.` }, 400, corsOrigin);
  }

  const fromNameRaw = typeof body.fromName === "string" ? body.fromName.trim() : "";
  const from = fromNameRaw ? { email: fromAddress, name: fromNameRaw } : fromAddress;

  const subject = String(body.subject || "").trim();
  if (!subject) {
    return jsonResponse({ error: "A 'subject' is required." }, 400, corsOrigin);
  }

  const html = typeof body.html === "string" ? body.html : "";
  const text = typeof body.text === "string" && body.text.trim() ? body.text : html ? htmlToPlainText(html) : "";
  if (!html && !text) {
    return jsonResponse({ error: "Provide 'html' and/or 'text' content." }, 400, corsOrigin);
  }

  const message = { to, from, subject };
  if (cc.length) message.cc = cc;
  if (html) message.html = html;
  if (text) message.text = text;

  const replyTo = emailAddressOf(body.replyTo);
  if (replyTo) {
    if (!isValidEmailAddress(replyTo)) {
      return jsonResponse({ error: `Invalid replyTo address: ${replyTo}` }, 400, corsOrigin);
    }
    message.replyTo = replyTo;
  }

  const keptFiles = [];
  if (Array.isArray(body.attachments) && body.attachments.length) {
    if (body.attachments.length > MAX_EMAIL_ATTACHMENTS) {
      return jsonResponse({ error: `A maximum of ${MAX_EMAIL_ATTACHMENTS} attachments is allowed.` }, 400, corsOrigin);
    }
    const sanitized = [];
    let totalBytes = 0;
    for (const att of body.attachments) {
      if (!att || typeof att !== "object") continue;
      const filename = String(att.filename || "").replace(/[\\/\r\n"]/g, "_").trim();
      const type = String(att.contentType || att.type || "application/octet-stream").trim() || "application/octet-stream";
      const content = typeof att.content === "string" ? att.content : "";
      if (!filename || !content) continue;
      if (content.length > MAX_EMAIL_ATTACHMENT_BYTES_BASE64) {
        return jsonResponse({ error: `"${filename}" is too big. Please send files of about 3 MB or less in total.` }, 400, corsOrigin);
      }
      let bytes;
      try {
        bytes = decodeAttachmentBase64(content);
      } catch (e) {
        return jsonResponse({ error: `"${filename}" arrived damaged (${e.message}). Please attach it again.` }, 400, corsOrigin);
      }
      const declared = Number(att.size);
      if (Number.isFinite(declared) && declared > 0 && declared !== bytes.length) {
        return jsonResponse({ error: `"${filename}" arrived incomplete (${bytes.length} of ${declared} bytes). Nothing was sent. Please attach it again.` }, 400, corsOrigin);
      }
      totalBytes += bytes.length;
      if (totalBytes > MAX_EMAIL_TOTAL_ATTACHMENT_BYTES) {
        return jsonResponse({ error: "The attachments are too big together. Please keep them to about 3.5 MB in total." }, 400, corsOrigin);
      }
      sanitized.push({ filename, type, content: bytes.buffer, disposition: "attachment" });
      keptFiles.push({ filename, type, bytes });
    }
    if (sanitized.length) message.attachments = sanitized;
  }

  try {
    const result = await env.EMAIL.send(message);
    await logEmailAudit(env, request, { email: sessionEmail, name: teacherName, to, cc, replyTo: message.replyTo, subject, text: text || "", attachmentNames: keptFiles.map((f) => f.filename), status: "sent" });
    let saved = false;
    try {
      await saveSentEmail(env, { id: crypto.randomUUID(), email: sessionEmail, name: teacherName, to, cc, subject, text: text || "", files: keptFiles });
      saved = true;
    } catch (saveErr) {
      console.error("Could not save sent email to the folder:", saveErr?.message || saveErr);
    }
    return jsonResponse({ success: true, saved, messageId: result?.messageId || null, to, from: fromAddress }, 200, corsOrigin);
  } catch (error) {
    await logEmailAudit(env, request, { email: sessionEmail, name: teacherName, to, cc, replyTo: message.replyTo, subject, text: text || "", attachmentNames: keptFiles.map((f) => f.filename), status: "failed", error: error?.message || "Email sending failed." });
    return jsonResponse(
      { success: false, error: error?.message || "Email sending failed.", code: error?.code || null },
      emailErrorStatus(error?.code),
      corsOrigin,
    );
  }
}

// ---------------------------------------------------------------------------
// Parent notifications (discipline entries -> parent email / WhatsApp)
// Guardian contacts live in carissa_learner_guardians, which the browser can
// never read. Only a logged-in teacher session can reach these endpoints.
// ---------------------------------------------------------------------------
const PARENT_EMAIL_FROM = "admin@carissaprimary.co.za";

function parentText(value, max = 500) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function parentTitleCase(value) {
  return parentText(value)
    .replace(/[+#]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/(^|[\s'-])\p{L}/gu, (m) => m.toUpperCase());
}

function escapeParentHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function maskParentEmail(email) {
  const [user, domain] = String(email || "").split("@");
  if (!user || !domain) return "";
  return `${user.slice(0, 2)}${"*".repeat(Math.max(1, user.length - 2))}@${domain}`;
}

function parentWhatsappDigits(value) {
  const d = String(value || "").replace(/\D/g, "");
  if (d.startsWith("27") && d.length === 11) return d;
  if (d.startsWith("0") && d.length === 10) return `27${d.slice(1)}`;
  return "";
}

function normaliseParentEntry(body) {
  if (!body || typeof body !== "object") return null;
  const type = body.type === "demerit" ? "demerit" : body.type === "merit" ? "merit" : "";
  const entry = {
    class_name: parentText(body.class_name, 80),
    surname: parentText(body.surname, 120),
    firstname: parentText(body.firstname, 120),
    type,
    behaviour: parentText(body.behaviour, 120),
    behaviour_more: parentText(body.behaviour_more, 500),
    comment: parentText(body.comment, 800),
  };
  if (!entry.class_name || !entry.surname || !entry.firstname || !entry.type) return null;
  return entry;
}

function parentTeacherName(session) {
  const name = `${session?.first_name || ""} ${session?.surname || ""}`.trim();
  return name || session?.email || "Teacher";
}

function buildParentMessage(entry, teacherName) {
  const cleanFirst = parentText(entry.firstname).replace(/[+#]/g, " ").replace(/\s+/g, " ").trim();
  // First names are already stored in normal case (keep initials like "T.J" intact);
  // only fix names that arrive in all capitals.
  const first = cleanFirst === cleanFirst.toUpperCase() ? parentTitleCase(cleanFirst) : cleanFirst;
  const child = `${first} ${parentTitleCase(entry.surname)}`.trim();
  const date = new Date().toLocaleDateString("en-ZA", {
    timeZone: "Africa/Johannesburg",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  const details = [entry.behaviour_more, entry.comment]
    .filter((v, i, arr) => v && arr.indexOf(v) === i)
    .join(". ");
  const lines = [];
  lines.push("Dear Parent/Guardian,");
  lines.push("");
  if (entry.type === "demerit") {
    lines.push(`A demerit was recorded for ${child} (${entry.class_name}) at Carissa Primary School on ${date}.`);
    lines.push("");
    if (entry.behaviour) lines.push(`Behaviour: ${entry.behaviour}`);
    if (details) lines.push(`Details: ${details}`);
    lines.push(`Recorded by: ${teacherName}`);
    lines.push("");
    lines.push("Please follow up with the teacher.");
  } else {
    lines.push(`A merit was recorded for ${child} (${entry.class_name}) at Carissa Primary School on ${date}.`);
    lines.push("");
    if (details) lines.push(`Reason: ${details}`);
    lines.push(`Given by: ${teacherName}`);
    lines.push("");
    lines.push(`Well done, ${first}!`);
  }
  lines.push("");
  lines.push("Carissa Primary School");
  return {
    child,
    subject: `Carissa Primary School: ${entry.type} recorded for ${child}`,
    text: lines.join("\n"),
  };
}

async function findParentGuardian(env, entry) {
  const rows = await supabaseGet(env, "carissa_learner_guardians", {
    class_name: `eq.${entry.class_name}`,
    surname: `eq.${entry.surname}`,
    firstname: `eq.${entry.firstname}`,
    limit: "1",
  });
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function logParentNotification(env, { guardian, entry, channel, status, error, session, summary, message }) {
  try {
    await supabasePost(env, "carissa_parent_notifications", {
      guardian_id: guardian?.id || null,
      class_name: entry.class_name,
      surname: entry.surname,
      firstname: entry.firstname,
      entry_type: entry.type,
      entry_summary: summary ? String(summary).slice(0, 500) : null,
      message: message ? String(message).slice(0, 2000) : null,
      channel,
      status,
      error: error ? String(error).slice(0, 500) : null,
      sent_by_email: session?.email || null,
    }, "return=minimal");
  } catch (_e) {
    // logging must never block the notification itself
  }
}

// Only the person(s) listed in carissa_config key "parent_whatsapp_senders"
// (a JSON array of emails) can send from the school WhatsApp. Everyone else queues.
async function getParentWhatsappSenders(env) {
  try {
    const cfg = await supabaseGet(env, "carissa_config", { key: "eq.parent_whatsapp_senders", select: "*", limit: "1" });
    const row = Array.isArray(cfg) ? cfg[0] : null;
    const parsed = safeJsonParse(String(row?.value || "[]"), []);
    return Array.isArray(parsed) ? parsed.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean) : [];
  } catch (_e) {
    return [];
  }
}

async function isParentAdminSession(env, session) {
  const allowed = await getParentWhatsappSenders(env);
  return allowed.includes(String(session?.email || "").trim().toLowerCase());
}

async function requireParentWhatsappSender(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return { ok: false, res: jsonResponse({ error: "Teacher session required." }, 401, corsOrigin) };
  if (!(await isParentAdminSession(env, session))) {
    return { ok: false, res: jsonResponse({ error: "Only the WhatsApp sender can see the queue." }, 403, corsOrigin) };
  }
  return { ok: true, session };
}

async function handleGuardianQueue(request, env, corsOrigin) {
  const auth = await requireParentWhatsappSender(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const items = await supabaseGet(env, "carissa_parent_notifications", {
    channel: "eq.whatsapp",
    status: "eq.queued",
    order: "created_at.asc",
    limit: "200",
  });
  const list = Array.isArray(items) ? items : [];
  const ids = [...new Set(list.map((i) => i.guardian_id).filter(Boolean))];
  const guardians = {};
  if (ids.length) {
    const rows = await supabaseGet(env, "carissa_learner_guardians", { id: `in.(${ids.join(",")})` });
    (Array.isArray(rows) ? rows : []).forEach((g) => { guardians[g.id] = g; });
  }
  return jsonResponse({
    items: list.map((i) => {
      const g = guardians[i.guardian_id];
      const digits = parentWhatsappDigits(g?.whatsapp);
      return {
        id: i.id,
        created_at: i.created_at,
        class_name: i.class_name,
        surname: i.surname,
        firstname: i.firstname,
        entry_type: i.entry_type,
        entry_summary: i.entry_summary,
        queued_by: i.sent_by_email,
        guardian_name: g?.guardian_name || "",
        message: i.message || "",
        whatsapp_link: digits && i.message
          ? `https://web.whatsapp.com/send?phone=${digits}&text=${encodeURIComponent(i.message)}`
          : null,
      };
    }),
  }, 200, corsOrigin);
}

async function handleGuardianQueueUpdate(request, env, corsOrigin) {
  const auth = await requireParentWhatsappSender(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const body = await readJsonBody(request);
  const id = parentText(body?.id, 80);
  const status = body?.status === "sent" ? "sent" : body?.status === "dismissed" ? "dismissed" : "";
  if (!id || !/^[0-9a-f-]{36}$/i.test(id) || !status) {
    return jsonResponse({ error: "Missing id or status." }, 400, corsOrigin);
  }
  await supabasePatch(env, "carissa_parent_notifications", { id: `eq.${id}`, status: "eq.queued" }, {
    status,
    updated_at: new Date().toISOString(),
  });
  return jsonResponse({ ok: true }, 200, corsOrigin);
}

async function handleGuardianList(request, env, corsOrigin) {
  const auth = await requireAdminTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const rows = await supabaseGet(env, "carissa_learner_guardians", {
    select: "class_name,learner_no,surname,firstname,guardian_name,relationship,whatsapp,alt_phone,email,wants_whatsapp,wants_email,guardian2_name,guardian2_relationship,guardian2_phone,consent,is_test,submitted_at,updated_at",
    order: "class_name.asc,surname.asc,firstname.asc",
    limit: "5000",
  });
  const list = Array.isArray(rows) ? rows : [];
  return jsonResponse({ count: list.length, rows: list }, 200, corsOrigin);
}

async function handleGuardianPrepare(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return jsonResponse({ error: "Please log in again to notify parents." }, 401, corsOrigin);
  const entry = normaliseParentEntry(await readJsonBody(request));
  if (!entry) return jsonResponse({ error: "Missing learner or entry details." }, 400, corsOrigin);

  const message = buildParentMessage(entry, parentTeacherName(session));
  const guardian = await findParentGuardian(env, entry);
  if (!guardian || !guardian.consent) {
    return jsonResponse({ found: false, message: message.text }, 200, corsOrigin);
  }
  const waDigits = parentWhatsappDigits(guardian.whatsapp);
  const email = emailAddressOf(guardian.email);
  // Only the admin has the school WhatsApp linked, so teachers queue the message
  // and never see the parent's number.
  const isAdmin = await isParentAdminSession(env, session);
  return jsonResponse({
    found: true,
    guardian_name: guardian.guardian_name || "",
    relationship: guardian.relationship || "",
    wants_email: !!guardian.wants_email,
    wants_whatsapp: !!guardian.wants_whatsapp,
    has_email: isValidEmailAddress(email),
    email_masked: isValidEmailAddress(email) ? maskParentEmail(email) : "",
    has_whatsapp: !!waDigits,
    whatsapp_mode: isAdmin ? "direct" : "queue",
    whatsapp_link: isAdmin && waDigits
      ? `https://web.whatsapp.com/send?phone=${waDigits}&text=${encodeURIComponent(message.text)}`
      : null,
    message: message.text,
  }, 200, corsOrigin);
}

async function handleGuardianSend(request, env, corsOrigin) {
  const session = await getTeacherSession(request, env);
  if (!session) return jsonResponse({ error: "Please log in again to notify parents." }, 401, corsOrigin);
  const body = await readJsonBody(request);
  const entry = normaliseParentEntry(body);
  const channel = body?.channel === "whatsapp" ? "whatsapp" : body?.channel === "email" ? "email" : "";
  if (!entry || !channel) return jsonResponse({ error: "Missing learner, entry or channel." }, 400, corsOrigin);

  const guardian = await findParentGuardian(env, entry);
  if (!guardian || !guardian.consent) {
    return jsonResponse({ error: "No parent contact on file for this learner." }, 404, corsOrigin);
  }
  const message = buildParentMessage(entry, parentTeacherName(session));
  // Allow the caller to override the auto-generated message (editable in the UI).
  // Keep the original subject; only the body text can be customised.
  let text = message.text;
  if (typeof body?.message === "string" && body.message.trim()) {
    text = body.message.slice(0, 5000);
  }
  const summary = entry.type === "demerit"
    ? `${entry.behaviour || "Demerit"}${entry.comment ? `: ${entry.comment}` : ""}`
    : entry.comment;

  if (channel === "whatsapp") {
    if (!parentWhatsappDigits(guardian.whatsapp)) {
      return jsonResponse({ error: "This parent did not give a valid WhatsApp number." }, 400, corsOrigin);
    }
    if (await isParentAdminSession(env, session)) {
      // Admin opens WhatsApp Web themselves; we only keep a record of it.
      await logParentNotification(env, { guardian, entry, channel, status: "link_opened", session, summary, message: text });
      return jsonResponse({ ok: true, queued: false }, 200, corsOrigin);
    }
    await logParentNotification(env, { guardian, entry, channel, status: "queued", session, summary, message: text });
    return jsonResponse({ ok: true, queued: true }, 200, corsOrigin);
  }

  const to = emailAddressOf(guardian.email);
  if (!isValidEmailAddress(to)) {
    return jsonResponse({ error: "This parent did not give a valid email address." }, 400, corsOrigin);
  }
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;max-width:560px">${
    escapeParentHtml(text).replace(/\n/g, "<br>")
  }</div>`;
  try {
    await env.EMAIL.send({
      to,
      from: PARENT_EMAIL_FROM,
      replyTo: PARENT_EMAIL_FROM,
      subject: message.subject,
      text,
      html,
    });
    await logParentNotification(env, { guardian, entry, channel, status: "sent", session, summary });
    return jsonResponse({ ok: true, to_masked: maskParentEmail(to) }, 200, corsOrigin);
  } catch (error) {
    await logParentNotification(env, {
      guardian, entry, channel, status: "failed", error: error?.message, session, summary,
    });
    return jsonResponse(
      { ok: false, error: error?.message || "Email sending failed." },
      emailErrorStatus(error?.code),
      corsOrigin,
    );
  }
}

async function handleLearnWorldPurgeRemovedGames(request, env, corsOrigin) {
  const auth = await requireAdminTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;

  const DEFAULT_TITLES = [
    "maths quest (grade 1)",
    "blend detective (grade 1)",
    "word maker (grade 1)",
    "sight word safari (grade 1)",
    "letter hunt (grade 1)",
  ];

  const body = await readJsonBody(request);
  const titlesRaw = Array.isArray(body?.titles) ? body.titles : DEFAULT_TITLES;
  const titles = [...new Set(titlesRaw.map((t) => String(t || "").trim().toLowerCase()).filter(Boolean))];
  if (!titles.length) return jsonResponse({ error: "No titles provided." }, 400, corsOrigin);

  // 1) Resolve resource ids by title (case-insensitive)
  const or = titles.map((t) => `title.ilike.${t}`).join(",");
  const resourceRows = await supabaseGet(env, "carissa_resources", {
    or: `(${or})`,
    select: "id,title",
    limit: "20000",
  });
  const resources = Array.isArray(resourceRows) ? resourceRows : [];
  const resourceIds = [...new Set(resources.map((r) => r?.id).filter((x) => x != null))];
  if (!resourceIds.length) {
    return jsonResponse({ ok: true, titles, resources_found: 0, assignments_found: 0, results_deleted: 0, assignments_deleted: 0 }, 200, corsOrigin);
  }

  // 2) Find all existing assignments for those resources.
  const asnRows = await supabaseGet(env, "carissa_resource_assignments", {
    resource_id: `in.(${resourceIds.join(",")})`,
    select: "id",
    limit: "20000",
  });
  const assignmentIds = (Array.isArray(asnRows) ? asnRows : [])
    .map((r) => r?.id)
    .filter((x) => x != null);
  if (!assignmentIds.length) {
    return jsonResponse(
      { ok: true, titles, resources_found: resourceIds.length, assignments_found: 0, results_deleted: 0, assignments_deleted: 0, resource_ids: resourceIds },
      200,
      corsOrigin
    );
  }

  // 3) Delete linked results first (chunked).
  let resultsDeleted = 0;
  for (let i = 0; i < assignmentIds.length; i += 80) {
    const chunk = assignmentIds.slice(i, i + 80);
    // Count results so we can report what changed.
    const resRows = await supabaseGet(env, "carissa_learner_activity_results", {
      assignment_id: `in.(${chunk.join(",")})`,
      select: "id",
      limit: "20000",
    });
    resultsDeleted += Array.isArray(resRows) ? resRows.length : 0;

    await supabaseDelete(env, "carissa_learner_activity_results", {
      assignment_id: `in.(${chunk.join(",")})`,
    }, "return=minimal");
  }

  // 4) Delete the assignments.
  for (let i = 0; i < assignmentIds.length; i += 80) {
    const chunk = assignmentIds.slice(i, i + 80);
    await supabaseDelete(env, "carissa_resource_assignments", {
      id: `in.(${chunk.join(",")})`,
    }, "return=minimal");
  }

  return jsonResponse(
    {
      ok: true,
      titles,
      resources_found: resourceIds.length,
      assignments_found: assignmentIds.length,
      results_deleted: resultsDeleted,
      assignments_deleted: assignmentIds.length,
      resource_ids: resourceIds,
    },
    200,
    corsOrigin
  );
}

function wpmBandScore(wpm) {
  if (wpm != null && wpm > 15) return 5;
  if (wpm != null && wpm >= 10) return 4;
  return 3;
}
function accBandScore(acc) {
  if (acc >= 90) return 5;
  if (acc >= 85) return 4;
  return 3;
}
function parseWpmFromNotes(notes) {
  const s = String(notes || "");
  const m = s.match(/avg\s*wpm\s*:\s*([0-9]+)/i) || s.match(/wpm\s*:\s*([0-9]+)/i);
  return m ? Number(m[1]) : null;
}
function parseAccFromNotes(notes) {
  const s = String(notes || "");
  const m = s.match(/avg\s*accuracy\s*:\s*([0-9]+)/i) || s.match(/accuracy\s*:\s*([0-9]+)/i);
  return m ? Number(m[1]) : null;
}
function phaseFromClassName(className) {
  const m = String(className || "").match(/(\d+)/);
  const g = m ? Number(m[1]) : null;
  return g != null && g <= 3 ? "foundation" : "intermediate";
}

async function handleTerm3TypingSync(request, env, corsOrigin) {
  const auth = await requireAdminTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const url = new URL(request.url);
  const className = String(url.searchParams.get("class_name") || "").trim();
  if (!className) return jsonResponse({ error: "Missing class_name." }, 400, corsOrigin);

  const year = new Date().getFullYear();
  const term = "Term 3";

  // 1) Find all assignments for this class.
  const asnRows = await supabaseGet(env, "carissa_resource_assignments", {
    class_name: `eq.${className}`,
    select: "id,resource_id,class_name,surname,firstname",
    limit: "20000",
  });
  const asn = Array.isArray(asnRows) ? asnRows : [];
  if (!asn.length) return jsonResponse({ ok: true, scanned: 0, inserted: 0, updated: 0 }, 200, corsOrigin);

  // 2) Find which resource_ids are typing assessments.
  const resourceIds = [...new Set(asn.map((r) => r.resource_id).filter((x) => x != null))];
  let typingResourceIds = new Set();
  for (let i = 0; i < resourceIds.length; i += 80) {
    const chunk = resourceIds.slice(i, i + 80);
    const resRows = await supabaseGet(env, "carissa_resources", {
      id: `in.(${chunk.join(",")})`,
      select: "id,title,url",
      limit: "20000",
    });
    (Array.isArray(resRows) ? resRows : []).forEach((r) => {
      const t = String(r?.title || "").toLowerCase();
      const u = String(r?.url || "").toLowerCase();
      if (t.includes("typing assessment") || (t.includes("assessment") && u.includes("assessment"))) {
        typingResourceIds.add(r.id);
      }
    });
  }

  const typingAssignments = asn.filter((r) => r.resource_id != null && typingResourceIds.has(r.resource_id));
  if (!typingAssignments.length) {
    return jsonResponse({ ok: true, scanned: 0, inserted: 0, updated: 0 }, 200, corsOrigin);
  }

  // 3) Pull completed results for those assignments.
  let scanned = 0;
  let inserted = 0;
  let updated = 0;
  const obsScore = 10; // default (sign-in observation)

  for (let i = 0; i < typingAssignments.length; i += 80) {
    const chunk = typingAssignments.slice(i, i + 80);
    const ids = chunk.map((r) => r.id).join(",");
    const resRows = await supabaseGet(env, "carissa_learner_activity_results", {
      assignment_id: `in.(${ids})`,
      result_status: "eq.completed",
      select: "assignment_id,class_name,surname,firstname,score,learner_notes,submitted_at",
      limit: "20000",
    });
    const results = Array.isArray(resRows) ? resRows : [];
    for (const r of results) {
      scanned++;
      const wpm = parseWpmFromNotes(r.learner_notes);
      const acc = parseAccFromNotes(r.learner_notes) ?? Number(r.score || 0);
      const wpmScore = wpmBandScore(wpm);
      const accScore = accBandScore(acc);
      const dateAssessed = String(r.submitted_at || new Date().toISOString()).split("T")[0];
      const comments =
        `[AUTO_TYPING_ASSESSMENT]\n` +
        `WPM=${wpm == null ? "" : String(wpm)}\n` +
        `ACC=${String(acc)}\n` +
        `OBS=✓ Signed in\n` +
        `Bands: WPM (<10=3/5, 10–15=4/5, >15=5/5); Accuracy (<85=3/5, 85–90=4/5, 90–100=5/5).`;

      const assessPayload = {
        surname: r.surname,
        firstname: r.firstname,
        class_name: className,
        term,
        year,
        phase: phaseFromClassName(className),
        date_assessed: dateAssessed,
        assessed_by: "System (Typing Assessment)",
        // DB expects JSON columns to be non-null
        oral_scores: {},
        oral_total: wpmScore,
        prac1_scores: {},
        prac1_total: accScore,
        prac2_scores: {},
        prac2_total: obsScore,
        grand_total: wpmScore + accScore + obsScore,
        comments,
        updated_at: new Date().toISOString(),
      };

      const existingAssessRows = await supabaseGet(env, "carissa_elearning_assessments", {
        class_name: `eq.${className}`,
        surname: `eq.${String(r.surname || "").trim()}`,
        firstname: `eq.${String(r.firstname || "").trim()}`,
        term: `eq.${term}`,
        year: `eq.${year}`,
        select: "id",
        limit: "1",
      });
      const existingAssess = Array.isArray(existingAssessRows) ? existingAssessRows[0] : null;
      if (existingAssess?.id) {
        await supabasePatch(env, "carissa_elearning_assessments", { id: `eq.${existingAssess.id}` }, assessPayload);
        updated++;
      } else {
        await supabasePost(env, "carissa_elearning_assessments", {
          ...assessPayload,
          created_at: new Date().toISOString(),
        });
        inserted++;
      }
    }
  }

  return jsonResponse({ ok: true, scanned, inserted, updated }, 200, corsOrigin);
}

function learnerUsernameFor(className, learnerNumber) {
  const slug = classSlug(String(className || ""));
  const num = String(Number(learnerNumber) || 0).padStart(2, "0");
  return `${slug}-${num}`.toLowerCase();
}

async function handlePaymentsList(request, env, corsOrigin) {
  const auth = await requireAdminTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const url = new URL(request.url);
  const requestedClass = String(url.searchParams.get("class_name") || "").trim();
  const params = requestedClass ? { class_name: `eq.${requestedClass}` } : {};
  const rows = await supabaseGet(env, "carissa_learner_payments", {
    ...params,
    order: "paid_at.desc",
  });
  return jsonResponse({ payments: rows || [] }, 200, corsOrigin);
}

async function handlePaymentsSet(request, env, corsOrigin) {
  const auth = await requireAdminTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const body = await readJsonBody(request);
  const className = String(body?.class_name || "").trim();
  const learnerNumber = Number(body?.learner_number);
  const surname = String(body?.surname || "").trim();
  const firstname = String(body?.firstname || "").trim();
  const amount = Number(body?.amount || 50) || 50;
  const paidToRaw = String(body?.paid_to || "").trim().toLowerCase();
  const paidTo =
    paidToRaw === "lerato"
      ? "lerato"
      : paidToRaw === "office"
        ? "office"
        : paidToRaw === "eft"
          ? "eft"
          : "";
  const paid = body?.paid === false ? false : true;

  if (!className || !learnerNumber || !surname || !firstname) {
    return jsonResponse({ error: "Missing class_name, learner_number, surname, or firstname." }, 400, corsOrigin);
  }
  if (paid && !paidTo) {
    return jsonResponse({ error: "Choose where the payment was made (office, lerato, or eft)." }, 400, corsOrigin);
  }

  const username = learnerUsernameFor(className, learnerNumber);

  // Fetch existing row
  const existingRows = await supabaseGet(env, "carissa_learner_payments", {
    class_name: `eq.${className}`,
    learner_number: `eq.${learnerNumber}`,
    limit: "1",
  });
  const existing = Array.isArray(existingRows) ? existingRows[0] : null;

  if (!paid) {
    if (existing?.id) {
      await supabaseDelete(env, "carissa_learner_payments", { id: `eq.${existing.id}` }, "return=minimal");
    }
    return jsonResponse({ ok: true, removed: true }, 200, corsOrigin);
  }

  const payload = {
    class_name: className,
    learner_number: learnerNumber,
    learner_username: username,
    surname,
    firstname,
    amount,
    paid_to: paidTo,
    paid_at: existing?.paid_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  let saved;
  try {
    if (existing?.id) {
      const rows = await supabasePatch(env, "carissa_learner_payments", { id: `eq.${existing.id}` }, payload);
      saved = Array.isArray(rows) ? rows[0] : null;
    } else {
      const rows = await supabasePost(env, "carissa_learner_payments", {
        ...payload,
        created_at: new Date().toISOString(),
      });
      saved = Array.isArray(rows) ? rows[0] : null;
    }
  } catch (e) {
    const msg = String(e?.message || "");
    if (msg.includes("carissa_learner_payments_paid_to_check") || msg.toLowerCase().includes("paid_to")) {
      return jsonResponse(
        {
          error:
            "EFT is not enabled in the database yet. Please run the Supabase SQL patch 'learner_payments_add_eft.sql' once, then try again.",
        },
        400,
        corsOrigin
      );
    }
    throw e;
  }

  return jsonResponse({ ok: true, payment: saved || payload }, 200, corsOrigin);
}

function money(amount) {
  const n = Number(amount) || 0;
  return `R${n}`;
}

function chunkArray(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function handlePaymentsReportPdf(request, env, corsOrigin) {
  const auth = await requireAdminTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;

  const rows = (await supabaseGet(env, "carissa_learner_payments", { order: "class_name.asc,learner_number.asc" })) || [];
  const payments = Array.isArray(rows) ? rows : [];

  // Totals
  const totalAll = payments.reduce((s, p) => s + (Number(p.amount) || 50), 0);
  const totalOffice = payments
    .filter((p) => String(p.paid_to || "").toLowerCase() === "office")
    .reduce((s, p) => s + (Number(p.amount) || 50), 0);
  const totalLerato = payments
    .filter((p) => String(p.paid_to || "").toLowerCase() === "lerato")
    .reduce((s, p) => s + (Number(p.amount) || 50), 0);
  const totalEft = payments
    .filter((p) => String(p.paid_to || "").toLowerCase() === "eft")
    .reduce((s, p) => s + (Number(p.amount) || 50), 0);

  const byGrade = {};
  for (const p of payments) {
    const g = String(p.class_name || "Unknown").trim() || "Unknown";
    byGrade[g] = byGrade[g] || { grade: g, total: 0, count: 0, rows: [] };
    byGrade[g].total += Number(p.amount) || 50;
    byGrade[g].count += 1;
    byGrade[g].rows.push(p);
  }
  const grades = Object.keys(byGrade).sort((a, b) => a.localeCompare(b));

  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  // Try to embed crest from the public tracker site
  let crest = null;
  try {
    const crestUrl = env.PDF_CREST_URL || "https://tracker.carissaprimary.co.za/school-crest.png";
    const res = await fetch(crestUrl);
    if (res.ok) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      crest = await pdfDoc.embedPng(bytes);
    }
  } catch (_e) {}

  const PAGE_W = 595.28; // A4 points
  const PAGE_H = 841.89;
  const M = 48;
  const HEADER_H = 118;
  const CREST_MAX_W = 44;
  const CREST_MAX_H = 56;

  const drawHeader = (page, title) => {
    const yTop = PAGE_H - M;
    const headerBottom = yTop - HEADER_H;

    // Crest
    let crestW = 0;
    if (crest) {
      const scale = Math.min(CREST_MAX_W / crest.width, CREST_MAX_H / crest.height, 1);
      crestW = crest.width * scale;
      const crestH = crest.height * scale;
      const crestBottomY = yTop - 58;
      page.drawImage(crest, { x: M + 2, y: crestBottomY, width: crestW, height: crestH });
    }

    const textLeft = M + crestW + 14;
    const textRight = PAGE_W - M;
    const textWidth = textRight - textLeft;
    const schoolName = "CARISSA PRIMARY SCHOOL";
    const line1 = "23 Hofmeyer Street, Witbank, 1035  •  P.O. Box 430, Witbank, 1035";
    const line2 = "Tel: (013) 656 1286  •  E-mail: info@carissaprimary.co.za  •  Web: www.carissaprimary.co.za";

    const schoolNameSize = 17;
    const schoolNameWidth = fontBold.widthOfTextAtSize(schoolName, schoolNameSize);
    page.drawText(schoolName, {
      x: textLeft + Math.max(0, (textWidth - schoolNameWidth) / 2),
      y: yTop - 18,
      size: schoolNameSize,
      font: fontBold,
      color: rgb(0.05, 0.36, 0.43),
    });

    page.drawLine({
      start: { x: textLeft, y: yTop - 25 },
      end: { x: textRight, y: yTop - 25 },
      thickness: 1,
      color: rgb(0.66, 0.83, 0.88),
    });

    const line1Size = 9.5;
    const line1Width = font.widthOfTextAtSize(line1, line1Size);
    page.drawText(line1, {
      x: textLeft + Math.max(0, (textWidth - line1Width) / 2),
      y: yTop - 40,
      size: line1Size,
      font,
      color: rgb(0.28, 0.29, 0.29),
    });

    const line2Size = 9.2;
    const line2Width = font.widthOfTextAtSize(line2, line2Size);
    page.drawText(line2, {
      x: textLeft + Math.max(0, (textWidth - line2Width) / 2),
      y: yTop - 54,
      size: line2Size,
      font,
      color: rgb(0.28, 0.29, 0.29),
    });

    page.drawLine({
      start: { x: M, y: yTop - 63 },
      end: { x: PAGE_W - M, y: yTop - 63 },
      thickness: 2,
      color: rgb(0.16, 0.54, 0.66),
    });

    page.drawText(title, {
      x: M,
      y: yTop - 87,
      size: 17,
      font: fontBold,
      color: rgb(0.11, 0.2, 0.36),
    });

    const dateStr = new Date().toISOString().slice(0, 10);
    page.drawText(`Generated: ${dateStr}`, {
      x: PAGE_W - M - 142,
      y: yTop - 87,
      size: 10,
      font,
      color: rgb(0.35, 0.42, 0.5),
    });
    page.drawLine({
      start: { x: M, y: headerBottom },
      end: { x: PAGE_W - M, y: headerBottom },
      thickness: 1,
      color: rgb(0.88, 0.9, 0.93),
    });
    return headerBottom;
  };

  // Cover / summary page
  {
    let page = pdfDoc.addPage([PAGE_W, PAGE_H]);
    let headerBottom = drawHeader(page, "eLearning Donations Report (R50)");

    let y = headerBottom - 36;
    const summary = [
      ["Total paid learners", String(payments.length)],
      ["Total collected", money(totalAll)],
      ["Office collected", money(totalOffice)],
      ["Lerato collected", money(totalLerato)],
      ["EFT collected", money(totalEft)],
    ];
    page.drawText("Summary", { x: M, y, size: 13, font: fontBold, color: rgb(0.17, 0.27, 0.41) });
    y -= 18;
    for (const [k, v] of summary) {
      page.drawText(k, { x: M, y, size: 11, font, color: rgb(0.18, 0.22, 0.27) });
      page.drawText(v, { x: PAGE_W - M - 160, y, size: 11, font: fontBold, color: rgb(0.09, 0.48, 0.24) });
      y -= 16;
    }

    y -= 12;
    page.drawText("Collected per grade", { x: M, y, size: 13, font: fontBold, color: rgb(0.17, 0.27, 0.41) });
    y -= 18;

    // Table headers
    const colX = [M, M + 220, M + 340, PAGE_W - M - 110];
    page.drawText("Grade", { x: colX[0], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
    page.drawText("Paid learners", { x: colX[1], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
    page.drawText("Total", { x: colX[2], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
    y -= 12;
    page.drawLine({ start: { x: M, y }, end: { x: PAGE_W - M, y }, thickness: 1, color: rgb(0.88, 0.9, 0.93) });
    y -= 12;

    for (const g of grades) {
      const row = byGrade[g];
      if (y < M + 80) {
        // Continue grade totals on a new page if needed
        page = pdfDoc.addPage([PAGE_W, PAGE_H]);
        headerBottom = drawHeader(page, "Collected per grade (continued)");
        y = headerBottom - 28;
        page.drawText("Grade", { x: colX[0], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
        page.drawText("Paid learners", { x: colX[1], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
        page.drawText("Total", { x: colX[2], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
        y -= 12;
        page.drawLine({ start: { x: M, y }, end: { x: PAGE_W - M, y }, thickness: 1, color: rgb(0.88, 0.9, 0.93) });
        y -= 12;
      }
      page.drawText(g, { x: colX[0], y, size: 10.5, font, color: rgb(0.18, 0.22, 0.27) });
      page.drawText(String(row.count), { x: colX[1], y, size: 10.5, font, color: rgb(0.18, 0.22, 0.27) });
      page.drawText(money(row.total), { x: colX[2], y, size: 10.5, font: fontBold, color: rgb(0.09, 0.48, 0.24) });
      y -= 14;
    }
  }

  // Detail pages per grade
  for (const g of grades) {
    const group = byGrade[g];
    const sorted = (group.rows || []).slice().sort((a, b) => {
      const na = Number(a.learner_number) || 0;
      const nb = Number(b.learner_number) || 0;
      return na - nb;
    });
    const chunks = chunkArray(sorted, 28);
    for (let ci = 0; ci < chunks.length; ci++) {
      const page = pdfDoc.addPage([PAGE_W, PAGE_H]);
      const headerBottom = drawHeader(page, `${g} — Paid learners (${group.count})`);
      let y = headerBottom - 36;

      page.drawText(`Total collected for ${g}: ${money(group.total)}`, {
        x: M,
        y,
        size: 11,
        font: fontBold,
        color: rgb(0.09, 0.48, 0.24),
      });
      y -= 22;

      const colX = [M, M + 70, M + 250, M + 380, PAGE_W - M - 80];
      page.drawText("#", { x: colX[0], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
      page.drawText("Surname", { x: colX[1], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
      page.drawText("First name", { x: colX[2], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
      page.drawText("Paid to", { x: colX[3], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
      page.drawText("Amount", { x: colX[4], y, size: 10, font: fontBold, color: rgb(0.2, 0.25, 0.32) });
      y -= 12;
      page.drawLine({ start: { x: M, y }, end: { x: PAGE_W - M, y }, thickness: 1, color: rgb(0.88, 0.9, 0.93) });
      y -= 12;

      for (const p of chunks[ci]) {
        page.drawText(String(p.learner_number || ""), { x: colX[0], y, size: 10, font, color: rgb(0.18, 0.22, 0.27) });
        page.drawText(String(p.surname || ""), { x: colX[1], y, size: 10, font, color: rgb(0.18, 0.22, 0.27) });
        page.drawText(String(p.firstname || ""), { x: colX[2], y, size: 10, font, color: rgb(0.18, 0.22, 0.27) });
        page.drawText(String(p.paid_to || ""), { x: colX[3], y, size: 10, font, color: rgb(0.18, 0.22, 0.27) });
        page.drawText(money(p.amount || 50), { x: colX[4], y, size: 10, font: fontBold, color: rgb(0.09, 0.48, 0.24) });
        y -= 14;
      }
    }
  }

  // Footer page numbers (added last so they are correct)
  const pages = pdfDoc.getPages();
  const pageCount = pages.length;
  for (let i = 0; i < pageCount; i++) {
    const page = pages[i];
    page.drawText(`Page ${i + 1} of ${pageCount}`, {
      x: PAGE_W - M - 90,
      y: M - 18,
      size: 9,
      font,
      color: rgb(0.45, 0.5, 0.56),
    });
  }

  const pdfBytes = await pdfDoc.save();
  return pdfResponse(pdfBytes, "elearning_donations_report.pdf", corsOrigin);
}

async function fetchReadingRecords(env, className, term) {
  const rows = await supabaseGet(env, "carissa_reading_assessments", {
    class_name: `eq.${className}`,
    term: `eq.${term}`,
    select:
      "id,class_name,surname,firstname,term,words_correct,reading_age,date_assessed,created_at",
    order: "surname.asc,firstname.asc",
  });
  const latestByKey = {};
  for (const row of rows) {
    const key = readingKey(row.class_name, row.surname, row.firstname, row.term || "");
    const current = latestByKey[key];
    const rowDate = new Date(row.date_assessed || row.created_at || 0);
    if (!current || rowDate > new Date(current.date_assessed || current.created_at || 0)) {
      latestByKey[key] = row;
    }
  }
  return Object.values(latestByKey);
}

async function extractReadingRowsFromImages(env, { message, attachments, className, term, records }) {
  const roster = records
    .map((row) => `${row.surname}, ${row.firstname}`)
    .sort((a, b) => a.localeCompare(b))
    .join("\n");

  const imageInputs = buildImageInputs(attachments);
  if (!imageInputs.length) {
    return { rows: [] };
  }

  const extractionText = [
    `Extract one-minute reading scores for ${className}, ${term}.`,
    "Use the roster below to standardize names exactly.",
    "Return ONLY valid JSON with this shape:",
    '{"rows":[{"surname":"SURNAME","firstname":"First","words_correct":123}]}',
    "Rules:",
    "- Omit any learner if the name or score is unclear.",
    "- Use integer words_correct values only.",
    "- Prefer the roster spelling instead of the image spelling if they differ slightly.",
    "- Do not include commentary or markdown.",
    `User request: ${message || "Please review the attached reading sheet."}`,
    `Roster:\n${roster}`,
  ].join("\n\n");

  const content = await openAIChat(
    env,
    [
      {
        role: "system",
        content:
          "You extract structured learner scores from school reading mark sheets. Return strict JSON only.",
      },
      {
        role: "user",
        content: [{ type: "text", text: extractionText }, ...imageInputs],
      },
    ],
    { temperature: 0, max_tokens: 1400 }
  );

  return extractJson(content) || { rows: [] };
}

function summarizeUpdateResult(className, term, extractedRows, updatedRows, unchangedRows, unmatchedRows) {
  const lines = [];
  if (updatedRows.length) {
    lines.push(
      `Updated ${updatedRows.length} ${className} ${term} one-minute reading score(s).`
    );
    lines.push(
      updatedRows
        .slice(0, 12)
        .map(
          (row) =>
            `- ${row.firstname} ${row.surname}: ${row.before} → ${row.after} words/min`
        )
        .join("\n")
    );
  } else if (extractedRows.length) {
    lines.push(
      `No score changes were needed for ${className} ${term}. The uploaded sheet matches the current saved results.`
    );
  } else {
    lines.push(
      `I could not confidently read any scores from the attached sheet for ${className} ${term}. Please upload a clearer image or crop the table area.`
    );
  }

  if (unchangedRows.length && updatedRows.length) {
    lines.push(`${unchangedRows.length} learner record(s) already matched the sheet and were left unchanged.`);
  }

  if (unmatchedRows.length) {
    lines.push(
      `I found ${unmatchedRows.length} row(s) on the image that I could not match safely to the current ${className} ${term} roster:`
    );
    lines.push(
      unmatchedRows
        .slice(0, 8)
        .map(
          (row) =>
            `- ${row.firstname || "Unknown"} ${row.surname || ""}`.trim() +
            (row.words_correct != null ? ` (${row.words_correct})` : "")
        )
        .join("\n")
    );
  }

  return lines.filter(Boolean).join("\n\n");
}

function summarizePreviewResult(className, term, proposedUpdates, unchangedRows, unmatchedRows) {
  const lines = [
    `I found ${proposedUpdates.length} proposed change(s) for ${className} ${term}.`,
    "Please review them, then click `Apply changes` if they look correct.",
    proposedUpdates
      .slice(0, 12)
      .map(
        (row) => `- ${row.firstname} ${row.surname}: ${row.before} → ${row.after} words/min`
      )
      .join("\n"),
  ];

  if (unchangedRows.length) {
    lines.push(
      `${unchangedRows.length} learner record(s) already match the attached sheet and will not be changed.`
    );
  }

  if (unmatchedRows.length) {
    lines.push(
      `I could not safely match ${unmatchedRows.length} row(s) from the image to the current roster. They will be ignored unless you correct them manually.`
    );
  }

  return lines.filter(Boolean).join("\n\n");
}

function buildReadingUpdatePreview(className, term, proposedUpdates, unchangedRows, unmatchedRows) {
  return {
    answer: summarizePreviewResult(className, term, proposedUpdates, unchangedRows, unmatchedRows),
    pendingAction: {
      type: "reading_updates",
      className,
      term,
      updates: proposedUpdates.map((row) => ({
        id: row.id,
        surname: row.surname,
        firstname: row.firstname,
        before: row.before,
        after: row.after,
      })),
    },
  };
}

async function buildReadingUpdateProposal(env, message, attachments) {
  const { className, term } = parseClassAndTerm(message);
  if (!className || !term) {
    return {
      answer:
        "I can update reading scores from an attached sheet, but I still need both the class and term in the message, for example `Update Grade 5.2 Term 2 reading from this image.`",
    };
  }

  const records = await fetchReadingRecords(env, className, term);
  if (!records.length) {
    return {
      answer: `I could not find any existing one-minute reading records for ${className} ${term}.`,
    };
  }

  const extracted = await extractReadingRowsFromImages(env, {
    message,
    attachments,
    className,
    term,
    records,
  });

  const extractedRows = Array.isArray(extracted?.rows)
    ? extracted.rows
        .map((row) => ({
          surname: String(row?.surname || "").trim(),
          firstname: String(row?.firstname || "").trim(),
          words_correct: Number.parseInt(row?.words_correct, 10),
        }))
        .filter(
          (row) =>
            row.surname &&
            row.firstname &&
            Number.isFinite(row.words_correct) &&
            row.words_correct >= 0
        )
    : [];

  const recordMap = new Map(
    records.map((row) => [readingKey(className, row.surname, row.firstname, term), row])
  );

  const proposedUpdates = [];
  const updatedRows = [];
  const unchangedRows = [];
  const unmatchedRows = [];

  for (const row of extractedRows) {
    const key = readingKey(className, row.surname, row.firstname, term);
    const existing = recordMap.get(key);
    if (!existing) {
      unmatchedRows.push(row);
      continue;
    }
    if (Number(existing.words_correct) === row.words_correct) {
      unchangedRows.push(row);
      continue;
    }
    proposedUpdates.push({
      id: existing.id,
      surname: existing.surname,
      firstname: existing.firstname,
      before: Number(existing.words_correct),
      after: row.words_correct,
    });
  }

  const safetyLimit = Math.max(5, Math.ceil(records.length * 0.15));
  if (proposedUpdates.length > safetyLimit) {
    return {
      answer: [
        `I found ${proposedUpdates.length} possible score differences for ${className} ${term}, which is too many to update safely from one photo.`,
        "I did not change any records.",
        "Please upload a clearer cropped image of the score column, or send the exact learner names and corrected scores.",
        "Possible differences I detected:",
        proposedUpdates
          .slice(0, 10)
          .map(
            (row) =>
              `- ${row.firstname} ${row.surname}: ${row.before} → ${row.after} words/min`
          )
          .join("\n"),
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  }

  if (!proposedUpdates.length) {
    return {
      answer: summarizeUpdateResult(
        className,
        term,
        extractedRows,
        [],
        unchangedRows,
        unmatchedRows
      ),
    };
  }

  return buildReadingUpdatePreview(
    className,
    term,
    proposedUpdates,
    unchangedRows,
    unmatchedRows
  );
}

async function applyReadingUpdates(env, pendingAction) {
  if (!pendingAction || pendingAction.type !== "reading_updates") {
    return { answer: "There is no pending reading update to apply." };
  }

  const className = String(pendingAction.className || "").trim();
  const term = String(pendingAction.term || "").trim();
  const updates = Array.isArray(pendingAction.updates) ? pendingAction.updates : [];

  if (!className || !term || !updates.length) {
    return { answer: "The pending reading update is incomplete, so I did not apply anything." };
  }

  const records = await fetchReadingRecords(env, className, term);
  const recordMap = new Map(records.map((row) => [String(row.id), row]));

  const updatedRows = [];
  const unchangedRows = [];
  const unmatchedRows = [];

  for (const row of updates) {
    const existing = recordMap.get(String(row.id || ""));
    if (!existing) {
      unmatchedRows.push({
        surname: row.surname,
        firstname: row.firstname,
        words_correct: row.after,
      });
      continue;
    }
    const currentWords = Number(existing.words_correct);
    const beforeWords = Number(row.before);
    const afterWords = Number(row.after);

    if (currentWords === afterWords) {
      unchangedRows.push({
        surname: existing.surname,
        firstname: existing.firstname,
        words_correct: currentWords,
      });
      continue;
    }

    if (currentWords !== beforeWords) {
      unmatchedRows.push({
        surname: existing.surname,
        firstname: existing.firstname,
        words_correct: afterWords,
      });
      continue;
    }

    const patched = await supabasePatch(env, "carissa_reading_assessments", { id: `eq.${row.id}` }, {
      words_correct: afterWords,
      reading_age: readingAgeFromWords(afterWords),
      updated_at: new Date().toISOString(),
    });
    if (patched?.[0]) {
      updatedRows.push({
        surname: existing.surname,
        firstname: existing.firstname,
        before: beforeWords,
        after: afterWords,
      });
    }
  }

  return {
    answer: summarizeUpdateResult(
      className, term, updates, updatedRows, unchangedRows, unmatchedRows
    ),
  };
}

async function handleGeneralAssistant(env, message, attachments) {
  const attachmentSummary = buildAttachmentSummary(attachments);
  const userText = [
    message ? `User request:\n${message}` : "User request:\nPlease review the attached file(s).",
    attachmentSummary,
  ]
    .filter(Boolean)
    .join("\n\n");

  const imageInputs = buildImageInputs(attachments);
  const userContent = imageInputs.length
    ? [{ type: "text", text: userText }, ...imageInputs]
    : userText;

  const systemPrompt =
    "You are TRAE, the assistant for the Carissa Primary School Learner Tracker admin dashboard. " +
    "Be warm, concise, and practical. " +
    "If the user asks for a change that has already been applied, say so clearly. " +
    "When files are attached, refer to them by name and explain what you can or cannot do with them. " +
    "Do not reveal any API keys, tokens, or private data. " +
    "If you are unsure, ask a short clarification question.";

  const answer = await openAIChat(
    env,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ],
    { temperature: 0.3, max_tokens: 700 }
  );

  return { answer: answer || "No response was returned." };
}

// ---------------------------------------------------------------------------
// Incoming email inbox (replies@carissaprimary.co.za -> this Worker)
// ---------------------------------------------------------------------------
const INBOX_FORWARD_TO = "leratom2012@gmail.com";

async function handleIncomingEmail(message, env) {
  let raw;
  try {
    raw = await new Response(message.raw).arrayBuffer();
  } catch (e) {
    // Could not read the raw message; just forward so mail is not lost.
    try { await message.forward(INBOX_FORWARD_TO); } catch {}
    return;
  }

  let parsed = null;
  try {
    parsed = await new PostalMime().parse(raw);
  } catch (e) {
    // Fall back to message-level metadata if parsing fails.
    parsed = null;
  }

  const fromAddr = parsed?.from?.address || message.from || "";
  const fromName = parsed?.from?.name || "";
  const toAddr = parsed?.to?.[0]?.address || message.to || "";
  const subject = parsed?.subject || message.headers.get("Subject") || "(no subject)";
  const bodyText = parsed?.text || "";
  const bodyHtml = parsed?.html || "";

  const headerObj = {};
  try {
    for (const [key, value] of message.headers.entries()) {
      if (!headerObj[key]) headerObj[key] = value;
      else if (Array.isArray(headerObj[key])) headerObj[key].push(value);
      else headerObj[key] = [headerObj[key], value];
    }
  } catch {}

  try {
    await supabasePost(env, "carissa_email_inbox", {
      to_addr: toAddr,
      from_addr: fromAddr,
      from_name: fromName,
      subject,
      body_text: bodyText,
      body_html: bodyHtml,
      headers: headerObj,
      is_read: false,
    }, "return=minimal");
  } catch (e) {
    // Log to console for debugging; still forward the email below.
    console.error("Failed to store inbox email:", e?.message || e);
  }

  // Always forward a copy to the admin mailbox so replies are never lost.
  try {
    await message.forward(INBOX_FORWARD_TO);
  } catch (e) {
    console.error("Failed to forward inbox email:", e?.message || e);
  }
}

async function handleEmailInboxList(request, env, corsOrigin) {
  const auth = await requireAdminTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const rows = await supabaseGet(env, "carissa_email_inbox", {
    select: "id,to_addr,from_addr,from_name,subject,is_read,created_at",
    order: "created_at.desc",
    limit: "200",
  });
  const unread = Array.isArray(rows) ? rows.filter((r) => !r.is_read).length : 0;
  return jsonResponse({ rows: rows || [], unread }, 200, corsOrigin);
}

async function handleEmailInboxGet(request, env, corsOrigin, id) {
  const auth = await requireAdminTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  const rows = await supabaseGet(env, "carissa_email_inbox", {
    id: `eq.${id}`,
    select: "*",
    limit: "1",
  });
  const row = Array.isArray(rows) && rows.length ? rows[0] : null;
  if (!row) return jsonResponse({ error: "Email not found." }, 404, corsOrigin);
  if (!row.is_read) {
    try {
      await supabasePatch(env, "carissa_email_inbox", { id: `eq.${id}` }, { is_read: true });
      row.is_read = true;
    } catch {}
  }
  return jsonResponse({ row }, 200, corsOrigin);
}

async function handleEmailInboxMarkRead(request, env, corsOrigin, id) {
  const auth = await requireAdminTeacher(request, env, corsOrigin);
  if (!auth.ok) return auth.res;
  try {
    await supabasePatch(env, "carissa_email_inbox", { id: `eq.${id}` }, { is_read: true });
  } catch (e) {
    return jsonResponse({ error: e?.message || "Could not mark as read." }, 500, corsOrigin);
  }
  return jsonResponse({ success: true }, 200, corsOrigin);
}

export default {
  async fetch(request, env) {
    const allowedOrigin = env.ALLOWED_ORIGIN || "https://tracker.carissaprimary.co.za";
    const origin = request.headers.get("Origin") || "";
    const corsOrigin = normalizeOrigin(origin, allowedOrigin);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": corsOrigin,
          "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-allow-credentials": "true",
        },
      });
    }

    const url = new URL(request.url);
    if (url.pathname === "/api/auth/teacher/login") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleTeacherLogin(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Teacher login failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/auth/teacher/session") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleTeacherSession(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Teacher session failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/auth/teacher/logout") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      return handleTeacherLogout(request, env, corsOrigin);
    }
    if (url.pathname === "/api/spip/draft") {
      try {
        if (request.method === "GET") return await handleSpipDraftGet(request, env, corsOrigin);
        if (request.method === "POST") return await handleSpipDraftSave(request, env, corsOrigin);
        if (request.method === "DELETE") return await handleSpipDraftDelete(request, env, corsOrigin);
        return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "SPIP draft request failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/moderation/draft") {
      try {
        if (request.method === "GET") return await handleModerationGet(request, env, corsOrigin);
        if (request.method === "POST") return await handleModerationSave(request, env, corsOrigin);
        if (request.method === "DELETE") return await handleModerationDelete(request, env, corsOrigin);
        return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Moderation request failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/lesson-plan/access") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleLessonPlanAccess(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Lesson plan access check failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/lesson-plan/draft") {
      try {
        if (request.method === "GET") return await handleLessonPlanGet(request, env, corsOrigin);
        if (request.method === "POST") return await handleLessonPlanSave(request, env, corsOrigin);
        if (request.method === "DELETE") return await handleLessonPlanDelete(request, env, corsOrigin);
        return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Lesson plan request failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/spip/attachment") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleSpipDraftAttachmentGet(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "SPIP attachment request failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname.startsWith("/api/onti/")) {
      const routes = { "/api/onti/login": ["POST", handleOntiLogin], "/api/onti/status": ["GET", handleOntiStatus], "/api/onti/data": ["GET", handleOntiData], "/api/onti/save": ["POST", handleOntiSave], "/api/onti/logout": ["POST", handleOntiLogout], "/api/onti/attempt": ["POST", handleOntiAttempt], "/api/onti/event": ["POST", handleOntiEvent], "/api/onti/moderate": ["POST", handleOntiModerate] };
      const r = routes[url.pathname];
      if (!r) return jsonResponse({ error: "Not found" }, 404, corsOrigin);
      if (request.method !== r[0]) return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try { return await r[1](request, env, corsOrigin); } catch (error) { return jsonResponse({ error: error?.message || "Request failed" }, 500, corsOrigin); }
    }
    if (url.pathname === "/api/guardians/list") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleGuardianList(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Could not load parent contacts" }, 500, corsOrigin);
      }
    }
    if (["/api/guardians/prepare", "/api/guardians/send", "/api/guardians/queue", "/api/guardians/queue/update"].includes(url.pathname)) {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        if (url.pathname === "/api/guardians/prepare") return await handleGuardianPrepare(request, env, corsOrigin);
        if (url.pathname === "/api/guardians/queue") return await handleGuardianQueue(request, env, corsOrigin);
        if (url.pathname === "/api/guardians/queue/update") return await handleGuardianQueueUpdate(request, env, corsOrigin);
        return await handleGuardianSend(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Parent notification failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/auth/learner/login") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleLearnerLogin(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Learner login failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/auth/learner/session") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleLearnerSession(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Learner session failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/auth/learner/logout") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      return handleLearnerLogout(request, env, corsOrigin);
    }
    if (url.pathname === "/api/learner-results/teacher") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleTeacherResults(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Teacher results failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/learner-results/me") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleLearnerResults(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Learner results failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/learner-results/upsert") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleLearnerResultUpsert(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Result upsert failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/learner/profile/update") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleLearnerProfileUpdate(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Profile update failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/learner/name/update") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleTeacherLearnerNameUpdate(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Learner rename failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/payments/list") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handlePaymentsList(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Payments list failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/payments/set") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handlePaymentsSet(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Payments update failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/payments/report.pdf") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handlePaymentsReportPdf(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Payments PDF failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/assessments/term3/sync") {
      if (request.method !== "POST" && request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleTerm3TypingSync(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Term 3 sync failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/mock-exam/password") {
      if (request.method !== "GET" && request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleMockExamPasswordTeacher(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Password request failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/mock-exam/assign") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleMockExamAssign(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Assign failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/mock-exam/check") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleMockExamCheck(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Password check failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/learner-results/reset") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleTeacherResultReset(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Result reset failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/class-race/heartbeat") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleClassRaceHeartbeat(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Class race heartbeat failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/class-race/room") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleClassRaceRoom(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Class race room failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/class-race/lobby/start") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleClassRaceLobbyStart(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Class race lobby start failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/learnworld/purge-removed") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleLearnWorldPurgeRemovedGames(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "LearnWorld purge failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/email/send") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleEmailSend(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Email send failed" }, 500, corsOrigin);
      }
    }
    if (url.pathname === "/api/email/log" && request.method === "GET") {
      return handleEmailLog(request, env, corsOrigin);
    }
    if (url.pathname === "/api/email/sent") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try { return await handleSentEmailsList(request, env, corsOrigin); }
      catch (error) { return jsonResponse({ error: error?.message || "Could not load sent emails" }, 500, corsOrigin); }
    }
    const sentAttMatch = url.pathname.match(/^\/api\/email\/sent\/([^/]+)\/attachment\/(\d+)$/);
    if (sentAttMatch) {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try { return await handleSentEmailAttachment(request, env, corsOrigin, sentAttMatch[1], sentAttMatch[2]); }
      catch (error) { return jsonResponse({ error: error?.message || "Could not load attachment" }, 500, corsOrigin); }
    }
    const sentMatch = url.pathname.match(/^\/api\/email\/sent\/([^/]+)$/);
    if (sentMatch) {
      try {
        if (request.method === "GET") return await handleSentEmailGet(request, env, corsOrigin, sentMatch[1]);
        if (request.method === "DELETE") return await handleSentEmailDelete(request, env, corsOrigin, sentMatch[1]);
        return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      } catch (error) { return jsonResponse({ error: error?.message || "Sent email request failed" }, 500, corsOrigin); }
    }
    if (url.pathname === "/api/email/inbox") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleEmailInboxList(request, env, corsOrigin);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Could not load inbox" }, 500, corsOrigin);
      }
    }
    const inboxMatch = url.pathname.match(/^\/api\/email\/inbox\/([^/]+)\/read$/);
    if (inboxMatch) {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleEmailInboxMarkRead(request, env, corsOrigin, inboxMatch[1]);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Could not mark as read" }, 500, corsOrigin);
      }
    }
    const inboxItemMatch = url.pathname.match(/^\/api\/email\/inbox\/([^/]+)$/);
    if (inboxItemMatch) {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
      try {
        return await handleEmailInboxGet(request, env, corsOrigin, inboxItemMatch[1]);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Could not load email" }, 500, corsOrigin);
      }
    }
    if (url.pathname !== "/api/ai") {
      return new Response("Not found", {
        status: 404,
        headers: { "access-control-allow-origin": corsOrigin },
      });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
    }

    if (!env.OPENAI_API_KEY) {
      return jsonResponse(
        { error: "OPENAI_API_KEY is not set on the Worker." },
        500,
        corsOrigin
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400, corsOrigin);
    }

    const action = String(body?.action || "").trim();
    const message = String(body?.message || "").trim();
    const attachments = sanitizeAttachments(body?.attachments);
    if (!message && attachments.length === 0) {
      if (action !== "apply_reading_updates") {
        return jsonResponse({ error: "Missing `message`" }, 400, corsOrigin);
      }
    }

    try {
      const result = action === "apply_reading_updates"
        ? await applyReadingUpdates(env, body?.pendingAction)
        : wantsReadingSheetUpdate(message, attachments)
        ? await buildReadingUpdateProposal(env, message, attachments)
        : await handleGeneralAssistant(env, message, attachments);

      return jsonResponse(result, 200, corsOrigin);
    } catch (error) {
      return jsonResponse(
        {
          error: error?.message || "Request failed",
          details: error?.details || null,
        },
        502,
        corsOrigin
      );
    }
  },
  async email(message, env, ctx) {
    await handleIncomingEmail(message, env);
  },
};

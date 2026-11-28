// Registration with a university email address.
//
//  1. POST /api/register/start  { email }
//     -> Parallel Decisions API: "Is [email] an academic email address"
//     -> if yes: a 6-digit code is emailed to that address (valid 10 minutes)
//  2. POST /api/register/verify { email, code, lat?, lng? }
//     -> if the code matches: a user account (email + current location) is created,
//        and a session token is returned
//  3. GET  /api/me  (Authorization: Bearer <token>) -> the signed-in user
//
// Users and sessions are stored in users.json next to this file.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const CODE_TTL_MS = 10 * 60_000;     // code is valid for 10 minutes
const RESEND_COOLDOWN_MS = 60_000;   // at most one code per minute per address
const MAX_ATTEMPTS = 5;              // wrong codes before the code is invalidated
const PREFETCH_TTL_MS = 20 * 60_000; // search access while the code is being entered
const ACADEMIC_THRESHOLD = 0.5;      // Decisions probability needed to count as academic
const EMAIL_RE = /^[^\s@"<>()]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/i;

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

export function createAuth({ dir, apiKey, describeLocation }) {
  const file = path.join(dir, "users.json");
  let db = { users: {}, sessions: {} };
  try { db = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  const save = () => fs.writeFile(file, JSON.stringify(db, null, 2), () => {});

  const pending = new Map();   // email -> { codeHash, expires, attempts, sentAt }
  const decisions = new Map(); // email -> { academic, probability }
  // Short-lived search access, given once the email passed the academic check, so offers can load
  // in the background while the user fetches the code. Only the hash is kept, in memory.
  const prefetch = new Map(); // sha256(token) -> expires

  // ---- Parallel Decisions API ---------------------------------------------
  async function isAcademic(email) {
    if (decisions.has(email)) return decisions.get(email);
    const res = await fetch("https://api.parallel.ai/v1/decisions", {
      method: "POST",
      headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        state: { email },
        questions: { academic_email: { type: "noul", instructions: `Is ${email} an academic email address` } },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`Parallel Decisions ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const answer = (await res.json()).answers?.academic_email;
    const result = answer?.type === "noul"
      ? { academic: answer.noul >= ACADEMIC_THRESHOLD, probability: answer.noul }
      : { academic: false, probability: null, refusal: true };
    console.log(`[auth] decision for ${email}: ${JSON.stringify(result)}`);
    decisions.set(email, result);
    return result;
  }

  // ---- email delivery -------------------------------------------------------
  // With RESEND_API_KEY + MAIL_FROM in .env the code is emailed via resend.com.
  // Without them (development) the code is only printed in the server log.
  const mailConfigured = !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
  async function sendCode(email, code) {
    const text = `Your OfferzCrave verification code is ${code}\n\nIt is valid for 10 minutes. If you didn't request it, you can ignore this email.`;
    if (!mailConfigured) {
      console.log(`[auth] DEV MODE (no email provider configured) - code for ${email}: ${code}`);
      return;
    }
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: process.env.MAIL_FROM, to: [email], subject: `${code} is your OfferzCrave code`, text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      // Resend explains the reason (e.g. unverified sender domain, or the test sender used for someone
      // other than the account owner). Log it for the operator; show the user a plain message.
      console.error(`[auth] Resend could not send to ${email}: ${res.status} ${(await res.text()).slice(0, 300)}`);
      throw Object.assign(new Error("We couldn't send the code email right now. Please try again later."), { status: 502 });
    }
    console.log(`[auth] code emailed to ${email}`);
  }

  // ---- sessions ---------------------------------------------------------------
  function userFromRequest(req) {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return null;
    const email = db.sessions[sha256(token)];
    return (email && db.users[email]) || null;
  }

  // May this request load offers? Signed-in users, or someone whose university email was just
  // confirmed and who is entering the code (prefetch access, 20 minutes).
  function canSearch(req) {
    if (userFromRequest(req)) return true;
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const expires = token && prefetch.get(sha256(token));
    if (expires && Date.now() < expires) return true;
    if (expires) prefetch.delete(sha256(token));
    return false;
  }

  async function readJson(req) {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 10_000) throw Object.assign(new Error("Request too large"), { status: 413 });
    }
    try { return JSON.parse(body || "{}"); } catch { throw Object.assign(new Error("Invalid JSON"), { status: 400 }); }
  }

  // Saves the user's location right away; the readable address is looked up in the background
  // so the response doesn't wait for OpenStreetMap.
  function parseLatLng(body) {
    const lat = Number(body.lat), lng = Number(body.lng);
    return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
  }
  function setLocation(email, pos) {
    const location = { lat: pos.lat, lng: pos.lng, label: null, at: new Date().toISOString() };
    db.users[email].location = location;
    save();
    describeLocation(pos.lat, pos.lng)
      .then((d) => { if (db.users[email]?.location === location) { location.label = d.label; save(); } })
      .catch(() => {});
  }

  // Returns true if the request was an auth route and has been answered.
  async function handle(req, res, url, send) {
    if (url.pathname === "/api/me/location" && req.method === "POST") {
      const user = userFromRequest(req);
      if (!user) return send(res, 401, { error: "not signed in" }), true;
      const pos = parseLatLng(await readJson(req));
      if (!pos) return send(res, 400, { error: "lat and lng are required" }), true;
      setLocation(user.email, pos);
      return send(res, 200, { ok: true }), true;
    }

    if (url.pathname === "/api/me") {
      const user = userFromRequest(req);
      return send(res, user ? 200 : 401, user ? { user } : { error: "not signed in" }), true;
    }

    if (url.pathname === "/api/register/start" && req.method === "POST") {
      const email = String((await readJson(req)).email || "").trim().toLowerCase();
      if (!EMAIL_RE.test(email)) return send(res, 400, { error: "Please enter a valid email address." }), true;
      const p = pending.get(email);
      if (p && Date.now() - p.sentAt < RESEND_COOLDOWN_MS)
        return send(res, 429, { error: "A code was just sent. Please wait a minute before requesting another one." }), true;

      const decision = await isAcademic(email);
      if (!decision.academic)
        return send(res, 422, {
          error: decision.refusal
            ? "We couldn't verify this address. Please use your university email."
            : "This doesn't look like a university email address. Please use the one your university gave you.",
        }), true;

      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
      await sendCode(email, code);
      pending.set(email, { codeHash: sha256(email + code), expires: Date.now() + CODE_TTL_MS, attempts: 0, sentAt: Date.now() });
      const prefetchToken = crypto.randomBytes(24).toString("base64url");
      prefetch.set(sha256(prefetchToken), Date.now() + PREFETCH_TTL_MS);
      return send(res, 200, { ok: true, devMode: !mailConfigured, prefetchToken }), true;
    }

    if (url.pathname === "/api/register/verify" && req.method === "POST") {
      const t0 = Date.now();
      const body = await readJson(req);
      const email = String(body.email || "").trim().toLowerCase();
      const code = String(body.code || "").replace(/\D/g, "");
      const p = pending.get(email);
      if (!p || Date.now() > p.expires) return send(res, 400, { error: "This code has expired. Please request a new one." }), true;
      if (++p.attempts > MAX_ATTEMPTS) {
        pending.delete(email);
        return send(res, 429, { error: "Too many wrong codes. Please request a new one." }), true;
      }
      const ok = code.length === 6 && crypto.timingSafeEqual(Buffer.from(sha256(email + code)), Buffer.from(p.codeHash));
      if (!ok) return send(res, 400, { error: `That code isn't right. ${MAX_ATTEMPTS - p.attempts} attempts left.` }), true;
      pending.delete(email);

      // Create (or update) the account with the email and the current location.
      const now = new Date().toISOString();
      const existing = db.users[email];
      db.users[email] = {
        id: existing?.id || crypto.randomUUID(),
        email,
        location: existing?.location || null,
        createdAt: existing?.createdAt || now,
        verifiedAt: now,
      };
      const pos = parseLatLng(body);
      if (pos) setLocation(email, pos); else save(); // location may also arrive later via /api/me/location
      const token = crypto.randomBytes(32).toString("base64url");
      db.sessions[sha256(token)] = email; // only the hash is stored
      save();
      console.log(`[auth] account ${existing ? "updated" : "created"} for ${email} in ${Date.now() - t0} ms${pos ? "" : " (location pending)"}`);
      return send(res, 200, { token, user: db.users[email] }), true;
    }

    return false;
  }

  return { handle, userFromRequest, canSearch, mailConfigured };
}

import crypto from "node:crypto";
import { fault } from "./state.mjs";
const SESSION_SECONDS = 8 * 3600;
const REMEMBERED_SESSION_SECONDS = 30 * 86400;
const MAX_SESSIONS = 256;
const sessionDigest = token => crypto.createHash("sha256").update(token).digest("hex");
const equal = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};
export class Security {
  constructor(store, { now = Date.now, secureCookies = false } = {}) {
    this.store = store;
    this.now = now;
    this.secureCookies = secureCookies;
    this.adminAuthRequired = store.runtimeAdminRequired;
    this.sessions = new Map();
    this.attempts = new Map();
    const saved = store.data.adminLogin;
    if (saved && this.adminAuthRequired &&
        saved.credential?.salt === store.runtimeAdmin.salt &&
        equal(saved.credential?.hash, store.runtimeAdmin.hash) &&
        Array.isArray(saved.sessions)) {
      for (const record of saved.sessions.slice(-MAX_SESSIONS)) {
        if (!record || typeof record.digest !== "string" || !/^[a-f0-9]{64}$/.test(record.digest) ||
            typeof record.csrf !== "string" || !/^[\w-]{32}$/.test(record.csrf) || typeof record.origin !== "string" ||
            !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= this.now()) continue;
        const { digest, csrf, expiresAt, origin } = record;
        this.sessions.set(digest, { csrf, expiresAt, origin });
      }
    } else if (saved !== undefined) {
      this.saveRememberedSessions(this.sessions);
    }
  }
  saveRememberedSessions(sessions) {
    const previous = this.store.data.adminLogin;
    const records = [...sessions].filter(([, session]) => session.origin)
      .map(([digest, session]) => ({ digest, ...session }));
    if (records.length) this.store.data.adminLogin = { credential: this.store.runtimeAdmin, sessions: records };
    else delete this.store.data.adminLogin;
    try {
      this.store.save();
    } catch (error) {
      if (previous === undefined) delete this.store.data.adminLogin;
      else this.store.data.adminLogin = previous;
      throw error;
    }
  }
  issueSession({ remember = false, origin } = {}) {
    const persistent = this.adminAuthRequired && remember && typeof origin === "string" && origin !== "";
    const maxAge = persistent ? REMEMBERED_SESSION_SECONDS : SESSION_SECONDS;
    const token = crypto.randomBytes(32).toString("base64url"),
      csrf = crypto.randomBytes(24).toString("base64url");
    this.sweep();
    const sessions = new Map(this.sessions);
    let evicted;
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      evicted = sessions.get(oldest);
      sessions.delete(oldest);
    }
    sessions.set(sessionDigest(token), { csrf, expiresAt: this.now() + maxAge * 1000, ...(persistent ? { origin } : {}) });
    if (persistent || evicted?.origin) this.saveRememberedSessions(sessions);
    this.sessions = sessions;
    return { token, csrf, maxAge };
  }
  login(password, address, options) {
    const now = this.now();
    for (const [k, v] of this.attempts)
      if (v.until <= now) this.attempts.delete(k);
    const prior = this.attempts.get(address);
    if (prior && prior.count >= 8) throw fault("LOGIN_RATE_LIMITED", 429);
    if (!prior && this.attempts.size >= 1024)
      throw fault("LOGIN_RATE_LIMITED", 429);
    if (!this.store.verifyRuntimePassword(password)) {
      const next = prior ?? { count: 0, until: now + 60000 };
      next.count++;
      this.attempts.set(address, next);
      throw fault("INVALID_ADMIN_LOGIN", 401);
    }
    this.attempts.delete(address);
    return this.issueSession(options);
  }
  sweep() {
    const now = this.now();
    for (const [key, v] of this.sessions)
      if (v.expiresAt <= now) this.sessions.delete(key);
  }
  session(req, origin) {
    this.sweep();
    const raw = req.headers.cookie ?? "";
    if (typeof raw !== "string" || raw.length > 4096) return null;
    for (const part of raw.split(";")) {
      const trimmed = part.trim();
      if (!trimmed.startsWith("gateway_admin=")) continue;
      const token = trimmed.slice(14);
      if (!/^[\w-]{43}$/.test(token)) continue;
      const session = this.sessions.get(sessionDigest(token));
      if (session && (!session.origin || session.origin === origin)) return { ...session, token };
    }
    return null;
  }
  requireAdmin(req, sessionOrigin) {
    const session = this.session(req, sessionOrigin);
    if (!session) throw fault("ADMIN_LOGIN_REQUIRED", 401);
    return session;
  }
  requireMutation(req, origin, sessionOrigin) {
    this.checkOrigin(req, origin);
    const s = this.requireAdmin(req, sessionOrigin);
    if (!equal(req.headers["x-csrf-token"], s.csrf))
      throw fault("CSRF_REJECTED", 403);
    return s;
  }
  checkOrigin(req, origin) {
    const allowed = origin instanceof Set ? origin : new Set([origin]);
    if (
      typeof req.headers.origin !== "string" ||
      !allowed.has(req.headers.origin)
    )
      throw fault("ORIGIN_REJECTED", 403);
    const site = req.headers["sec-fetch-site"];
    if (site && !["same-origin", "none"].includes(site))
      throw fault("ORIGIN_REJECTED", 403);
  }
  cookie(token, { clear = false, maxAge = SESSION_SECONDS } = {}) {
    return `gateway_admin=${clear ? "" : token}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${clear ? 0 : maxAge}${this.secureCookies ? "; Secure" : ""}`;
  }
  logout(session) {
    const digest = sessionDigest(session.token);
    if (this.sessions.get(digest)?.origin) {
      const sessions = new Map(this.sessions);
      sessions.delete(digest);
      this.saveRememberedSessions(sessions);
      this.sessions = sessions;
    } else this.sessions.delete(digest);
  }
  apiOwner(req) {
    const auth = req.headers.authorization;
    if (typeof auth !== "string" || !auth.startsWith("Bearer "))
      throw fault("INVALID_API_KEY", 401);
    const owner = this.store.authenticate(auth.slice(7));
    if (!owner) throw fault("INVALID_API_KEY", 401);
    return owner.id;
  }
}

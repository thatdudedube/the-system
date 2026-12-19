/* The System's cloud link. Deployed as codebase "system" to its own Firebase project (the-system-8dcbf).
   The phone app pushes its status and collects queued changes; Muse/Claude read the status and queue changes.
   Collections (server only; the database is in production mode, so clients are denied): systemKeys, system, systemCommands, systemUsage. */
const { onRequest } = require("firebase-functions/v2/https");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const admin = require("firebase-admin");
const L = require("./logic");
const MCP = require("./mcp");

admin.initializeApp();
setGlobalOptions({ region: "europe-west2", maxInstances: 2, memory: "256MiB" });
const db = admin.firestore();
const BASE = "https://europe-west2-the-system-8dcbf.cloudfunctions.net";
const BAD_KEY = "That key isn't valid. In The System, go to Learn → Settings → Muse connection.";
const MAX_STATUS = 300000, MAX_QUEUE_PER_DAY = 300, MAX_REGISTER_PER_DAY = 10;

function cors(req, res) {
  res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Max-Age": "3600", "Cache-Control": "no-store" });
  if (req.method === "OPTIONS") { res.status(204).end(); return true; }
  return false;
}
function jsonBody(req) { if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch (e) { return undefined; } } return req.body; }
async function bump(id, limit) {
  const ref = db.doc("systemUsage/" + id);
  const n = await db.runTransaction(async tx => { const s = await tx.get(ref); const c = (s.exists ? s.data().count : 0) + 1; tx.set(ref, { count: c }); return c; });
  return n <= limit;
}
async function keyOwner(req) {
  const k = L.keyFromRequest(req.headers, req.path, req.query);
  /* On a refusal, log only the SHAPE of the request (header and query names, auth scheme), never a key, to see how a client sends it. */
  const shape = why => logger.warn("key refused: " + why, { headers: Object.keys(req.headers || {}).sort(), query: Object.keys(req.query || {}),
    authScheme: String(req.headers.authorization || "").trim().split(/\s+/)[0].slice(0, 12), authLength: String(req.headers.authorization || "").length,
    path: String(req.path || "").replace(/sys_[A-Za-z0-9_-]*/g, "sys_…"), method: req.method });
  if (!k) { shape("no key found"); return null; }
  const s = await db.doc("systemKeys/" + L.hashKey(k)).get(); if (!s.exists) shape("unknown key"); return s.exists ? s.data() : null;   /* { acct, role } */
}
async function issueKey(acct, role) { const k = L.newKey(); await db.doc("systemKeys/" + L.hashKey(k)).set({ acct, role, createdAt: Date.now() }); return k; }
async function dropKeys(acct, role) { const s = await db.collection("systemKeys").where("acct", "==", acct).get(); await Promise.all(s.docs.filter(d => !role || d.data().role === role).map(d => d.ref.delete())); }
async function pending(acct) {
  const s = await db.collection("systemCommands").where("acct", "==", acct).where("state", "==", "pending").get();
  return s.docs.map(d => Object.assign({ id: d.id }, d.data())).sort((a, b) => a.createdAt - b.createdAt).slice(0, 50);
}
async function recent(acct) {
  const s = await db.collection("systemCommands").where("acct", "==", acct).get();
  return s.docs.map(d => Object.assign({ id: d.id }, d.data())).sort((a, b) => b.createdAt - a.createdAt).slice(0, 20)
    .map(c => ({ id: c.id, change: c.summary, state: c.state, queued_at: new Date(c.createdAt).toISOString(), app_reply: c.result || null }));
}
async function account(acct) { const s = await db.doc("system/" + acct).get(); return s.exists ? s.data() : {}; }
function museCtx(acct) {
  let cached; const status = async () => cached || (cached = account(acct).then(async a => ({ status: a.status || null, at: a.statusAt || 0, pending: (await pending(acct)).map(c => c.summary) })));
  return {
    today: L.londonToday(), status, recent: () => recent(acct),
    queue: async (type, args) => {
      const a = await account(acct);
      if (!a.statusAt) throw new L.UserError("The System hasn't connected yet. Open the app on the phone once, then try again.");
      const cmd = L.buildCommand(type, args, a.status, L.londonToday());
      if (!(await bump("q_" + acct + "_" + L.londonToday(), MAX_QUEUE_PER_DAY))) throw new L.UserError("That's the limit for changes today.");
      const ref = await db.collection("systemCommands").add({ acct, type, args: cmd.args, summary: cmd.summary, state: "pending", createdAt: Date.now() });
      return { queued: true, id: ref.id, change: cmd.summary, note: L.QUEUED_NOTE, app_last_seen: L.freshness(a.statusAt) };
    }
  };
}

/* App and REST routes.
   POST /register                 → new connection: { deviceKey, museKey, mcpUrl }
   POST /sync   (device key)      → { status, results:[{id,ok,msg}] } in, { commands } out
   POST /rotate (device key)      → new Muse key (old one stops working)
   POST /disconnect (device key)  → deletes the connection and its data
   GET  /status (muse key)        · GET /changes (muse key) · POST /change (muse key) { type, args } */
exports.systemApi = onRequest({ timeoutSeconds: 30 }, async (req, res) => {
  if (cors(req, res)) return;
  try {
    const route = req.method + " " + (req.path.replace(/\/k\/[^/]+/, "").replace(/\/+$/, "") || "/");
    if (route === "POST /register") {
      if (!(await bump("register_" + L.londonToday(), MAX_REGISTER_PER_DAY))) { res.status(429).json({ error: "Too many new connections today. Try tomorrow." }); return; }
      const acct = require("node:crypto").randomBytes(12).toString("hex");
      await db.doc("system/" + acct).set({ createdAt: Date.now() });
      const deviceKey = await issueKey(acct, "device"), museKey = await issueKey(acct, "muse");
      res.status(201).json({ deviceKey, museKey, mcpUrl: `${BASE}/systemMcp/k/${museKey}`, apiUrl: `${BASE}/systemApi/k/${museKey}` }); return;
    }
    const who = await keyOwner(req); if (!who) { res.status(401).json({ error: BAD_KEY }); return; }
    const body = jsonBody(req) || {};
    if (who.role === "device") {
      if (route === "POST /sync") {
        const results = Array.isArray(body.results) ? body.results.slice(0, 50) : [];
        await Promise.all(results.map(async r => { const ref = db.doc("systemCommands/" + String(r.id || "x").replace(/\//g, "")); const s = await ref.get();
          if (s.exists && s.data().acct === who.acct) await ref.update({ state: r.ok ? "done" : "failed", result: String(r.msg || "").slice(0, 300), doneAt: Date.now() }); }));
        if (body.status && typeof body.status === "object") {
          const txt = JSON.stringify(body.status); if (txt.length > MAX_STATUS) { res.status(413).json({ error: "Status too large." }); return; }
          await db.doc("system/" + who.acct).set({ status: body.status, statusAt: Date.now() }, { merge: true });
        }
        res.json({ commands: (await pending(who.acct)).map(c => ({ id: c.id, type: c.type, args: c.args, summary: c.summary, createdAt: c.createdAt })) }); return;
      }
      if (route === "POST /rotate") { await dropKeys(who.acct, "muse"); const museKey = await issueKey(who.acct, "muse"); res.json({ museKey, mcpUrl: `${BASE}/systemMcp/k/${museKey}`, apiUrl: `${BASE}/systemApi/k/${museKey}` }); return; }
      if (route === "POST /disconnect") { await dropKeys(who.acct); const s = await db.collection("systemCommands").where("acct", "==", who.acct).get(); await Promise.all(s.docs.map(d => d.ref.delete())); await db.doc("system/" + who.acct).delete(); res.json({ ok: true }); return; }
    }
    if (who.role === "muse") {
      const ctx = museCtx(who.acct);
      if (route === "GET /status") { const s = await ctx.status(); res.json(Object.assign({ freshness: L.freshness(s.at) }, L.freshenStatus(s.status, ctx.today, Date.now(), s.at) || {}, { waiting_to_apply: s.pending })); return; }
      if (route === "GET /brief") { const [s, r] = await Promise.all([ctx.status(), ctx.recent().catch(() => [])]); res.json(L.buildBrief(s.status, ctx.today, Date.now(), s.at, { recent: r, pending: s.pending })); return; }
      if (route === "GET /changes") { res.json({ changes: await ctx.recent() }); return; }
      if (route === "POST /change") {
        if (!L.TYPES.includes(body.type)) { res.status(400).json({ error: "type must be one of " + L.TYPES.join(", ") }); return; }
        try { res.status(201).json(await ctx.queue(body.type, body.args || {})); } catch (e) { if (e instanceof L.UserError) { res.status(400).json({ error: e.message }); return; } throw e; }
        return;
      }
    }
    res.status(404).json({ error: "Not found." });
  } catch (e) { logger.error("systemApi", e); res.status(500).json({ error: "Something went wrong. Try again." }); }
});

/* MCP: the address is this function's URL with the Muse key as a Bearer token or in the path: /systemMcp/k/<key> */
exports.systemMcp = onRequest({ timeoutSeconds: 60 }, async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== "POST") { res.set("Allow", "POST, OPTIONS"); res.status(405).json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Use POST. This server answers each request directly and offers no event stream." } }); return; }
  try {
    const who = await keyOwner(req);
    if (!who || who.role !== "muse") { res.set("WWW-Authenticate", 'Bearer realm="The System"'); res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: BAD_KEY } }); return; }
    const out = await MCP.handlePost(jsonBody(req), museCtx(who.acct));
    if (out.body === null) res.status(out.status).end(); else res.status(out.status).json(out.body);
  } catch (e) { logger.error("systemMcp", e); res.status(500).json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } }); }
});

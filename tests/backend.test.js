/* The System's cloud link (functions/), run against a stand-in database. Needs `cd functions && npm install`. */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const fdir = path.join(__dirname, "..", "functions");

function fakeDb(data) {
  const col = n => data[n] || (data[n] = {});
  const ref = (c, id) => ({ id, get: async () => ({ id, exists: col(c)[id] !== undefined, data: () => col(c)[id] }),
    set: async (v, o) => { col(c)[id] = o && o.merge ? Object.assign(col(c)[id] || {}, JSON.parse(JSON.stringify(v))) : JSON.parse(JSON.stringify(v)); },
    update: async v => { Object.assign(col(c)[id], v); }, delete: async () => { delete col(c)[id]; } });
  const query = (c, f) => ({ where: (k, op, v) => query(c, f.concat([[k, v]])), get: async () => { const docs = Object.entries(col(c)).filter(([, d]) => f.every(([k, v]) => d[k] === v)).map(([id, d]) => ({ id, data: () => d, ref: ref(c, id) })); return { docs, size: docs.length }; } });
  let n = 0;
  return { doc: p => ref(...p.split("/")), collection: c => Object.assign(query(c, []), { doc: id => ref(c, id), add: async v => { const id = "c" + (++n); col(c)[id] = JSON.parse(JSON.stringify(v)); return { id }; } }),
    runTransaction: async fn => fn({ get: r => r.get(), set: (r, v) => r.set(v) }) };
}
const DATA = {};
let F;
function load() {
  if (F) return F;
  const stub = { initializeApp() {}, firestore: () => fakeDb(DATA) };
  const file = require.resolve("firebase-admin", { paths: [fdir] });
  require.cache[file] = { id: file, filename: file, loaded: true, exports: stub };
  return (F = require(path.join(fdir, "index.js")));
}
function http(fn, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const out = { status: 200, headers: {}, body: undefined };
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const req = { method, path: p, url: p, originalUrl: p, headers: lower, body, query: {}, get: h => lower[h.toLowerCase()], header: h => lower[h.toLowerCase()], on() {} };
    const res = { status(c) { out.status = c; return res; }, set(k, v) { if (typeof k === "object") Object.entries(k).forEach(([a, b]) => { out.headers[a.toLowerCase()] = b; }); else out.headers[k.toLowerCase()] = v; return res; },
      setHeader(k, v) { out.headers[k.toLowerCase()] = v; }, getHeader: k => out.headers[k.toLowerCase()], on() {}, once() {}, emit() {},
      json(b) { out.body = b; resolve(out); return res; }, send(b) { out.body = b; resolve(out); return res; }, end() { resolve(out); return res; } };
    Promise.resolve(fn(req, res)).catch(reject);
  });
}
const L = require(path.join(fdir, "logic.js"));
const today = L.londonToday();
const STATUS = { v: 1, date: today, passMark: 6, tasks: [{ id: "t1", name: "Make your bed", done: false }, { id: "t2", name: "Read 20 pages", done: true }, { id: "t3", name: "Drink 2 litres of water", done: false }],
  todos: [{ id: "d1", text: "Call the bank", due: today }], quests: [{ id: "q1", name: "Deep clean the room", steps: [{ i: 0, t: "Take a before photo", done: false }] }], text: "THE SYSTEM: status" };
const rpc = (fn, key, method, params, id = 1) => http(fn, { method: "POST", path: "/k/" + key, body: { jsonrpc: "2.0", id, method, params } });

test("full round trip: register, app sync, Muse reads and ticks, app applies, Muse sees it done", async () => {
  const f = load();
  const reg = await http(f.systemApi, { method: "POST", path: "/register" });
  assert.equal(reg.status, 201); const { deviceKey, museKey, mcpUrl } = reg.body;
  assert.ok(L.looksLikeKey(deviceKey) && L.looksLikeKey(museKey) && mcpUrl.endsWith("/systemMcp/k/" + museKey));
  assert.ok(!JSON.stringify(DATA).includes(museKey), "keys are stored hashed only");

  const bad = await rpc(f.systemMcp, museKey, "tools/call", { name: "tick_daily_quest", arguments: { quest: "bed" } });
  assert.equal(bad.body.result.isError, true, "no changes before the app has connected");

  let s = await http(f.systemApi, { method: "POST", path: "/sync", headers: { authorization: "Bearer " + deviceKey }, body: { status: STATUS, results: [] } });
  assert.deepEqual(s.body.commands, []);

  const init = await rpc(f.systemMcp, museKey, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.body.result.serverInfo.name, "the-system");
  const list = await rpc(f.systemMcp, museKey, "tools/list", {});
  assert.ok(list.body.result.tools.some(t => t.name === "tick_daily_quest") && list.body.result.tools.every(t => !t.run));
  const st = await rpc(f.systemMcp, museKey, "tools/call", { name: "get_status", arguments: {} });
  assert.equal(st.body.result.structuredContent.tasks.length, 3); assert.match(st.body.result.structuredContent.freshness, /Live/);

  const tick = await rpc(f.systemMcp, museKey, "tools/call", { name: "tick_daily_quest", arguments: { quest: "make your bed" } });
  assert.equal(tick.body.result.isError, false); assert.equal(tick.body.result.structuredContent.change, 'Tick "Make your bed"');
  const todo = await rpc(f.systemMcp, museKey, "tools/call", { name: "add_todo", arguments: { text: "Buy milk", due: today } });
  assert.equal(todo.body.result.isError, false);
  const wrong = await rpc(f.systemMcp, museKey, "tools/call", { name: "tick_daily_quest", arguments: { quest: "read" } });
  assert.equal(wrong.body.result.isError, true); assert.match(wrong.body.result.content[0].text, /already done/);

  s = await http(f.systemApi, { method: "POST", path: "/sync", headers: { authorization: "Bearer " + deviceKey }, body: { status: STATUS, results: [] } });
  assert.equal(s.body.commands.length, 2); assert.deepEqual(s.body.commands[0].args, { task_id: "t1", date: today });
  const results = s.body.commands.map(c => ({ id: c.id, ok: true, msg: "Done" }));
  s = await http(f.systemApi, { method: "POST", path: "/sync", headers: { authorization: "Bearer " + deviceKey }, body: { status: STATUS, results } });
  assert.equal(s.body.commands.length, 0, "applied changes are not sent again");
  const recent = await rpc(f.systemMcp, museKey, "tools/call", { name: "list_recent_changes", arguments: {} });
  assert.ok(recent.body.result.structuredContent.changes.every(c => c.state === "done"));
});

test("keys: bad or wrong-role keys are refused; rotate replaces the Muse key; disconnect wipes everything", async () => {
  const f = load();
  const { deviceKey, museKey } = (await http(f.systemApi, { method: "POST", path: "/register" })).body;
  assert.equal((await rpc(f.systemMcp, "sys_" + "x".repeat(43), "tools/list", {})).status, 401);
  assert.equal((await rpc(f.systemMcp, deviceKey, "tools/list", {})).status, 401, "the phone's key can't be used as the Muse connector");
  assert.equal((await http(f.systemApi, { method: "POST", path: "/k/" + museKey + "/sync", body: { status: STATUS } })).status, 404, "Muse can't overwrite the status");
  assert.equal((await http(f.systemApi, { method: "GET", path: "/status", headers: { authorization: "Bearer " + museKey } })).status, 200);
  const rot = await http(f.systemApi, { method: "POST", path: "/rotate", headers: { authorization: "Bearer " + deviceKey } });
  assert.equal((await rpc(f.systemMcp, museKey, "tools/list", {})).status, 401, "old Muse key stops working");
  assert.equal((await rpc(f.systemMcp, rot.body.museKey, "tools/list", {})).status, 200);
  await http(f.systemApi, { method: "POST", path: "/disconnect", headers: { authorization: "Bearer " + deviceKey } });
  assert.equal((await rpc(f.systemMcp, rot.body.museKey, "tools/list", {})).status, 401);
  assert.equal((await http(f.systemApi, { method: "POST", path: "/sync", headers: { authorization: "Bearer " + deviceKey }, body: {} })).status, 401);
});

test("REST change endpoint validates, and oversized status is refused", async () => {
  const f = load();
  const { deviceKey, museKey } = (await http(f.systemApi, { method: "POST", path: "/register" })).body;
  await http(f.systemApi, { method: "POST", path: "/sync", headers: { authorization: "Bearer " + deviceKey }, body: { status: STATUS } });
  const ok = await http(f.systemApi, { method: "POST", path: "/change", headers: { authorization: "Bearer " + museKey }, body: { type: "log_tracker", args: { tracker: "water", amount: 3 } } });
  assert.equal(ok.status, 201);
  const no = await http(f.systemApi, { method: "POST", path: "/change", headers: { authorization: "Bearer " + museKey }, body: { type: "log_tracker", args: { tracker: "beer", amount: 3 } } });
  assert.equal(no.status, 400);
  const big = await http(f.systemApi, { method: "POST", path: "/sync", headers: { authorization: "Bearer " + deviceKey }, body: { status: { text: "x".repeat(400000) } } });
  assert.equal(big.status, 413);
});

test("logic: past-day ticks allowed for two days only; future refused", () => {
  const y = L.addDays(today, -2), old = L.addDays(today, -3), fut = L.addDays(today, 1);
  assert.equal(L.buildCommand("tick_quest", { quest: "bed", date: y }, STATUS, today).args.date, y);
  assert.throws(() => L.buildCommand("tick_quest", { quest: "bed", date: old }, STATUS, today), /previous 2 days/);
  assert.throws(() => L.buildCommand("tick_quest", { quest: "bed", date: fut }, STATUS, today), /future/);
  assert.throws(() => L.buildCommand("tick_quest", { quest: "a" }, STATUS, today), /more than one/);
});

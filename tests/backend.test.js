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

test("full control: validation of every new action against the app's status", () => {
  const ST = Object.assign({}, STATUS, {
    skills: [{ name: "Fitness" }, { name: "Focus" }, { name: "Knowledge" }, { name: "Self-Discipline" }, { name: "Nutrition" }, { name: "Energy" }],
    exercises: [{ id: "badminton", name: "Badminton", unit: "minutes", variants: ["Casual rally", "Training drills", "Competitive match", "Tournament"] }, { id: "pushups", name: "Push-ups", unit: "reps", variants: ["Standard", "Diamond (close / triangle)"] }],
    workouts: [{ id: "w2", name: "50-rep kettlebell circuit" }], recentSets: [{ id: "s1", date: today, exercise: "Badminton", amount: 60, unit: "minutes" }],
    food: [{ id: "f1", date: today, meal: "Lunch", name: "Chicken wrap", kcal: 450 }] });
  const b = (t, a) => L.buildCommand(t, a, ST, today);
  assert.deepEqual(b("log_workout", { exercise: "badminton", amount: 90, variant: "drills" }).args, { ex: "badminton", variant: "Training drills", amount: 90, date: today });
  assert.throws(() => b("log_workout", { exercise: "curling", amount: 5 }), /No exercise/);
  assert.equal(b("add_daily_quest", { name: "Read 10 pages", subcategory: "knowledge", secondary: ["focus", "Energy"], difficulty: "easy" }).args.subcategory, "Knowledge");
  assert.throws(() => b("add_daily_quest", { name: "Make your bed" }), /already/);
  assert.deepEqual(b("edit_daily_quest", { quest: "read", difficulty: "hard" }).args, { task_id: "t2", difficulty: "hard" });
  assert.equal(b("delete_daily_quest", { quest: "make your bed" }).args.task_id, "t1");
  assert.deepEqual(b("edit_todo", { todo: "bank", due: "none" }).args, { todo_id: "d1", due: null });
  assert.equal(b("delete_todo", { todo: "call the bank" }).args.todo_id, "d1");
  assert.equal(b("add_quest", { name: "Sort the garage", steps: ["Empty it", "Bin rubbish"], subcategory: "Self-Discipline" }).args.steps.length, 2);
  assert.equal(b("add_saved_workout", { name: "Push day", rounds: 3, items: [{ exercise: "push-ups", amount: 15, variant: "diamond" }] }).args.items[0].variant, "Diamond (close / triangle)");
  assert.equal(b("delete_saved_workout", { workout: "kettlebell" }).args.workout_id, "w2");
  const f = b("log_food", { name: "Banana", meal: "snack", kcal: 105, protein: 1.3, saturates: 0.1 }); assert.equal(f.args.meal, "Snack"); assert.equal(f.args.n.sat, 0.1);
  assert.throws(() => b("log_food", { name: "Mystery" }), /calories/);
  assert.equal(b("delete_food", { entry: "f1" }).args.food_id, "f1");
  assert.equal(b("delete_workout_log", { entry: "s1" }).args.set_id, "s1");
});

test("MCP: get_status leaves out the catalogue; get_catalog returns it", async () => {
  const f = load();
  const { deviceKey, museKey } = (await http(f.systemApi, { method: "POST", path: "/register" })).body;
  await http(f.systemApi, { method: "POST", path: "/sync", headers: { authorization: "Bearer " + deviceKey }, body: { status: Object.assign({}, STATUS, { skills: [{ name: "Fitness" }], exercises: [{ id: "badminton", name: "Badminton" }], workouts: [] }) } });
  const st = await rpc(f.systemMcp, museKey, "tools/call", { name: "get_status", arguments: {} });
  assert.equal(st.body.result.structuredContent.exercises, undefined);
  const cat = await rpc(f.systemMcp, museKey, "tools/call", { name: "get_catalog", arguments: {} });
  assert.equal(cat.body.result.structuredContent.exercises[0].name, "Badminton");
  const lw = await rpc(f.systemMcp, museKey, "tools/call", { name: "log_workout", arguments: { exercise: "badminton", amount: 60 } });
  assert.equal(lw.body.result.isError, false);
  const k = await http(f.systemMcp, { method: "POST", path: "/", headers: { "x-api-key": museKey }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.equal(k.status, 200, "key accepted as X-API-Key header");
});

test("goals, custom exercises and settings: validation", () => {
  const ST = Object.assign({}, STATUS, { skills: [{ name: "Fitness" }, { name: "Logic" }, { name: "Self-Discipline" }],
    goals: [{ id: "w_bad", kind: "auto", period: "week", name: "Badminton 2 sessions" }, { id: "g3", kind: "manual", period: "month", name: "Review finances" }],
    exercises: [{ id: "badminton", name: "Badminton", unit: "minutes" }, { id: "x1", name: "Skipping", unit: "minutes", custom: true }] });
  const b = (t, a) => L.buildCommand(t, a, ST, today);
  assert.equal(b("add_goal", { name: "Meal prep Sundays", period: "week", target: 1, subcategory: "self-discipline" }).args.xp, 300);
  assert.throws(() => b("add_goal", { name: "x", period: "year" }), /week or month/);
  assert.deepEqual(b("edit_goal", { goal: "badminton", target: 3 }).args, { goal_id: "w_bad", target: 3 });
  assert.match(b("delete_goal", { goal: "badminton" }).summary, /Hide/);
  assert.equal(b("log_goal_progress", { goal: "finances" }).args.amount, 1);
  assert.throws(() => b("log_goal_progress", { goal: "badminton" }), /manual goal/);
  assert.equal(b("add_exercise", { name: "Rowing", unit: "minutes", xp_per_unit: 1.2, variants: { Easy: 1, Hard: 1.5 } }).args.variants.Hard, 1.5);
  assert.throws(() => b("add_exercise", { name: "Badminton", unit: "minutes", xp_per_unit: 1 }), /already/);
  assert.equal(b("delete_exercise", { exercise: "skipping" }).args.ex, "x1");
  assert.throws(() => b("delete_exercise", { exercise: "badminton" }), /custom exercise/);
  assert.deepEqual(b("update_settings", { pass_mark: 2, calorie_target: 2200, reminder_time: "20:30", swipe: "off", protein_goal: 140 }).args, { pass_mark: 2, calorie_target: 2200, protein_goal: 140, reminder_time: "20:30", swipe: "off" });
  assert.throws(() => b("update_settings", { pass_mark: 50 }), /Pass mark/);
  assert.throws(() => b("update_settings", {}), /which setting/);
});

test("a status from an earlier day shows today as not started", () => {
  const y = L.addDays(today, -1);
  const old = Object.assign({}, STATUS, { date: y, doneToday: 6, passMark: 6, stillNeeded: 0, tasks: STATUS.tasks.map(t => Object.assign({}, t, { done: true })), todos: [{ id: "d1", text: "Call the bank", due: y, overdue: false }], trackers: { water: { count: 8 } } });
  const f = L.freshenStatus(old, today);
  assert.equal(f.date, today); assert.equal(f.doneToday, 0); assert.equal(f.stillNeeded, 6); assert.ok(f.tasks.every(t => !t.done));
  assert.equal(f.todos[0].overdue, true); assert.equal(f.trackers.water.count, 0); assert.equal(f.yesterday.passed, true); assert.match(f.staleNote, /hasn't been opened/);
  assert.deepEqual(L.freshenStatus(STATUS, today), STATUS, "today's status is left alone");
  const now = Date.now(), em = (mins) => Object.assign({}, STATUS, { emergency: { name: "Hydration order", expiresAt: new Date(now + mins * 60000).toISOString(), minutesLeft: 999 } });
  assert.equal(L.freshenStatus(em(90), today, now).emergency.minutesLeft, 90, "time left recomputed");
  assert.equal(L.freshenStatus(em(-5), today, now).emergency, null, "expired emergency dropped");
  assert.ok(L.freshenStatus(Object.assign(em(120), { date: y }), today, now).emergency, "overnight emergency kept on a stale status");
});

test("undo, briefing and sync warning", () => {
  const ST = Object.assign({}, STATUS, { undoable: [{ id: "c9", change: 'Log 90 minutes of Badminton' }, { id: "c8", change: 'Add to-do "Buy milk"' }], briefing: { acceptedToday: false } });
  assert.equal(L.buildCommand("undo_change", {}, ST, today).args.change_id, "c9", "defaults to the last change");
  assert.equal(L.buildCommand("undo_change", { change: "milk" }, ST, today).args.change_id, "c8");
  assert.throws(() => L.buildCommand("undo_change", {}, STATUS, today), /nothing/);
  assert.ok(L.buildCommand("accept_briefing", {}, ST, today));
  assert.throws(() => L.buildCommand("accept_briefing", {}, Object.assign({}, ST, { briefing: { acceptedToday: true } }), today), /already/);
  const now = Date.now();
  assert.match(L.freshenStatus(STATUS, today, now, now - 3 * 3600e3).syncWarning, /3 hours/);
  assert.equal(L.freshenStatus(STATUS, today, now, now - 20 * 60e3).syncWarning, undefined);
  const withJob = Object.assign({}, STATUS, { sync: { job: { batteryUnrestricted: false, lastResult: "stopped by Android before finishing" } } });
  const w = L.freshenStatus(withJob, today, now, now - 5 * 3600e3).syncWarning; assert.match(w, /battery optimisation is still on/); assert.match(w, /stopped by Android/);
});

test("get_brief: small, worked out, and honest about freshness", () => {
  const now = Date.now(), y = L.addDays(today, -1);
  const st = Object.assign({}, STATUS, { passMark: 4, doneToday: 1, stillNeeded: 3, hp: 900, maxHp: 1000, daysLeftInWeek: 2, yesterday: { done: 5, passed: true },
    tasks: [{ id: "a", name: "Make your bed", done: true, difficulty: "easy" }, { id: "b", name: "Read 20 pages", done: false, difficulty: "medium" }, { id: "c", name: "Floss", done: false, difficulty: "easy", streak: 9 }],
    todos: [{ id: "1", text: "Call the bank", due: y }, { id: "2", text: "Post parcel", due: today }, { id: "3", text: "Book dentist", due: L.addDays(today, 2) }, { id: "4", text: "Someday", due: null }],
    goals: [{ name: "Badminton", period: "week", progress: 1, target: 2, met: false }, { name: "Done one", period: "week", progress: 2, target: 2, met: true }],
    quests: [{ id: "q", name: "Deep clean", steps: [{ i: 0, t: "Bin bags", done: true }, { i: 1, t: "Wardrobe", done: false }] }],
    boss: { name: "Sloth King", hpLeft: 1200 }, passStreak: 3,
    briefing: { date: "Friday 18 December", day: 40, quote: { text: "Start where you are.", author: "Arthur Ashe" }, acceptedToday: false, teaser: { name: "Connections", link: "https://www.nytimes.com/games/connections", skill: "Critical Thinking", done: false } } });
  const b = L.buildBrief(st, today, now, now - 10 * 60e3, { recent: [{ change: "Tick Floss", state: "done", queued_at: new Date(now - 3600e3).toISOString() }, { change: "Old", state: "done", queued_at: new Date(now - 30 * 3600e3).toISOString() }], pending: ["Add to-do"] });
  assert.deepEqual(b.overnight, [{ change: "Tick Floss", applied: true }]); assert.equal(b.waitingForPhone, 1); assert.equal(b.teaser.name, "Connections");
  assert.ok(b.lines.some(l => /Sloth King · 1200 HP/.test(l))); assert.ok(b.lines.some(l => /Pass streak 3 days/.test(l))); assert.ok(b.lines.some(l => /Brainteaser: Connections/.test(l))); assert.equal(b.sync.prominent, false);
  assert.equal(b.ready, true); assert.equal(b.minutesOld, 10); assert.deepEqual(b.quickWins, ["Floss", "Read 20 pages"]);
  assert.deepEqual(b.todos.overdue.map(t => t.text), ["Call the bank"]); assert.deepEqual(b.todos.today, ["Post parcel"]); assert.equal(b.todos.next3Days[0].text, "Book dentist");
  assert.deepEqual(b.goalsBehind.map(g => g.name + g.daysLeft), ["Badminton2"]); assert.equal(b.quest.nextStep, "Wardrobe"); assert.equal(b.quote.author, "Arthur Ashe");
  assert.ok(b.lines.some(l => /3 more quests/.test(l))); assert.ok(JSON.stringify(b).length < 3000, "brief stays small");
  const stale = L.buildBrief(Object.assign({}, st, { date: y }), today, now, now - 9 * 3600e3);
  assert.equal(stale.today.done, 0); assert.equal(stale.today.stillNeeded, 4); assert.ok(stale.sync.warning); assert.equal(stale.sync.minutesOld, 540); assert.equal(stale.sync.prominent, false);
  assert.equal(L.buildBrief(null, today).ready, false);
});

test("Healthy eating: never ticked directly, only by finishing the food diary with his yes", () => {
  const y = L.addDays(today, -1);
  const st = Object.assign({}, STATUS, { tasks: [...STATUS.tasks, { id: "food", name: "Healthy eating", done: false, tickedBy: "finish_food_diary" }],
    foodToday: { date: today, kcal: 1800, target: 2400, underTarget: true, items: 4, mealsLogged: ["Breakfast", "Lunch", "Dinner"], diaryFinished: false },
    foodYesterday: { date: y, kcal: 0, target: 2400, underTarget: true, items: 0, mealsLogged: [], diaryFinished: false } });
  assert.throws(() => L.buildCommand("tick_quest", { quest: "Healthy eating" }, st, today), /never ticked directly/);
  const c = L.buildCommand("finish_food_diary", {}, st, today);
  assert.equal(c.args.date, today); assert.match(c.summary, /1800 of 2400 kcal.*will be ticked/);
  assert.throws(() => L.buildCommand("finish_food_diary", { date: y }, st, today), /Nothing is logged/);
  assert.throws(() => L.buildCommand("finish_food_diary", { date: L.addDays(today, -2) }, st, today), /previous 1 days/);
  const over = Object.assign({}, st, { foodToday: Object.assign({}, st.foodToday, { kcal: 2600, underTarget: false }) });
  assert.match(L.buildCommand("finish_food_diary", {}, over, today).summary, /won't be ticked/);
  const fresh = L.freshenStatus(Object.assign({}, st, { date: y }), today, Date.now(), Date.now() - 3600e3);
  assert.equal(fresh.foodYesterday.kcal, 1800); assert.equal(fresh.foodToday, null);
});

/* The System's cloud link: pure logic (keys, dates, turning a request into a queued command).
   No Firebase here, so it can be tested on its own. */
const crypto = require("node:crypto");

const PREFIX = "sys_";
const newKey = () => PREFIX + crypto.randomBytes(32).toString("base64url");
const looksLikeKey = k => typeof k === "string" && /^sys_[A-Za-z0-9_-]{40,60}$/.test(k);
const hashKey = k => crypto.createHash("sha256").update(String(k)).digest("hex");
/* "Authorization: Bearer sys_…", or in the path (/k/sys_…) for clients that can only be given an address. */
function keyFromRequest(headers, path, query) {
  const hs = headers || {}, clean = v => String(v || "").trim().replace(/^["']+|["']+$/g, "");
  const auth = clean(hs.authorization || hs.Authorization), m = auth.match(/^(?:Bearer|Token|Key|Api-Key|ApiKey)\s+(.+)$/i);
  const found = [m ? clean(m[1]) : auth];
  for (const n of ["x-api-key", "api-key", "apikey", "x-api-token", "x-auth-token", "x-access-token", "x-key", "key", "token"]) found.push(clean(hs[n]));
  if (/^Basic\s+/i.test(auth)) { try { const d = Buffer.from(auth.slice(6).trim(), "base64").toString(); found.push(...d.split(":").map(clean)); } catch (e) {} }
  const q = query || {};
  for (const n of ["key", "api_key", "apikey", "apiKey", "token", "access_token", "auth"]) found.push(clean(Array.isArray(q[n]) ? q[n][0] : q[n]));
  for (const k of found) if (looksLikeKey(k)) return k;
  const p = String(path || "").match(/\/k\/(sys_[A-Za-z0-9_-]+)/); return p && looksLikeKey(p[1]) ? p[1] : "";
}

/* Dates are UK days, as in the app. */
function londonToday(now = new Date()) {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const g = t => p.find(x => x.type === t).value; return `${g("year")}-${g("month")}-${g("day")}`;
}
function addDays(d, n) { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }
const isDate = s => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + "T12:00:00Z"));

class UserError extends Error {}
const fail = m => { throw new UserError(m); };
const clean = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const norm = s => clean(s, 200).toLowerCase().replace(/[^a-z0-9 ]+/g, "").replace(/\s+/g, " ").trim();

/* Finds one entry by id or by name: exact, then starts-with, then contains. */
function pick(list, query, what, nameOf) {
  const q = clean(query, 200); if (!q) fail(`Say which ${what}.`);
  if (!list.length) fail(`There are no ${what}s in The System right now.`);
  const byId = list.find(x => x.id === q); if (byId) return byId;
  const n = norm(q), names = list.map(x => [x, norm(nameOf(x))]);
  for (const test of [v => v === n, v => v.startsWith(n), v => v.includes(n), v => n.split(" ").every(w => v.includes(w))]) {
    const hits = names.filter(([, v]) => test(v)).map(([x]) => x);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) fail(`"${q}" matches more than one ${what}: ${hits.slice(0, 6).map(x => `"${nameOf(x)}"`).join(", ")}. Use the exact name.`);
  }
  fail(`No ${what} called "${q}". The ${what}s are: ${list.slice(0, 25).map(x => `"${nameOf(x)}"`).join(", ")}.`);
}

const TRACKERS = { water: { unit: "cups", max: 20 }, teeth: { unit: "times", max: 4 }, stairs: { unit: "flights", max: 200 }, steps: { unit: "steps", max: 100000 } };
const DIFFS = ["easy", "medium", "hard"];
const TYPES = ["tick_quest", "untick_quest", "add_todo", "complete_todo", "log_tracker", "complete_quest_step", "add_daily_quest"];

/* Checks a request against the latest status the app sent, and returns the command to queue plus a plain summary.
   The app applies it; nothing here changes the app's data directly. */
function buildCommand(type, a, status, today) {
  a = a || {}; const st = status || {};
  const tasks = st.tasks || [], todos = st.todos || [], quests = st.quests || [];
  const dateArg = (min) => { const d = a.date ? clean(a.date, 10) : today; if (!isDate(d)) fail("Dates look like 2026-12-17."); if (d > today) fail("That date is in the future."); if (d < addDays(today, -min)) fail(`Only today and the previous ${min} days can be changed.`); return d; };
  switch (type) {
    case "tick_quest": { const t = pick(tasks, a.quest, "daily quest", x => x.name); const date = dateArg(2);
      if (date === today && t.done) fail(`"${t.name}" is already done today.`);
      return { args: { task_id: t.id, date }, summary: `Tick "${t.name}"${date === today ? "" : " for " + date}` }; }
    case "untick_quest": { const t = pick(tasks, a.quest, "daily quest", x => x.name); if (!t.done) fail(`"${t.name}" isn't ticked today.`);
      return { args: { task_id: t.id }, summary: `Untick "${t.name}"` }; }
    case "add_todo": { const text = clean(a.text, 140); if (!text) fail("Give the to-do some text.");
      const diff = a.difficulty ? clean(a.difficulty, 10).toLowerCase() : "medium"; if (!DIFFS.includes(diff)) fail("Difficulty is easy, medium or hard.");
      let due = null; if (a.due) { due = clean(a.due, 10); if (!isDate(due)) fail("Due dates look like 2026-12-17."); }
      return { args: { text, difficulty: diff, due, subcategory: a.subcategory ? clean(a.subcategory, 40) : null }, summary: `Add to-do "${text}"${due ? " due " + due : ""}` }; }
    case "complete_todo": { const t = pick(todos, a.todo, "to-do", x => x.text); return { args: { todo_id: t.id }, summary: `Complete to-do "${t.text}"` }; }
    case "log_tracker": { const k = clean(a.tracker, 10).toLowerCase(); const T = TRACKERS[k]; if (!T) fail("Tracker is water, teeth, stairs or steps.");
      const n = Number(a.amount); if (!Number.isInteger(n) || n === 0 || Math.abs(n) > T.max) fail(`Amount is a whole number of ${T.unit}, not 0, at most ${T.max}. Use a negative number to take some off.`);
      const date = dateArg(1); return { args: { tracker: k, amount: n, date }, summary: `${n > 0 ? "Add" : "Remove"} ${Math.abs(n)} ${T.unit} ${n > 0 ? "to" : "from"} ${k}${date === today ? "" : " for " + date}` }; }
    case "complete_quest_step": { const q = pick(quests, a.quest, "quest", x => x.name); const steps = q.steps || [];
      let s; const num = Number(a.step);
      if (Number.isInteger(num) && num >= 1 && num <= steps.length) s = steps[num - 1];
      else s = pick(steps.map((x, i) => Object.assign({ id: "step" + (i + 1) }, x)), a.step, "step", x => x.t);
      if (s.done) fail(`That step of "${q.name}" is already done.`);
      return { args: { quest_id: q.id, step_index: s.i }, summary: `Complete step "${s.t}" of "${q.name}"` }; }
    case "add_daily_quest": { const name = clean(a.name, 80); if (!name) fail("Give the daily quest a name.");
      if (tasks.some(t => norm(t.name) === norm(name))) fail(`There's already a daily quest called "${name}".`);
      const diff = a.difficulty ? clean(a.difficulty, 10).toLowerCase() : "medium"; if (!DIFFS.includes(diff)) fail("Difficulty is easy, medium or hard.");
      return { args: { name, difficulty: diff, subcategory: a.subcategory ? clean(a.subcategory, 40) : null }, summary: `Add daily quest "${name}"` }; }
  }
  fail("Unknown action.");
}

/* How fresh the app's last report is, in words. */
function freshness(statusAt, now = Date.now()) {
  if (!statusAt) return "The System hasn't sent anything yet. Open the app on the phone once.";
  const m = Math.round((now - statusAt) / 60000);
  if (m < 2) return "Live: the app is open now.";
  if (m < 60) return `As of ${m} minutes ago.`;
  const h = Math.round(m / 60); return h < 48 ? `As of ${h} hours ago; the app hasn't been opened since.` : `As of ${Math.round(h / 24)} days ago; the app hasn't been opened since.`;
}
const QUEUED_NOTE = "Queued. The System applies it within a minute if the app is open, otherwise as soon as Dube opens it; ticks still count for the day they were meant for.";

module.exports = { newKey, looksLikeKey, hashKey, keyFromRequest, londonToday, addDays, isDate, UserError, buildCommand, freshness, pick, TYPES, TRACKERS, QUEUED_NOTE };

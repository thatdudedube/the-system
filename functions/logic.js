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
const TYPES = ["tick_quest", "untick_quest", "add_todo", "complete_todo", "log_tracker", "complete_quest_step", "add_daily_quest",
  "edit_daily_quest", "delete_daily_quest", "edit_todo", "delete_todo", "add_quest", "log_workout", "delete_workout_log",
  "add_saved_workout", "delete_saved_workout", "log_food", "delete_food",
  "add_goal", "edit_goal", "delete_goal", "log_goal_progress", "add_exercise", "delete_exercise", "update_settings",
  "undo_change", "accept_briefing", "finish_food_diary"];
const UNITS = ["reps", "seconds", "minutes", "km", "metres"];
const MEALS = ["Breakfast", "Lunch", "Dinner", "Snack"];
const NUTS = { kcal: 5000, protein: 300, carbs: 600, fat: 300, fibre: 150, sugar: 400, saturates: 150, salt: 50 };

/* Checks a request against the latest status the app sent, and returns the command to queue plus a plain summary.
   The app applies it; nothing here changes the app's data directly. */
function buildCommand(type, a, status, today) {
  a = a || {}; const st = status || {};
  const tasks = st.tasks || [], todos = st.todos || [], quests = st.quests || [];
  const skills = (st.skills || []).map(x => x.name);
  const subOf = (v, dflt) => { if (v == null || v === "") return dflt;
    if (!skills.length) return clean(v, 40);
    return pick(skills.map(n => ({ id: n, n })), v, "skill", x => x.n).n; };
  const secOf = (v, primary) => { if (v == null) return null; const arr = Array.isArray(v) ? v : String(v).split(",");
    const out = []; for (const x of arr.slice(0, 6)) { const n = subOf(x, null); if (n && n !== primary && !out.includes(n)) out.push(n); } return out.slice(0, 3); };
  const diffOf = (v, dflt) => { if (v == null || v === "") return dflt; const d = clean(v, 10).toLowerCase(); if (!DIFFS.includes(d)) fail("Difficulty is easy, medium or hard."); return d; };
  const goals = st.goals || [];
  const exercises = st.exercises || [], workouts = st.workouts || [], sets = st.recentSets || [], food = st.food || [];
  const dateArg = (min) => { const d = a.date ? clean(a.date, 10) : today; if (!isDate(d)) fail("Dates look like 2026-12-17."); if (d > today) fail("That date is in the future."); if (d < addDays(today, -min)) fail(`Only today and the previous ${min} days can be changed.`); return d; };
  switch (type) {
    case "tick_quest": { const t = pick(tasks, a.quest, "daily quest", x => x.name); const date = dateArg(2);
      if (t.tickedBy === "finish_food_diary" || /^healthy eating$/i.test(t.name || "")) fail(`"${t.name}" is never ticked directly. Ask Dube whether he has logged everything he ate; if he says yes, use finish_food_diary.`);
      if (date === today && t.done) fail(`"${t.name}" is already done today.`);
      return { args: { task_id: t.id, date }, summary: `Tick "${t.name}"${date === today ? "" : " for " + date}` }; }
    case "untick_quest": { const t = pick(tasks, a.quest, "daily quest", x => x.name); if (!t.done) fail(`"${t.name}" isn't ticked today.`);
      return { args: { task_id: t.id }, summary: `Untick "${t.name}"` }; }
    case "add_todo": { const text = clean(a.text, 140); if (!text) fail("Give the to-do some text.");
      const diff = diffOf(a.difficulty, "medium"), sub = subOf(a.subcategory, "Self-Discipline");
      let due = null; if (a.due) { due = clean(a.due, 10); if (!isDate(due)) fail("Due dates look like 2026-12-17."); }
      return { args: { text, difficulty: diff, due, subcategory: sub }, summary: `Add to-do "${text}" (${diff}, ${sub})${due ? " due " + due : ""}` }; }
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
      const diff = diffOf(a.difficulty, "medium"), sub = subOf(a.subcategory, "Self-Discipline");
      return { args: { name, difficulty: diff, subcategory: sub, secondary: secOf(a.secondary, sub) || [], essential: !!a.essential },
        summary: `Add daily quest "${name}" (${diff}, ${sub})` }; }
    case "edit_daily_quest": { const t = pick(tasks, a.quest, "daily quest", x => x.name); const ch = {};
      if (a.name != null) { const n = clean(a.name, 80); if (!n) fail("The new name is empty."); if (tasks.some(x => x.id !== t.id && norm(x.name) === norm(n))) fail(`There's already a daily quest called "${n}".`); ch.name = n; }
      if (a.difficulty != null) ch.difficulty = diffOf(a.difficulty);
      if (a.subcategory != null) ch.subcategory = subOf(a.subcategory);
      if (a.secondary != null) ch.secondary = secOf(a.secondary, ch.subcategory || t.primary);
      if (a.essential != null) ch.essential = !!a.essential;
      if (!Object.keys(ch).length) fail("Say what to change: name, difficulty, subcategory, secondary or essential.");
      return { args: Object.assign({ task_id: t.id }, ch), summary: `Edit daily quest "${t.name}": ${Object.keys(ch).join(", ")}` }; }
    case "delete_daily_quest": { const t = pick(tasks, a.quest, "daily quest", x => x.name);
      return { args: { task_id: t.id }, summary: `Delete daily quest "${t.name}"` }; }
    case "edit_todo": { const t = pick(todos, a.todo, "to-do", x => x.text); const ch = {};
      if (a.text != null) { const n = clean(a.text, 140); if (!n) fail("The new text is empty."); ch.text = n; }
      if (a.due != null) { const d = clean(a.due, 10); if (d === "" || /^none$/i.test(d)) ch.due = null; else if (!isDate(d)) fail("Due dates look like 2026-12-17, or 'none' to clear."); else ch.due = d; }
      if (a.difficulty != null) ch.difficulty = diffOf(a.difficulty);
      if (a.subcategory != null) ch.subcategory = subOf(a.subcategory);
      if (!Object.keys(ch).length) fail("Say what to change: text, due, difficulty or subcategory.");
      return { args: Object.assign({ todo_id: t.id }, ch), summary: `Edit to-do "${t.text}": ${Object.keys(ch).join(", ")}` }; }
    case "delete_todo": { const t = pick(todos, a.todo, "to-do", x => x.text); return { args: { todo_id: t.id }, summary: `Delete to-do "${t.text}"` }; }
    case "add_quest": { const name = clean(a.name, 100); if (!name) fail("Give the quest a name.");
      const steps = (Array.isArray(a.steps) ? a.steps : String(a.steps || "").split("\n")).map(x => clean(x, 160)).filter(Boolean).slice(0, 40);
      if (!steps.length) fail("A quest needs at least one step.");
      const sub = subOf(a.subcategory, "Self-Discipline"); const bonus = Math.max(0, Math.min(10000, Math.round(Number(a.bonus_xp) || 0)));
      return { args: { name, steps, subcategory: sub, main: !!a.main, bonus }, summary: `Add quest "${name}" (${steps.length} steps, ${sub})` }; }
    case "log_workout": { const ex = pick(exercises, a.exercise, "exercise", x => x.name);
      const vs = ex.variants || []; let variant = vs[0] || "";
      if (a.variant != null && a.variant !== "" && vs.length) variant = pick(vs.map(v => ({ id: v, v })), a.variant, `${ex.name} option`, x => x.v).v;
      const amt = Number(a.amount); if (!(amt > 0) || amt > 100000) fail(`Amount is a positive number of ${ex.unit}.`);
      const date = dateArg(2);
      return { args: { ex: ex.id, variant, amount: Math.round(amt * 100) / 100, date }, summary: `Log ${amt} ${ex.unit} of ${ex.name}${variant ? " (" + variant + ")" : ""}${date === today ? "" : " for " + date}` }; }
    case "delete_workout_log": { const x = pick(sets, a.entry, "logged set", y => `${y.exercise} ${y.amount} ${y.date}`);
      return { args: { set_id: x.id }, summary: `Delete logged ${x.exercise} (${x.amount} ${x.unit || ""}, ${x.date})` }; }
    case "add_saved_workout": { const name = clean(a.name, 80); if (!name) fail("Give the workout a name.");
      if (workouts.some(w => norm(w.name) === norm(name))) fail(`There's already a saved workout called "${name}".`);
      const items = (Array.isArray(a.items) ? a.items : []).slice(0, 20).map((it, i) => { it = it || {};
        const ex = pick(exercises, it.exercise, "exercise", x => x.name); const vs = ex.variants || []; let variant = vs[0] || "";
        if (it.variant != null && it.variant !== "" && vs.length) variant = pick(vs.map(v => ({ id: v, v })), it.variant, `${ex.name} option`, x => x.v).v;
        const amt = Number(it.amount); if (!(amt > 0) || amt > 100000) fail(`Item ${i + 1}: amount is a positive number of ${ex.unit}.`);
        return { ex: ex.id, variant, amt }; });
      if (!items.length) fail("A workout needs at least one exercise.");
      const rounds = Math.max(1, Math.min(20, Math.round(Number(a.rounds) || 1)));
      return { args: { name, rounds, items, description: clean(a.description, 600) }, summary: `Save workout "${name}" (${items.length} exercises × ${rounds})` }; }
    case "delete_saved_workout": { const w = pick(workouts, a.workout, "saved workout", x => x.name);
      return { args: { workout_id: w.id }, summary: `Delete saved workout "${w.name}"` }; }
    case "log_food": { const name = clean(a.name, 120); if (!name) fail("Say what the food was.");
      const meal = a.meal ? pick(MEALS.map(m => ({ id: m, m })), a.meal, "meal", x => x.m).m : null;
      const qty = a.quantity == null ? 1 : Number(a.quantity); if (!(qty > 0) || qty > 50) fail("Quantity is how many portions, e.g. 1 or 1.5.");
      const n = {}; for (const [k, max] of Object.entries(NUTS)) { if (a[k] == null || a[k] === "") continue; const v = Number(a[k]); if (!(v >= 0) || v > max) fail(`${k} must be between 0 and ${max} per portion.`); n[k === "saturates" ? "sat" : k] = v; }
      if (n.kcal == null) fail("Give the calories (kcal) per portion. Estimate if needed.");
      const date = dateArg(1);
      return { args: { name, meal, qty: Math.round(qty * 100) / 100, n, date }, summary: `Log ${qty === 1 ? "" : qty + " × "}${name}${meal ? " for " + meal.toLowerCase() : ""} (${Math.round(n.kcal * qty)} kcal)${date === today ? "" : " on " + date}` }; }
    case "add_goal": { const name = clean(a.name, 80); if (!name) fail("Give the goal a name.");
      const period = clean(a.period, 6).toLowerCase(); if (!["week", "month"].includes(period)) fail("Period is week or month.");
      if (goals.some(g => g.period === period && norm(g.name) === norm(name))) fail(`There's already a ${period}ly goal called "${name}".`);
      const target = Math.round(Number(a.target) || 1); if (target < 1 || target > 1000) fail("Target is a whole number from 1 to 1000.");
      const xp = a.xp == null ? (period === "week" ? 300 : 1000) : Math.round(Number(a.xp)); if (!(xp >= 0) || xp > 20000) fail("XP is 0 to 20000.");
      const sub = subOf(a.subcategory, "Self-Discipline");
      return { args: { name, period, target, xp, subcategory: sub, secondary: secOf(a.secondary, sub) || [] }, summary: `Add ${period}ly goal "${name}" (target ${target}, ${xp} XP)` }; }
    case "edit_goal": { const g = pick(goals, a.goal, "goal", x => x.name); const ch = {};
      if (a.name != null) { const n = clean(a.name, 80); if (!n) fail("The new name is empty."); ch.name = n; }
      if (a.target != null) { const t = Math.round(Number(a.target)); if (!(t >= 1) || t > 100000) fail("Target must be at least 1."); ch.target = t; }
      if (a.xp != null) { const x = Math.round(Number(a.xp)); if (!(x >= 0) || x > 20000) fail("XP is 0 to 20000."); ch.xp = x; }
      if (a.subcategory != null) ch.subcategory = subOf(a.subcategory);
      if (a.secondary != null) ch.secondary = secOf(a.secondary, ch.subcategory || g.subcategory);
      if (a.hidden != null) ch.hidden = !!a.hidden;
      if (!Object.keys(ch).length) fail("Say what to change: name, target, xp, subcategory, secondary or hidden.");
      return { args: Object.assign({ goal_id: g.id }, ch), summary: `Edit goal "${g.name}": ${Object.keys(ch).join(", ")}` }; }
    case "delete_goal": { const g = pick(goals, a.goal, "goal", x => x.name);
      return { args: { goal_id: g.id }, summary: g.kind === "auto" ? `Hide built-in goal "${g.name}" (it can be shown again)` : `Delete goal "${g.name}"` }; }
    case "log_goal_progress": { const g = pick(goals.filter(x => x.kind === "manual"), a.goal, "manual goal", x => x.name);
      const n = Math.round(Number(a.amount == null ? 1 : a.amount)); if (!n || Math.abs(n) > 1000) fail("Amount is a whole number, e.g. 1, or -1 to undo.");
      return { args: { goal_id: g.id, amount: n }, summary: `${n > 0 ? "Add" : "Remove"} ${Math.abs(n)} on "${g.name}"` }; }
    case "add_exercise": { const name = clean(a.name, 60); if (!name) fail("Give the exercise a name.");
      if (exercises.some(e => norm(e.name) === norm(name))) fail(`"${name}" is already in the Train list.`);
      const unit = clean(a.unit, 10).toLowerCase(); if (!UNITS.includes(unit)) fail("Unit is one of: " + UNITS.join(", ") + ".");
      const xpu = Number(a.xp_per_unit); if (!(xpu > 0) || xpu > 100) fail("xp_per_unit is above 0 (guide: push-up rep 0.3, plank second 0.15, badminton minute 1.5, run km 30).");
      const sub = subOf(a.subcategory, "Fitness"); let variants = { Standard: 1 };
      if (a.variants && typeof a.variants === "object" && !Array.isArray(a.variants)) { variants = {}; for (const [k, v] of Object.entries(a.variants).slice(0, 12)) { const kk = clean(k, 40), vv = Number(v); if (kk && vv > 0 && vv <= 5) variants[kk] = Math.round(vv * 100) / 100; } if (!Object.keys(variants).length) variants = { Standard: 1 }; }
      return { args: { name, unit, xp: Math.round(xpu * 1000) / 1000, subcategory: sub, secondary: secOf(a.secondary, sub) || [], variants }, summary: `Add exercise "${name}" (${unit}, ${xpu} XP each)` }; }
    case "delete_exercise": { const e = pick(exercises.filter(x => x.custom), a.exercise, "custom exercise", x => x.name);
      return { args: { ex: e.id }, summary: `Delete custom exercise "${e.name}" (logged history kept)` }; }
    case "update_settings": { const ch = {}, S = st.settings || {};
      if (a.pass_mark != null) { const n = Math.round(Number(a.pass_mark)); if (!(n >= 1) || n > Math.max(1, tasks.length)) fail(`Pass mark is 1 to ${tasks.length} (the number of daily quests).`); ch.pass_mark = n; }
      if (a.calorie_target != null) { const n = Math.round(Number(a.calorie_target)); if (!(n >= 1000) || n > 6000) fail("Calorie target is 1000 to 6000."); ch.calorie_target = n; }
      const NG = { protein: 400, carbs: 800, fat: 300, fibre: 150, sugar: 400, saturates: 150, salt: 20 };
      for (const [k, max] of Object.entries(NG)) { const key = k + "_goal"; if (a[key] == null) continue; const v = Number(a[key]); if (!(v >= 0) || v > max) fail(`${key} is 0 to ${max} g.`); ch[key] = v; }
      if (a.reminder_on != null) ch.reminder_on = !!a.reminder_on;
      if (a.reminder_time != null) { const t = clean(a.reminder_time, 5); if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) fail("Reminder time looks like 21:00."); ch.reminder_time = t; }
      if (a.daily_briefing != null) ch.daily_briefing = !!a.daily_briefing;
      if (a.simple_mode != null) ch.simple_mode = !!a.simple_mode;
      if (a.swipe != null) { const v = clean(a.swipe, 10).toLowerCase(); const m = { page: "rtl", rtl: "rtl", reversed: "ltr", ltr: "ltr", off: "off" }[v]; if (!m) fail("Swipe is page, reversed or off."); ch.swipe = m; }
      if (a.hunter_name != null) { const n = clean(a.hunter_name, 30); if (!n) fail("Name is empty."); ch.hunter_name = n; }
      if (!Object.keys(ch).length) fail("Say which setting to change.");
      return { args: ch, summary: "Change settings: " + Object.entries(ch).map(([k, v]) => `${k} → ${v}`).join(", ") }; }
    case "undo_change": { const list = st.undoable || []; if (!list.length) fail("There's nothing of yours that can be undone right now (or the app hasn't synced since).");
      const q = clean(a.change == null ? "last" : a.change, 200); const u = /^(last|latest|previous)$/i.test(q) ? list[0] : pick(list, q, "change", x => x.change);
      return { args: { change_id: u.id }, summary: `Undo "${u.change}"` }; }
    case "finish_food_diary": { const date = dateArg(1); const f = date === today ? st.foodToday : st.foodYesterday;
      if (f && f.date === date && !f.items) fail(`Nothing is logged in the food diary for ${date} yet.`);
      const fit = f && f.date === date ? ` (${f.kcal} of ${f.target} kcal so far — ${f.underTarget ? "under target, so Healthy eating will be ticked" : "over target, so Healthy eating won't be ticked"})` : "";
      return { args: { date }, summary: `Finish the food diary for ${date === today ? "today" : date}${fit}` }; }
    case "accept_briefing": { if (st.briefing && st.briefing.acceptedToday && st.date === today) fail("Today's briefing has already been accepted.");
      return { args: {}, summary: "Accept today's briefing" }; }
    case "delete_food": { const x = pick(food, a.entry, "food entry", y => `${y.name} ${y.meal} ${y.date}`);
      return { args: { food_id: x.id, date: x.date }, summary: `Remove ${x.name} (${x.meal}, ${x.date}) from the food diary` }; }
  }
  fail("Unknown action.");
}

/* If the app last reported on an earlier day, show today as it really starts: no quests done yet, the full pass mark
   still needed, to-do lateness and yesterday's result worked out for today. Everything else (to-dos, goals, quests) is unchanged. */
function freshenStatus(st, today, now = Date.now(), statusAt = 0) {
  if (!st) return st;
  const o = JSON.parse(JSON.stringify(st)), was = st.date;
  /* Background sync health: the phone should report about every 30 minutes. */
  if (statusAt && now - statusAt > 2 * 3600e3) { const h = Math.round((now - statusAt) / 3600e3);
    const j = o.sync && o.sync.job, why = [];
    if (j) { if (j.batteryUnrestricted === false) why.push("battery optimisation is still on for The System (Settings → Apps → The System → Battery → Unrestricted, and add it to Never sleeping apps)");
      if (j.lastResult && !/^ok/.test(j.lastResult)) why.push("the last background attempt said: " + j.lastResult); }
    o.syncWarning = `The System hasn't synced for about ${h} hour${h === 1 ? "" : "s"}. ` + (why.length ? "Likely cause: " + why.join("; ") + ". " : "The phone may be off or offline, or Android is holding back the background sync. ") +
      "Queued changes apply once it syncs; nothing is lost. In The System, Settings → Muse connection → Test background sync shows what's happening."; }
  /* An emergency stays visible until it really expires (it can run past midnight); time left is worked out now. */
  if (o.emergency) { const exp = Date.parse(o.emergency.expiresAt || ""); if (!(exp > now)) o.emergency = null; else o.emergency.minutesLeft = Math.round((exp - now) / 60000); }
  if (!was || was >= today) return o;
  const doneThen = st.doneToday || (st.tasks || []).filter(t => t.done).length;
  o.yesterday = was === addDays(today, -1) ? { done: doneThen, passed: doneThen >= (st.passMark || 0), note: "As of the last time the app synced." } : { note: "The app hasn't synced since " + was + "." };
  (o.tasks || []).forEach(t => { t.done = false; delete t.progress; });
  o.doneToday = 0; o.stillNeeded = o.passMark; o.restDay = false; o.foodYesterday = was === addDays(today, -1) ? (st.foodToday || null) : null; o.foodToday = null;
  (o.todos || []).forEach(t => { t.overdue = !!(t.due && t.due < today); });
  if (o.trackers) Object.values(o.trackers).forEach(x => { x.count = 0; });
  o.date = today; o.lastSyncedDay = was;
  o.staleNote = "The app hasn't been opened or synced yet today, so today's quests show as not started. HP and streaks are as of " + was + ".";
  if (typeof o.text === "string") o.text = "(Last synced " + was + ")\n" + o.text;
  return o;
}

/* The morning brief, worked out here so Muse only has to show it: small, exact, and the same every time. */
function buildBrief(raw, today, now = Date.now(), statusAt = 0, extra = {}) {
  const st = freshenStatus(raw, today, now, statusAt);
  if (!st) return { ready: false, note: "The System hasn't sent any data yet. Open it once on the phone." };
  const ageMin = statusAt ? Math.round((now - statusAt) / 60000) : null;
  const tasks = st.tasks || [], open = tasks.filter(t => !t.done), todos = st.todos || [];
  const D = { easy: 0, medium: 1, hard: 2 };
  const quickWins = open.slice().sort((a, b) => (D[a.difficulty] ?? 1) - (D[b.difficulty] ?? 1) || (b.streak || 0) - (a.streak || 0)).slice(0, 3).map(t => t.name);
  const soon = addDays(today, 3);
  const overdue = todos.filter(t => t.due && t.due < today).map(t => ({ text: t.text, due: t.due }));
  const dueToday = todos.filter(t => t.due === today).map(t => t.text);
  const dueSoon = todos.filter(t => t.due && t.due > today && t.due <= soon).map(t => ({ text: t.text, due: t.due }));
  const [y, m] = today.split("-").map(Number), monthLeft = new Date(Date.UTC(y, m, 0)).getUTCDate() - Number(today.slice(8, 10)) + 1;
  const goals = (st.goals || []).filter(g => !g.hidden && !g.met && g.progress < g.target)
    .map(g => ({ name: g.name, period: g.period, progress: g.progress, target: g.target, daysLeft: g.period === "week" ? (st.daysLeftInWeek ?? null) : monthLeft }))
    .sort((a, b) => (a.daysLeft ?? 99) - (b.daysLeft ?? 99)).slice(0, 4);
  const q = (st.quests || []).find(x => (x.steps || []).some(s => !s.done)), step = q ? q.steps.find(s => !s.done) : null;
  const b = st.briefing || {};
  const out = {
    ready: true,
    asOf: statusAt ? new Date(statusAt).toISOString() : null, minutesOld: ageMin,
    header: { date: b.date || today, day: b.day ?? null },
    quote: b.quote || null,
    today: { passMark: st.passMark, done: st.doneToday, stillNeeded: st.stillNeeded, restDay: !!st.restDay, hp: st.hp, maxHp: st.maxHp, passStreak: st.passStreak || 0, level: st.level, rank: st.rank },
    yesterday: st.yesterday || null,
    quickWins, todos: { overdue, today: dueToday, next3Days: dueSoon },
    goalsBehind: goals,
    quest: q ? { name: q.name, nextStep: step.t, stepsLeft: q.steps.filter(s => !s.done).length } : null,
    emergency: st.emergency || null,
    boss: st.boss ? { name: st.boss.name, hpLeft: st.boss.hpLeft } : null,
    teaser: b.teaser ? { name: b.teaser.name, link: b.teaser.link, skill: b.teaser.skill, done: !!b.teaser.done } : null,
    overnight: (extra.recent || []).filter(c => Date.parse(c.queued_at) >= now - 18 * 3600e3 && c.state !== "failed").slice(0, 3).map(c => ({ change: c.change, applied: c.state === "done" })),
    waitingForPhone: (extra.pending || []).length,
    briefingAccepted: !!b.acceptedToday, xpForAccepting: b.xpForAccepting ?? null,
    sync: { minutesOld: ageMin, warning: st.syncWarning || null, prominent: ageMin != null && ageMin >= 720 }
  };
  const L = [];
  if (out.header.day != null) L.push(`${out.header.date} · Day ${out.header.day}`);
  L.push(out.today.restDay ? "Rest day: no pass mark today." : `${out.today.stillNeeded ? out.today.stillNeeded + " more quest" + (out.today.stillNeeded === 1 ? "" : "s") + " to clear the pass mark (" + out.today.done + "/" + out.today.passMark + ")" : "Pass mark cleared (" + out.today.done + "/" + out.today.passMark + ")"} · HP ${out.today.hp}/${out.today.maxHp}`);
  if (out.yesterday && out.yesterday.passed != null) L.push(`Yesterday: ${out.yesterday.passed ? "passed" : "missed"} (${out.yesterday.done} done)`);
  if (quickWins.length && out.today.stillNeeded) L.push("Quickest wins: " + quickWins.join(", "));
  if (overdue.length) L.push("Overdue: " + overdue.map(t => t.text).join("; "));
  if (dueToday.length) L.push("Due today: " + dueToday.join("; "));
  if (dueSoon.length) L.push("Next 3 days: " + dueSoon.map(t => `${t.text} (${t.due.slice(8, 10)}/${t.due.slice(5, 7)})`).join("; "));
  for (const g of goals) L.push(`${g.name}: ${g.progress}/${g.target}${g.daysLeft != null ? " · " + g.daysLeft + " day" + (g.daysLeft === 1 ? "" : "s") + " left" : ""}`);
  if (out.boss) L.push(`Weekly boss ${out.boss.name} · ${out.boss.hpLeft} HP left`);
  if (out.today.passStreak) L.push(`Pass streak ${out.today.passStreak} day${out.today.passStreak === 1 ? "" : "s"} · don't break it`);
  if (out.quest) L.push(`Quest — ${out.quest.name}: next, ${out.quest.nextStep}`);
  if (out.teaser && !out.teaser.done) L.push(`Brainteaser: ${out.teaser.name} (Quests → Intellect)`);
  if (out.emergency) L.push(`EMERGENCY — ${out.emergency.name}: ${out.emergency.task} (${out.emergency.minutesLeft} min left)`);
  if (out.waitingForPhone) L.push(`${out.waitingForPhone} change${out.waitingForPhone === 1 ? "" : "s"} waiting to reach the phone`);
  out.lines = L;
  return out;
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

module.exports = { buildBrief, freshenStatus, MEALS, newKey, looksLikeKey, hashKey, keyFromRequest, londonToday, addDays, isDate, UserError, buildCommand, freshness, pick, TYPES, TRACKERS, QUEUED_NOTE };

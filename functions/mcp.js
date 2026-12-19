/* The System as an MCP server (Streamable HTTP, stateless, plain JSON), so Muse, Claude or any MCP client can
   read Dube's live status and queue changes. ctx = { today, status(), recent(), queue(type, args) } from index.js. */
const L = require("./logic");

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER = { name: "the-system", title: "The System", version: "1.0.0" };
const INSTRUCTIONS = `Healthy eating is never ticked directly or automatically: in the evening, ask Dube whether he has logged everything he ate today (foodToday shows calories, target, meals logged and whether the diary is finished). Only if he says yes, call finish_food_diary; the app ticks Healthy eating only if the day is within target. The System is Dube's personal life RPG app. You can use it the way he does: read everything, tick and untick daily quests, manage weekly/monthly goals, add custom exercises, change settings, add/edit/delete daily quests and to-dos, add longer quests with steps, log workouts (any exercise in his Train list, with minutes or reps and an intensity option), save workout routines, log food with nutrition, and log water, teeth, stairs or steps.
For a morning or daily brief, call get_brief only: it is small and already worked out. Otherwise start with get_status (what's done and open today, the pass mark, HP, to-dos, quests, weekly goals, recent workouts, today's food, the briefing — date, day number, The System's real quote of the day and mission lines — and undoable changes). If it has a syncWarning, pass it on to Dube. Call get_catalog before adding or editing quests, to-dos, workouts or food: it lists the skill subcategories (with what each covers), every exercise with its unit and intensity options, and the saved workouts.
When Dube asks you to add a quest or to-do, choose the skill subcategory yourself from get_catalog (primary = the main skill it builds; up to 3 secondary ones it also helps) and the difficulty: easy = under ~10 minutes or trivial (8 XP), medium = 15-60 minutes or real effort (38 XP), hard = over an hour, unpleasant or a big push (150 XP). Tell him what you picked in one line so he can correct it.
Changes are queued; the app applies them within about 30 minutes even when it's closed (it syncs in the background), or within a minute if it's open. Dates stay correct.
Emergency quests appear at random times (one that appears overnight starts its clock at 08:00). Whenever get_status shows an emergency, tell Dube straight away: its name, the task and the time left. It clears itself when the logged data meets the target (e.g. when you log water, steps, stairs or push-ups he did). If needsApp is true he must do it in the app. Only record things he says he did; estimate food nutrition sensibly if he doesn't give it. Only delete when he asks. Keep messages short.`;

const q = { type: "string", description: "The daily quest's name as get_status lists it (a close match works), or its id." };
const date = { type: "string", description: "UK date YYYY-MM-DD. Leave out for today." };
const diff = { type: "string", enum: ["easy", "medium", "hard"], description: "easy = under ~10 min or trivial; medium = 15-60 min or real effort; hard = over an hour or a big push." };
const sub = { type: "string", description: "Skill subcategory from get_catalog's skills list, e.g. Fitness, Knowledge, Self-Discipline, Nutrition." };
const sec = { type: "array", items: { type: "string" }, maxItems: 3, description: "Up to 3 more subcategories it also builds (from get_catalog)." };
const W = { readOnlyHint: false, destructiveHint: false }, D = { readOnlyHint: false, destructiveHint: true };
const tool = (name, title, description, properties, required, type, annotations = W) => ({ name, title, description,
  inputSchema: { type: "object", properties, required, additionalProperties: false }, annotations, run: (ctx, a) => ctx.queue(type, a) });
const CATALOG = ["skills", "exercises", "workouts"];
const TOOLS = [
  { name: "get_status", title: "Get today's status",
    description: "Live summary of The System: daily quests done and open (with skills and difficulty), the pass mark and how many are still needed, HP, streaks, to-dos (overdue first), quests and their steps, any emergency quest, weekly goals, trackers, workouts logged in the last 3 days, food logged today and yesterday with calories against target, and changes still waiting to be applied. Call this before nudging Dube or changing anything.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true },
    run: async ctx => { const s = await ctx.status(); const out = Object.assign({ freshness: L.freshness(s.at) }, L.freshenStatus(s.status, ctx.today, Date.now(), s.at) || { note: "No status yet." }, { waiting_to_apply: s.pending }); CATALOG.forEach(k => delete out[k]); return out; } },
  { name: "get_brief", title: "Morning brief",
    description: "The morning brief, already worked out by The System: date and day number, the real quote of the day, pass mark and HP, yesterday's result, quickest wins, overdue / today / next-3-days to-dos, goals behind with days left, the next quest step, any emergency, and how fresh the data is. 'lines' is ready to show as it is; sync (only mention if warning is set; prominent over 12 h), overnight (changes made through this connection in the last 18 h) and teaser are separate. Small and fast: use this for briefs instead of get_status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true },
    run: async ctx => { const [s, r] = await Promise.all([ctx.status(), ctx.recent().catch(() => [])]); return L.buildBrief(s.status, ctx.today, Date.now(), s.at, { recent: r, pending: s.pending }); } },
  { name: "get_catalog", title: "Skills, exercises and saved workouts",
    description: "Reference lists for adding or editing things: every skill subcategory (which skill it belongs to and what it covers), every exercise in the Train tab (unit such as minutes or reps, and its intensity/variant options with multipliers), and the saved workouts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true },
    run: async ctx => { const s = await ctx.status(); const st = s.status || {}; const out = {}; CATALOG.forEach(k => { out[k] = st[k] || []; }); return out; } },
  { name: "list_recent_changes", title: "Recent changes",
    description: "The last changes queued through this connection and whether the app applied them, with the app's reply.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true },
    run: async ctx => ({ changes: await ctx.recent() }) },

  tool("tick_daily_quest", "Tick a daily quest", "Mark a daily quest done, for today or (if he forgot) one of the previous two days. Only when Dube says he did it.", { quest: q, date }, ["quest"], "tick_quest"),
  tool("untick_daily_quest", "Untick a daily quest", "Undo today's tick on a daily quest.", { quest: q }, ["quest"], "untick_quest", D),
  tool("add_daily_quest", "Add a daily quest", "Add a new recurring daily quest. Pick the subcategory, secondary skills and difficulty yourself unless Dube says.",
    { name: { type: "string" }, difficulty: diff, subcategory: sub, secondary: sec, essential: { type: "boolean", description: "True if it must be done every day (counts towards the pass mark)." } }, ["name"], "add_daily_quest"),
  tool("edit_daily_quest", "Edit a daily quest", "Change a daily quest's name, difficulty, skills or essential flag. Give only what changes.",
    { quest: q, name: { type: "string" }, difficulty: diff, subcategory: sub, secondary: sec, essential: { type: "boolean" } }, ["quest"], "edit_daily_quest"),
  tool("delete_daily_quest", "Delete a daily quest", "Remove a daily quest. Its past XP stays. Only when Dube asks.", { quest: q }, ["quest"], "delete_daily_quest", D),

  tool("add_todo", "Add a to-do", "Add a one-off to-do. Earns XP by difficulty when done (half if after the due date). Pick the subcategory and difficulty yourself unless Dube says.",
    { text: { type: "string", description: "At most 140 characters." }, due: { type: "string", description: "Optional due date YYYY-MM-DD." }, difficulty: diff, subcategory: sub }, ["text"], "add_todo"),
  tool("complete_todo", "Complete a to-do", "Mark an open to-do done. Only when Dube says he did it.", { todo: { type: "string", description: "The to-do's text (a close match works) or id." } }, ["todo"], "complete_todo"),
  tool("edit_todo", "Edit a to-do", "Change an open to-do's text, due date ('none' clears it), difficulty or subcategory.",
    { todo: { type: "string" }, text: { type: "string" }, due: { type: "string" }, difficulty: diff, subcategory: sub }, ["todo"], "edit_todo"),
  tool("delete_todo", "Delete a to-do", "Remove an open to-do without XP. Only when Dube asks.", { todo: { type: "string" } }, ["todo"], "delete_todo", D),

  tool("add_quest", "Add a quest with steps", "Add a longer quest made of steps (like the deep clean). Pick the subcategory.",
    { name: { type: "string" }, steps: { type: "array", items: { type: "string" }, description: "The steps in order." }, subcategory: sub, main: { type: "boolean", description: "True for a main (big) quest." }, bonus_xp: { type: "integer", description: "XP on finishing every step, 0-10000." } }, ["name", "steps"], "add_quest"),
  tool("complete_quest_step", "Complete a quest step", "Tick one step of a longer quest. Give the step's number (1 = first) or its text.",
    { quest: { type: "string" }, step: { type: "string" } }, ["quest", "step"], "complete_quest_step"),

  tool("log_workout", "Log a workout", "Log an exercise session exactly as the Train tab does: XP by amount and intensity, counts towards workout quests and weekly/monthly goals (e.g. badminton sessions). Use get_catalog for exercise names, units and variant (intensity) options. Badminton is in minutes with options Casual rally, Training drills, Competitive match, Tournament.",
    { exercise: { type: "string", description: "Exercise name or id from get_catalog." }, amount: { type: "number", description: "In the exercise's unit (minutes, reps, km...)." }, variant: { type: "string", description: "Intensity/variant option from get_catalog; leave out for the default." }, date }, ["exercise", "amount"], "log_workout"),
  tool("delete_workout_log", "Delete a logged workout", "Remove a workout entry from the last 3 days (get_status lists them with ids). Its XP is removed too.", { entry: { type: "string", description: "The entry's id from get_status recentSets." } }, ["entry"], "delete_workout_log", D),
  tool("add_saved_workout", "Save a workout routine", "Save a reusable workout (a 'gate') in the Train tab: exercises with variant and amount per round.",
    { name: { type: "string" }, rounds: { type: "integer" }, description: { type: "string", description: "Short, clear instructions for doing it." },
      items: { type: "array", items: { type: "object", properties: { exercise: { type: "string" }, variant: { type: "string" }, amount: { type: "number" } }, required: ["exercise", "amount"] } } }, ["name", "items"], "add_saved_workout"),
  tool("delete_saved_workout", "Delete a saved workout", "Remove a saved workout routine. Only when Dube asks.", { workout: { type: "string" } }, ["workout"], "delete_saved_workout", D),

  tool("log_food", "Log food", "Add a food or drink to the food diary. Values are per portion; estimate them sensibly if Dube doesn't say. Counts towards the healthy-eating quest and calorie target.",
    { name: { type: "string", description: "What it was, with portion size, e.g. 'Chicken wrap (1 large)'." }, meal: { type: "string", enum: ["Breakfast", "Lunch", "Dinner", "Snack"] }, quantity: { type: "number", description: "Number of portions, default 1." },
      kcal: { type: "number" }, protein: { type: "number", description: "g" }, carbs: { type: "number", description: "g" }, fat: { type: "number", description: "g" }, fibre: { type: "number", description: "g" }, sugar: { type: "number", description: "g" }, saturates: { type: "number", description: "g" }, salt: { type: "number", description: "g" }, date }, ["name", "kcal"], "log_food"),
  tool("delete_food", "Remove a food entry", "Remove an entry from today's or yesterday's food diary (get_status lists them with ids).", { entry: { type: "string", description: "The entry's id from get_status food." } }, ["entry"], "delete_food", D),

  tool("add_goal", "Add a weekly or monthly goal", "Add a manual weekly or monthly goal (like 'Review finances'): a target count and XP when met. Dube or you log progress with log_goal_progress. Pick the subcategory yourself.",
    { name: { type: "string" }, period: { type: "string", enum: ["week", "month"] }, target: { type: "integer" }, xp: { type: "integer", description: "XP when met; default 300 weekly, 1000 monthly." }, subcategory: sub, secondary: sec }, ["name", "period"], "add_goal"),
  tool("edit_goal", "Edit a goal", "Change any weekly/monthly goal (built-in ones like 'Badminton 2 sessions' too): name, target, XP, skills, or hidden to hide/show it. get_status lists goals with ids.",
    { goal: { type: "string" }, name: { type: "string" }, target: { type: "integer" }, xp: { type: "integer" }, subcategory: sub, secondary: sec, hidden: { type: "boolean" } }, ["goal"], "edit_goal"),
  tool("delete_goal", "Delete a goal", "Delete a manual goal, or hide a built-in one (it can be shown again with edit_goal hidden=false). Only when Dube asks.", { goal: { type: "string" } }, ["goal"], "delete_goal", D),
  tool("log_goal_progress", "Log progress on a manual goal", "Add (or with a negative amount, remove) progress on a manual goal for the current week/month. Built-in goals track themselves.",
    { goal: { type: "string" }, amount: { type: "integer", description: "Default 1." } }, ["goal"], "log_goal_progress"),
  tool("add_exercise", "Add a custom exercise", "Add an exercise to the Train list so it can be logged and used in workouts. xp_per_unit guide: push-up rep 0.3, plank second 0.15, badminton minute 1.5, run km 30. Pick skills yourself.",
    { name: { type: "string" }, unit: { type: "string", enum: ["reps", "seconds", "minutes", "km", "metres"] }, xp_per_unit: { type: "number" }, subcategory: sub, secondary: sec,
      variants: { type: "object", additionalProperties: { type: "number" }, description: "Optional intensity options with XP multipliers, e.g. {\"Easy\":1,\"Hard\":1.4}." } }, ["name", "unit", "xp_per_unit"], "add_exercise"),
  tool("delete_exercise", "Delete a custom exercise", "Remove a custom exercise from the Train list (built-in ones can't be removed). Past logs stay. Only when Dube asks.", { exercise: { type: "string" } }, ["exercise"], "delete_exercise", D),
  tool("update_settings", "Change app settings", "Change The System's settings: pass mark (quests needed daily to avoid the HP penalty), calorie and nutrient goals, the evening reminder, daily briefing, simple mode, tab swiping, or the hunter name. Give only what changes. PIN, backups, API keys and the Muse connection can't be changed here.",
    { pass_mark: { type: "integer" }, calorie_target: { type: "integer" }, protein_goal: { type: "number" }, carbs_goal: { type: "number" }, fat_goal: { type: "number" }, fibre_goal: { type: "number" }, sugar_goal: { type: "number" }, saturates_goal: { type: "number" }, salt_goal: { type: "number" },
      reminder_on: { type: "boolean" }, reminder_time: { type: "string", description: "HH:MM" }, daily_briefing: { type: "boolean" }, simple_mode: { type: "boolean" }, swipe: { type: "string", enum: ["page", "reversed", "off"] }, hunter_name: { type: "string" } }, [], "update_settings"),
  tool("undo_change", "Undo a change", "Reverse one of your recent changes exactly (e.g. a misheard amount, a wrong tick, a deleted item). Use 'last' for the most recent, or the change text/id from get_status undoable. Works for the last 15 changes the app has applied.",
    { change: { type: "string", description: "'last' or the change's text or id." } }, [], "undo_change"),
  tool("finish_food_diary", "Finish the food diary", "Close the food diary for today (or yesterday, if he answers after midnight) once Dube confirms he has logged everything he ate. This is the only way Healthy eating gets ticked, and only if the day's calories are within his target. Never call it without his yes.", { date }, [], "finish_food_diary"),
  tool("accept_briefing", "Accept today's briefing", "Call this once after sending Dube his morning brief: it gives the same +5 Focus XP as accepting the in-app briefing.", {}, [], "accept_briefing"),
  tool("log_tracker", "Log water, teeth, stairs or steps", "Add to (or, with a negative amount, take off) a tracker: water in cups, teeth = brush/floss sessions, stairs in flights, steps.",
    { tracker: { type: "string", enum: ["water", "teeth", "stairs", "steps"] }, amount: { type: "integer" }, date }, ["tracker", "amount"], "log_tracker")
];

const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } });
async function handleMessage(msg, ctx) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return msg && msg.method === undefined && msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) ? null : rpcError(msg && msg.id, -32600, "Invalid request");
  const { id, method, params = {} } = msg;
  if (id === undefined) return null;
  const ok = result => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") return ok({ protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS });
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools: TOOLS.map(({ run, ...t }) => t) });
  if (method === "tools/call") {
    const tool = TOOLS.find(t => t.name === params.name);
    if (!tool) return rpcError(id, -32602, "Unknown tool: " + params.name);
    try { const out = await tool.run(ctx, params.arguments || {}); return ok({ content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out, isError: false }); }
    catch (e) { if (!(e instanceof L.UserError)) throw e; return ok({ content: [{ type: "text", text: e.message }], isError: true }); }
  }
  if (method === "resources/list") return ok({ resources: [] });
  if (method === "prompts/list") return ok({ prompts: [] });
  return rpcError(id, -32601, "Method not found: " + method);
}
async function handlePost(body, ctx) {
  if (body === undefined || body === null || typeof body !== "object") return { status: 400, body: rpcError(null, -32700, "Parse error") };
  if (Array.isArray(body)) { const out = (await Promise.all(body.map(m => handleMessage(m, ctx)))).filter(Boolean); return out.length ? { status: 200, body: out } : { status: 202, body: null }; }
  const out = await handleMessage(body, ctx);
  return out ? { status: 200, body: out } : { status: 202, body: null };
}
module.exports = { handlePost, handleMessage, TOOLS, SERVER, INSTRUCTIONS };

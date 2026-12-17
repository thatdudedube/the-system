/* The System as an MCP server (Streamable HTTP, stateless, plain JSON), so Muse, Claude or any MCP client can
   read Dube's live status and queue changes. ctx = { today, status(), recent(), queue(type, args) } from index.js. */
const L = require("./logic");

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER = { name: "the-system", title: "The System", version: "1.0.0" };
const INSTRUCTIONS = `The System is Dube's personal life RPG app: daily quests (habits) he must clear to keep his HP, to-dos, longer quests with steps, trackers (water, teeth, stairs, steps) and weekly goals.
Call get_status first: it says what is done and still open today, how many more quests he needs to reach the day's pass mark before midnight (missing it costs a heart, 100 HP), overdue to-dos, and how fresh the data is.
Changes (ticking a quest, adding or completing a to-do, logging water, completing a quest step, adding a daily quest) are queued and applied by the app on his phone: within a minute if it is open, otherwise when he next opens it. Ticks still count for the day they were meant for.
Only tick a quest or complete a to-do when Dube has said he did it. Never invent progress. Keep nudges short and specific.`;

const q = { type: "string", description: "The daily quest's name as get_status lists it (a close match works), or its id." };
const date = { type: "string", description: "UK date YYYY-MM-DD. Leave out for today." };
const TOOLS = [
  { name: "get_status", title: "Get today's status",
    description: "Live summary of The System: daily quests done and open, the pass mark, HP, streaks, to-dos (overdue first), quests and their next steps, any active emergency quest, weekly goals not yet met, trackers, plus changes still waiting to be applied. Call this before nudging Dube or changing anything.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true },
    run: async ctx => { const s = await ctx.status(); return Object.assign({ freshness: L.freshness(s.at) }, s.status || { note: "No status yet." }, { waiting_to_apply: s.pending }); } },
  { name: "list_recent_changes", title: "Recent changes",
    description: "The last changes queued through this connection and whether the app applied them, with the app's reply.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true },
    run: async ctx => ({ changes: await ctx.recent() }) },
  { name: "tick_daily_quest", title: "Tick a daily quest", description: "Mark a daily quest done, for today or (if he forgot) one of the previous two days. Only when Dube says he did it.",
    inputSchema: { type: "object", properties: { quest: q, date }, required: ["quest"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false },
    run: (ctx, a) => ctx.queue("tick_quest", a) },
  { name: "untick_daily_quest", title: "Untick a daily quest", description: "Undo today's tick on a daily quest, e.g. if it was ticked by mistake.",
    inputSchema: { type: "object", properties: { quest: q }, required: ["quest"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true },
    run: (ctx, a) => ctx.queue("untick_quest", a) },
  { name: "add_todo", title: "Add a to-do", description: "Add a one-off to-do to The System. It earns XP when done (more for harder ones; half if done after the due date).",
    inputSchema: { type: "object", properties: { text: { type: "string", description: "What to do, at most 140 characters." }, due: { type: "string", description: "Optional due date, YYYY-MM-DD." }, difficulty: { type: "string", enum: ["easy", "medium", "hard"], description: "Default medium." }, subcategory: { type: "string", description: "Optional skill subcategory, e.g. Self-Discipline, Knowledge, Fitness." } }, required: ["text"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false },
    run: (ctx, a) => ctx.queue("add_todo", a) },
  { name: "complete_todo", title: "Complete a to-do", description: "Mark an open to-do done. Only when Dube says he did it.",
    inputSchema: { type: "object", properties: { todo: { type: "string", description: "The to-do's text as get_status lists it (a close match works), or its id." } }, required: ["todo"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false },
    run: (ctx, a) => ctx.queue("complete_todo", a) },
  { name: "log_tracker", title: "Log water, teeth, stairs or steps", description: "Add to (or, with a negative amount, take off) today's count on a tracker: water in cups, teeth = brush and floss sessions, stairs in flights, steps.",
    inputSchema: { type: "object", properties: { tracker: { type: "string", enum: ["water", "teeth", "stairs", "steps"] }, amount: { type: "integer", description: "How many to add; negative to remove." }, date }, required: ["tracker", "amount"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false },
    run: (ctx, a) => ctx.queue("log_tracker", a) },
  { name: "complete_quest_step", title: "Complete a quest step", description: "Tick one step of a longer quest (e.g. the deep clean). Give the step's number or its text.",
    inputSchema: { type: "object", properties: { quest: { type: "string", description: "The quest's name or id." }, step: { type: "string", description: "Step number (1 = first) or the step's text." } }, required: ["quest", "step"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false },
    run: (ctx, a) => ctx.queue("complete_quest_step", a) },
  { name: "add_daily_quest", title: "Add a daily quest", description: "Add a new recurring daily quest. Only when Dube asks for one.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, difficulty: { type: "string", enum: ["easy", "medium", "hard"] }, subcategory: { type: "string" } }, required: ["name"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false },
    run: (ctx, a) => ctx.queue("add_daily_quest", a) }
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

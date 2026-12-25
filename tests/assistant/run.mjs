// Checks the voice assistant's working parts without a browser, a database, a key or the network:
//  - the server's list of tools and the portal's list of checks stay the same,
//  - a proposal from the AI is only ever turned into a step when it matches the real data,
//  - a confirmed plan runs in order and stops at the first failure,
//  - the requests to the two AI services have the right shape, and their answers are read right.
// Run it with:  npm run test:assistant   (needs Node 23.6 or newer)
const { TOOLS, PAGES, tidyCalls } = await import("../../supabase/functions/assistant/tools.ts");
const { instructions, pacific } = await import("../../supabase/functions/assistant/prompt.ts");
const { askOpenAI } = await import("../../supabase/functions/assistant/openai.ts");
const { askAnthropic } = await import("../../supabase/functions/assistant/anthropic.ts");
const { ProviderError } = await import("../../supabase/functions/assistant/provider.ts");
const fake = await import("./fake-anthropic.mjs");
const { checkPlan, runPlan, planIsReady, whereTo, KNOWN_TOOLS } = await import("../../src/app/assistant/actions.ts");

console.error = () => {}; // the services' failures are logged on purpose; keep the test output readable

let failures = 0;
const check = (what, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${!ok && detail !== "" ? "  [" + JSON.stringify(detail) + "]" : ""}`);
};
const section = (name) => console.log(name);
const iso = (local) => new Date(local).toISOString();

// ---------------------------------------------------------------- sample portal
const TODAY = "2027-01-04"; // a Monday
const data = {
  projects: [
    { id: "p-hartley", name: "Hartley Residence", status: "active", custom_status_id: null, completed_on: null },
    { id: "p-nguyen", name: "Nguyen Shop", status: "active", custom_status_id: 7, completed_on: null },
    { id: "p-wells", name: "Wells Bath", status: "complete", custom_status_id: null, completed_on: "2026-11-02" },
  ],
  customStatuses: [{ id: 7, name: "Punch list", stage: "active" }, { id: 9, name: "Estimate pending", stage: "planning" }],
  events: [
    { id: "e-timed", title: "Window delivery", notes: null, starts_at: iso("2027-01-07T08:00"), ends_at: iso("2027-01-07T10:00"), all_day: false, client_visible: true, event_projects: [{ project_id: "p-hartley" }] },
    { id: "e-open", title: "Site walk", notes: null, starts_at: iso("2027-01-06T13:30"), ends_at: null, all_day: false, client_visible: true, event_projects: [] },
    { id: "e-days", title: "Rough-in", notes: null, starts_at: "2027-01-11T00:00:00Z", ends_at: "2027-01-14T00:00:00Z", all_day: true, client_visible: true, event_projects: [] },
    { id: "e-day", title: "Office closed", notes: null, starts_at: "2027-01-18T00:00:00Z", ends_at: null, all_day: true, client_visible: false, event_projects: [] },
  ],
  selections: [
    { id: "s-sub", project_id: "p-hartley", title: "Kitchen countertops", status: "submitted" },
    { id: "s-req", project_id: "p-hartley", title: "Bath tile", status: "requested" },
  ],
};
const one = (tool, args) => checkPlan([{ tool, args }], data, TODAY)[0];

/** A stand-in for the portal's save calls that just notes what it was asked to do. */
function doer(failOn) {
  const calls = [];
  const note = (name) => async (...args) => {
    calls.push([name, ...args]);
    if (name === failOn) throw new Error("The connection dropped.");
  };
  return { calls, saveEvent: note("saveEvent"), moveEvent: note("moveEvent"), createSelection: note("createSelection"), decideSelection: note("decideSelection"), saveProject: note("saveProject"), inviteUser: note("inviteUser") };
}
const ran = async (step) => {
  const d = doer();
  await step.run(d);
  return d.calls[0];
};

// ---------------------------------------------------------------- the two lists agree
section("The server's tools and the portal's checks");
check("every tool has a check, and every check a tool", JSON.stringify(TOOLS.map((t) => t.name).sort()) === JSON.stringify([...KNOWN_TOOLS].sort()), [TOOLS.map((t) => t.name), KNOWN_TOOLS]);
check("every required argument is defined", TOOLS.every((t) => t.parameters.required.every((r) => r in t.parameters.properties)));
check("no tool deletes or removes anything", TOOLS.every((t) => !/delete|remove|erase/i.test(t.name)));
check(
  "every page open_page offers leads somewhere",
  PAGES.every((page) => one("open_page", { page, project_id: "p-hartley" }).ok),
  PAGES.filter((page) => !one("open_page", { page, project_id: "p-hartley" }).ok),
);

// ---------------------------------------------------------------- tidying the model's calls
section("Tidying what the model sends back");
{
  const tidied = tidyCalls([
    { name: "add_event", args: { title: "  Pour  ", date: "2027-01-08", made_up: "x", notes: "n".repeat(5000) } },
    { name: "delete_project", args: { project_id: "p-hartley" } },
    { name: "add_event", args: "not an object" },
    { name: "add_event", args: ["nor", "this"] },
    { name: 42, args: {} },
  ]);
  check("unknown tools and malformed calls are dropped", tidied.length === 1, tidied);
  check("arguments the tool doesn't define are dropped", !("made_up" in tidied[0].args));
  check("text is trimmed and capped", tidied[0].args.title === "Pour" && tidied[0].args.notes.length === 2000);
  check("at most eight actions", tidyCalls(Array.from({ length: 30 }, () => ({ name: "open_page", args: { page: "home" } }))).length === 8);
}

// ---------------------------------------------------------------- checking a proposal
section("Calendar: adding");
{
  const s = one("add_event", { title: "Framing inspection", date: "2027-01-08", start_time: "09:00", end_time: "10:00", project_ids: ["p-hartley"] });
  check("a timed entry is ready", s.ok, s);
  const [name, event, ids] = await ran(s);
  check("it saves at the spoken local time", name === "saveEvent" && event.starts_at === iso("2027-01-08T09:00") && event.ends_at === iso("2027-01-08T10:00") && event.all_day === false, event);
  check("it's tagged to the project and shown to clients", ids.join() === "p-hartley" && event.client_visible === true);
  check("the summary names it, the day, the time and the project", /Framing inspection/.test(s.summary) && /Jan 8/.test(s.summary) && /9:00/.test(s.summary) && /Hartley Residence/.test(s.summary), s.summary);

  const allDay = one("add_event", { title: "Concrete pour", date: "2027-01-08" });
  const [, e2] = await ran(allDay);
  check("no time means all day, stored as a plain date", e2.all_day && e2.starts_at === "2027-01-08T00:00:00Z" && e2.ends_at === null, e2);
  const [, e3] = await ran(one("add_event", { title: "Rough-in", date: "2027-01-11", end_date: "2027-01-13" }));
  check("several days end the day after the last one", e3.starts_at === "2027-01-11T00:00:00Z" && e3.ends_at === "2027-01-14T00:00:00Z", e3);
  const [, e4] = await ran(one("add_event", { title: "Walkthrough", date: "2027-01-08", start_time: "9:30", project_ids: ["p-hartley"], show_to_client: false }));
  check("'hide it from the client' is kept; 9:30 is read as 09:30", e4.client_visible === false && e4.starts_at === iso("2027-01-08T09:30"), e4);

  check("a project that doesn't exist blocks it", !one("add_event", { title: "X", date: "2027-01-08", project_ids: ["p-nobody"] }).ok);
  check("February 30th blocks it", !one("add_event", { title: "X", date: "2027-02-30" }).ok);
  check("a garbled time blocks it", !one("add_event", { title: "X", date: "2027-01-08", start_time: "nine" }).ok);
  check("ending before it starts blocks it", !one("add_event", { title: "X", date: "2027-01-08", start_time: "10:00", end_time: "09:00" }).ok);
  check("no title blocks it", !one("add_event", { date: "2027-01-08" }).ok);
  check("a day already gone is allowed, with a caution", one("add_event", { title: "X", date: "2026-12-30" }).caution !== null);
  check("a normal day carries no caution", s.caution === null);
}

section("Calendar: moving");
{
  const s = one("move_event", { event_id: "e-timed", date: "2027-01-11" });
  const call = await ran(s);
  check("a timed entry keeps its time of day and its length", call.join("|") === ["moveEvent", "e-timed", iso("2027-01-11T08:00"), iso("2027-01-11T10:00"), false].join("|"), call);
  check("the summary says from when to when", /Window delivery/.test(s.summary) && /Jan 7/.test(s.summary) && /Jan 11/.test(s.summary), s.summary);
  check("and there are words for once it's done", /^Moved "Window delivery" to .*Jan 11/.test(s.done), s.done);
  const retimed = await ran(one("move_event", { event_id: "e-timed", date: "2027-01-07", start_time: "13:00" }));
  check("a new time on the same day keeps the length", retimed[2] === iso("2027-01-07T13:00") && retimed[3] === iso("2027-01-07T15:00"), retimed);
  const open = await ran(one("move_event", { event_id: "e-open", date: "2027-01-08" }));
  check("an entry with no end stays without one", open[2] === iso("2027-01-08T13:30") && open[3] === null, open);
  const days = await ran(one("move_event", { event_id: "e-days", date: "2027-01-18" }));
  check("a several-day entry keeps its number of days", days[2] === "2027-01-18T00:00:00Z" && days[3] === "2027-01-21T00:00:00Z" && days[4] === true, days);
  const timedNow = await ran(one("move_event", { event_id: "e-day", date: "2027-01-19", start_time: "08:00" }));
  check("giving an all-day entry a time makes it timed", timedNow[2] === iso("2027-01-19T08:00") && timedNow[4] === false, timedNow);
  check("moving it to where it already is blocks it", !one("move_event", { event_id: "e-timed", date: "2027-01-07" }).ok);
  check("an entry that doesn't exist blocks it", !one("move_event", { event_id: "e-nope", date: "2027-01-11" }).ok);
}

section("Selections");
{
  const s = one("request_selection", { project_id: "p-hartley", title: "Primary bath floor tile", due_date: "2027-01-15", options: [{ label: "Slate" }, { label: "Porcelain", description: "matte" }, { label: "" }] });
  const [name, input, options] = await ran(s);
  check("a request is ready and says who gets emailed", s.ok && /Hartley Residence/.test(s.emails), s);
  check("it's created with the title, due date and the named options", name === "createSelection" && input.project_id === "p-hartley" && input.due_date === "2027-01-15" && input.instructions === "" && options.length === 2 && options[1].description === "matte", [input, options]);
  check("an unknown project blocks it", !one("request_selection", { project_id: "p-x", title: "Tile" }).ok);
  check("a garbled due date blocks it", !one("request_selection", { project_id: "p-hartley", title: "Tile", due_date: "next week" }).ok);

  const approve = one("decide_selection", { selection_id: "s-sub", approve: true });
  check("approving a submitted selection is ready, and emails the client", approve.ok && approve.emails && (await ran(approve)).join("|") === "decideSelection|s-sub|true|", approve);
  check("one that isn't waiting for review blocks it", !one("decide_selection", { selection_id: "s-req", approve: true }).ok);
  check("sending one back without saying why blocks it", !one("decide_selection", { selection_id: "s-sub", approve: false }).ok);
  check("sending one back with a note is ready", one("decide_selection", { selection_id: "s-sub", approve: false, note: "Pick a lighter color" }).ok);
  check("'approve' that isn't yes or no blocks it", !one("decide_selection", { selection_id: "s-sub", approve: "yes" }).ok);
}

section("Projects and people");
{
  const done = one("set_project_status", { project_id: "p-hartley", status: "complete" });
  const [, fields] = await ran(done);
  check("marking complete stamps today's date", fields.status === "complete" && fields.completed_on === TODAY && fields.custom_status_id === null, fields);
  const own = await ran(one("set_project_status", { project_id: "p-hartley", status: "active", custom_status_id: 9 }));
  check("one of her own statuses decides the stage", own[1].status === "planning" && own[1].custom_status_id === 9 && own[1].completed_on === null, own[1]);
  const reopened = await ran(one("set_project_status", { project_id: "p-wells", status: "active" }));
  check("reopening clears the completed date", reopened[1].completed_on === null);
  check("no change blocks it", !one("set_project_status", { project_id: "p-nguyen", status: "active", custom_status_id: 7 }).ok);
  check("a status that doesn't exist blocks it", !one("set_project_status", { project_id: "p-hartley", status: "active", custom_status_id: 99 }).ok);
  check("a made-up stage blocks it", !one("set_project_status", { project_id: "p-hartley", status: "demolished" }).ok);

  const invite = one("invite_client", { full_name: "Jordan Smith", email: "Jordan@Example.com", project_id: "p-hartley" });
  const sent = await ran(invite);
  check("an invitation is ready, shows the address, and asks her to check it", invite.ok && invite.emails === "jordan@example.com" && invite.caution, invite);
  check("it invites a client (never staff) to that project", sent[1].role === "client" && sent[1].projectId === "p-hartley" && sent[1].email === "jordan@example.com", sent);
  check("a half-heard email address blocks it", !one("invite_client", { full_name: "Jordan", email: "jordan at example", project_id: "p-hartley" }).ok);

  const page = one("open_page", { page: "project_photos", project_id: "p-nguyen" });
  check("opening a project's photos gives its address", page.goTo === "/admin/projects/p-nguyen?tab=files" && /Nguyen Shop/.test(page.summary), page);
  check("opening a page leaves nothing to announce afterwards", page.done === "", page.done);
  check("a project page without a project blocks it", !one("open_page", { page: "project_photos" }).ok);
}

section("Things it must never act on");
{
  check("a tool that doesn't exist", !one("delete_project", { project_id: "p-hartley" }).ok);
  check("a tool named after something built into JavaScript", !one("constructor", {}).ok && !one("__proto__", {}).ok && !one("toString", {}).ok);
  check("a call with no arguments at all", !checkPlan([{ tool: "add_event", args: null }], data, TODAY)[0].ok);
  check("an empty plan isn't ready", !planIsReady([]));
  check("a plan with a blocked step isn't ready", !planIsReady(checkPlan([{ tool: "open_page", args: { page: "home" } }, { tool: "nope", args: {} }], data, TODAY)));
}

// ---------------------------------------------------------------- carrying a plan out
section("Carrying out a confirmed plan");
{
  const steps = checkPlan(
    [
      { tool: "move_event", args: { event_id: "e-timed", date: "2027-01-11" } },
      { tool: "request_selection", args: { project_id: "p-hartley", title: "Tile" } },
      { tool: "open_page", args: { page: "calendar" } },
    ],
    data,
    TODAY,
  );
  check("the plan is ready", planIsReady(steps));
  const good = doer();
  const seen = [];
  const outcomes = await runPlan(steps, good, (o) => seen.push(o.length));
  check("steps run in the order given", good.calls.map((c) => c[0]).join() === "moveEvent,createSelection" && outcomes.every((o) => o.state === "done"), outcomes);
  check("progress is reported after each step", seen.join() === "1,2,3");
  check("afterwards it knows where to take her", whereTo(outcomes) === "/admin/calendar");

  const bad = doer("moveEvent");
  const stopped = await runPlan(steps, bad);
  check("a failure stops the steps after it", stopped.map((o) => o.state).join() === "failed,not run,not run" && bad.calls.length === 1, stopped);
  check("the failure's reason is kept", stopped[0].error === "The connection dropped.");
  check("nowhere to go when the page step didn't run", whereTo(stopped) === null);

  const mixed = checkPlan([{ tool: "nope", args: {} }, { tool: "open_page", args: { page: "home" } }], data, TODAY);
  const d = doer();
  const out = await runPlan(mixed, d);
  check("a blocked step is never run", out[0].state === "not run" && out[1].state === "done");
}

// ---------------------------------------------------------------- what the model is told
section("What the model is told");
{
  const text = instructions({ projects: [{ id: "p-hartley", name: "Hartley Residence", status: "active", city: "Kalama" }], own_statuses: [], events: [], selections: [], new_inquiries: 2 }, new Date("2026-12-25T17:05:00Z"));
  check("today's date and time, in Pacific", /Friday, December 25, 2026/.test(text) && /9:05/.test(text), text.match(/right now it is[^.]*/)?.[0]);
  check("the portal data is included", text.includes('"p-hartley"') && text.includes('"new_inquiries":2'));
  check("Pacific time for the calendar (winter and summer)", pacific("2026-12-25T17:00:00Z") === "2026-12-25 09:00" && pacific("2027-07-01T16:30:00Z") === "2027-07-01 09:30", [pacific("2026-12-25T17:00:00Z"), pacific("2027-07-01T16:30:00Z")]);
}

// ---------------------------------------------------------------- the AI services
const ask = { key: "test-key", model: "some-model", instructions: "Be brief.", turns: [{ from: "owner", text: "Move the pour" }, { from: "assistant", text: "To when?" }, { from: "owner", text: "Friday" }], tools: TOOLS };
const failsWith = async (promise) => promise.then(() => null, (err) => err);

section("OpenAI");
{
  const sent = [];
  const answerWith = (status, body) => async (url, init) => {
    sent.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(body), { status });
  };
  const answer = await askOpenAI(ask, answerWith(200, {
    status: "completed",
    output: [
      { type: "reasoning", summary: [] },
      { type: "function_call", name: "move_event", call_id: "c1", arguments: '{"event_id":"e-timed","date":"2027-01-08"}' },
      { type: "function_call", name: "add_event", call_id: "c2", arguments: "{not json" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: " Done. " }] },
    ],
  }));
  const { url, init, body } = sent[0];
  check("asks the Responses API with the key", url === "https://api.openai.com/v1/responses" && init.headers.Authorization === "Bearer test-key" && init.method === "POST");
  check("sends the model, the instructions and the conversation", body.model === "some-model" && body.instructions === "Be brief." && body.input.map((m) => m.role).join() === "user,assistant,user" && body.input[2].content === "Friday", body.input);
  check("offers every tool as a function, not strict", body.tools.length === TOOLS.length && body.tools.every((t) => t.type === "function" && t.strict === false && t.parameters.type === "object" && t.name));
  check("asks OpenAI not to keep the request", body.store === false);
  check("reads the tool calls and the text; skips a call whose arguments aren't valid", answer.calls.length === 1 && answer.calls[0].name === "move_event" && answer.calls[0].args.date === "2027-01-08" && answer.text === "Done.", answer);

  const refused = await failsWith(askOpenAI(ask, answerWith(401, { error: { message: "Incorrect API key" } })));
  check("a rejected key becomes a plain message, without the key or OpenAI's wording", refused instanceof ProviderError && /key/.test(refused.message) && !/Incorrect|test-key/.test(refused.message), refused?.message);
  const busy = await failsWith(askOpenAI(ask, answerWith(429, { error: { message: "quota" } })));
  check("out of credit or too busy says so", busy instanceof ProviderError && /busy|credit/.test(busy.message));
  const cut = await failsWith(askOpenAI(ask, answerWith(200, { status: "incomplete", output: [{ type: "function_call", name: "add_event", arguments: '{"title":"Half' }] })));
  check("an answer cut off part-way is refused, not used", cut instanceof ProviderError);
  const down = await failsWith(askOpenAI(ask, async () => { throw new TypeError("fetch failed"); }));
  check("no connection to OpenAI becomes a plain message", down instanceof ProviderError && !/fetch/.test(down.message), down?.message);
  const odd = await failsWith(askOpenAI(ask, answerWith(200, { hello: "world" })));
  check("an answer in an unexpected shape is refused", odd instanceof ProviderError);
}

section("Anthropic");
{
  const reset = () => { fake.asked.length = 0; fake.queue.length = 0; };
  reset();
  fake.queue.push({ stop_reason: "tool_use", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "On it." }, { type: "tool_use", id: "t1", name: "move_event", input: { event_id: "e-timed", date: "2027-01-08" } }] });
  const answer = await askAnthropic({ ...ask, model: "claude-opus-5-6" });
  const client = fake.asked.find((a) => a.path === "client").params;
  const call = fake.asked.find((a) => a.path !== "client");
  check("uses the key, with a time limit", client.apiKey === "test-key" && client.timeout > 0);
  check("sends the instructions, the conversation and every tool", call.params.system === "Be brief." && call.params.messages.map((m) => m.role).join() === "user,assistant,user" && call.params.tools.length === TOOLS.length && call.params.tools.every((t) => t.name && t.input_schema.type === "object"), call.params.messages);
  check("never forces a tool or switches thinking off (both are refused by current models)", !("tool_choice" in call.params) && !("thinking" in call.params) && !("temperature" in call.params));
  check("Opus 5.6 goes with the fallback setting", call.path === "beta.messages" && call.params.fallbacks === "default" && call.params.betas.includes("server-side-fallback-2026-07-01"), call.path);
  check("reads the tool call and the text", answer.calls.length === 1 && answer.calls[0].name === "move_event" && answer.calls[0].args.date === "2027-01-08" && answer.text === "On it.", answer);

  reset();
  fake.queue.push({ stop_reason: "end_turn", content: [{ type: "text", text: "Two selections are waiting on you." }] });
  const said = await askAnthropic({ ...ask, model: "claude-haiku-5-5" });
  const plain = fake.asked.find((a) => a.path !== "client");
  check("a model without that setting is asked the plain way", plain.path === "messages" && !("fallbacks" in plain.params) && !("betas" in plain.params), plain.path);
  check("a spoken answer comes back as text with no actions", said.text === "Two selections are waiting on you." && said.calls.length === 0);

  reset();
  fake.queue.push({ stop_reason: "refusal", content: [{ type: "tool_use", id: "t1", name: "add_event", input: { title: "Half" } }] });
  const declined = await askAnthropic({ ...ask, model: "claude-opus-5-6" });
  check("a declined request never yields actions", declined.calls.length === 0 && declined.text !== "");

  reset();
  fake.queue.push({ stop_reason: "max_tokens", content: [{ type: "tool_use", id: "t1", name: "add_event", input: { title: "Half" } }] });
  check("an answer cut off part-way is refused, not used", (await failsWith(askAnthropic({ ...ask, model: "claude-opus-5-6" }))) instanceof ProviderError);

  reset();
  fake.queue.push(new fake.default.AuthenticationError(401, "invalid x-api-key"));
  const refused = await failsWith(askAnthropic({ ...ask, model: "claude-opus-5-6" }));
  check("a rejected key becomes a plain message", refused instanceof ProviderError && /key/.test(refused.message) && !/x-api-key/.test(refused.message), refused?.message);
  reset();
  fake.queue.push(new fake.default.RateLimitError(429, "rate_limit_error"));
  check("too busy says so", /busy|credit/.test((await failsWith(askAnthropic({ ...ask, model: "claude-opus-5-6" })))?.message ?? ""));
  reset();
  fake.queue.push(new TypeError("fetch failed"));
  const down = await failsWith(askAnthropic({ ...ask, model: "claude-opus-5-6" }));
  check("no connection becomes a plain message", down instanceof ProviderError && !/fetch/.test(down.message), down?.message);
}

// ---------------------------------------------------------------- hands-free: the keyword
section("Hands-free: the keyword");
{
  const { afterWakeWord, wakeListener } = await import("../../src/app/assistant/wake.ts");
  check("the keyword is found, with what follows", afterWakeWord("Hey First Choice, move the pour to Monday") === "move the pour to Monday");
  check("as dictation writes it", afterWakeWord("hey 1st choice homes put a meeting on friday") === "put a meeting on friday" && afterWakeWord("Hay first choice.") === "");
  check("only what follows the last time it's said", afterWakeWord("hey first choice never mind hey first choice show me the photos") === "show me the photos");
  check("ordinary talk isn't the keyword", [
    "First Choice Homes, this is Pat",
    "they first choice was the oak",
    "our first choice is the gray tile",
    "hey, is the first one your choice?",
  ].every((talk) => afterWakeWord(talk) === null));

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const hearing = () => {
    const log = [];
    const listener = wakeListener(
      { onAwake: () => log.push("awake"), onHeard: (t) => log.push(`heard:${t}`), onRequest: (t) => log.push(`request:${t}`), onNothing: () => log.push("nothing") },
      { quietMs: 30, giveUpMs: 90 },
    );
    return { log, listener };
  };
  {
    const { log, listener } = hearing();
    listener.words("so the Hartleys want the oak cabinets", true);
    listener.words("and I told them hey", false);
    await wait(50);
    check("talk without the keyword is ignored", log.length === 0, log);
    // One breath: the recognizer reports the phrase again and again as it grows.
    listener.words("hey first choice", false);
    listener.words("hey first choice move the", false);
    listener.words("Hey First Choice, move the pour to Monday", true);
    check("it wakes once, and shows her words as she speaks", log[0] === "awake" && log.filter((l) => l === "awake").length === 1 && log.includes("heard:move the"), log);
    check("nothing is sent while she's still talking", !log.some((l) => l.startsWith("request")));
    await wait(50);
    check("after a pause, the request is what followed the keyword", log.at(-1) === "request:move the pour to Monday", log);
    listener.words("thanks, see you tomorrow", true);
    await wait(50);
    check("then it goes back to ignoring talk", log.at(-1) === "request:move the pour to Monday", log);
  }
  {
    const { log, listener } = hearing();
    listener.words("hey first choice", true);
    await wait(45);
    check("the keyword alone waits for her", log.join() === "awake,heard:", log);
    listener.words("show me the", false);
    listener.words("show me the Hartley photos", true);
    listener.words("and the Nguyen ones", true);
    await wait(50);
    check("a request said after a pause, in two phrases, is put together", log.at(-1) === "request:show me the Hartley photos and the Nguyen ones", log);
  }
  {
    const { log, listener } = hearing();
    listener.words("hey first choice", true);
    await wait(120);
    check("the keyword with nothing after it gives up quietly", log.at(-1) === "nothing" && !log.some((l) => l.startsWith("request")), log);
    listener.words("hey first choice what's waiting on me", true);
    listener.cancel();
    await wait(50);
    check("cancelling drops what was being collected", !log.some((l) => l.startsWith("request")), log);
  }
}

section("Examples to try");
{
  const { examplePrompts } = await import("../../src/app/assistant/examples.ts");
  const now = new Date("2027-01-06T18:00:00Z");
  const mine = examplePrompts(
    [{ name: "Wells Bath", status: "complete" }, { name: "Hartley Residence", status: "active" }],
    [{ title: "Old meeting", starts_at: "2027-01-02T17:00:00Z" }, { title: "Window delivery", starts_at: "2027-01-07T16:00:00Z" }, { title: "Later", starts_at: "2027-02-01T16:00:00Z" }],
    now,
  );
  check("they're about a project that's under way and the next thing on the calendar", mine.some((e) => /Hartley Residence/.test(e)) && mine.includes("Move the window delivery to Monday") && !mine.some((e) => /Wells|Old meeting/.test(e)), mine);
  check("with an empty portal there are still some", examplePrompts().length >= 2 && examplePrompts(undefined, undefined, now).every((e) => !/undefined/.test(e)), examplePrompts());
}

// ---------------------------------------------------------------- the model comparison's sample requests
section("The model comparison's sample requests (npm run compare:assistant)");
{
  const compare = await import("./compare-cases.mjs");
  const wrong = compare.cases.map((c) => [c.say, compare.judge(c.expect, compare.ideal(c.expect))]).filter(([, why]) => why);
  check("every expected answer passes its own check and the portal's", wrong.length === 0, wrong);
  check("there's a good spread of them", compare.cases.length >= 20 && new Set(compare.cases.flatMap((c) => c.expect.acts.map((a) => a.tool))).size === TOOLS.length);
  const acting = compare.cases.find((c) => c.expect.acts.length === 1 && c.expect.acts[0].tool === "add_event");
  const late = compare.ideal(acting.expect);
  late.actions[0].args.date = "2027-02-08";
  check("a wrong date is caught", /date was/.test(compare.judge(acting.expect, late)), compare.judge(acting.expect, late));
  const asking = compare.cases.find((c) => !c.expect.acts.length && !c.expect.mayOpen);
  check("going ahead when it should ask is caught", /went ahead/.test(compare.judge(asking.expect, late)));
  check("asking when it should act is caught", /instead of acting/.test(compare.judge(acting.expect, compare.ideal(asking.expect))));
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);

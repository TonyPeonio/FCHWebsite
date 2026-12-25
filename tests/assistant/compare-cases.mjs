// The sample requests for comparing AI models (compare.mjs, run with: npm run compare:assistant),
// with the answer each one should get.
//
// Everything here is made up: the projects, the people, the calendar. Nothing from the real portal
// is used, so nothing real is sent to the AI service when the comparison runs. The clock is fixed
// too (Wednesday, January 6, 2027, 10:15 AM Pacific), so "Friday" always means the same date and
// the expected answers can be written down.
//
// npm run test:assistant checks that every expected answer here passes its own check and would be
// accepted by the portal, so a slip in this file shows up without spending anything.
import { createHash } from "node:crypto";
import { pacific } from "../../supabase/functions/assistant/prompt.ts";
import { checkPlan } from "../../src/app/assistant/actions.ts";

export const NOW = new Date("2027-01-06T18:15:00Z"); // Wednesday, January 6, 2027, 10:15 AM Pacific
export const TODAY = "2027-01-06";

// ---------------------------------------------------------------- the sample portal
/** Ids that look like the real ones (random-looking, the same every run). */
const id = (label) => {
  const h = createHash("sha256").update(label).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const addDays = (day, n) => new Date(new Date(`${day}T00:00:00Z`).getTime() + n * 864e5).toISOString().slice(0, 10);
/** A Pacific date and time as a moment. Every date here is in winter, so Pacific is UTC-8. */
const at = (day, time) => new Date(`${day}T${time}:00-08:00`).toISOString();

const PROJECTS = {
  hartley: ["Hartley Residence", "active", "Kalama"],
  nguyenShop: ["Nguyen Shop", "active", "Kalama"],
  nguyenHome: ["Nguyen Residence", "planning", "Longview"], // two Nguyen projects on purpose
  wells: ["Wells Bath Remodel", "complete", "Kalama"],
  olsen: ["Olsen ADU", "active", "Woodland"],
  castillo: ["Castillo Residence", "active", "Kalama"],
  becker: ["Becker Deck", "on_hold", "Kelso"],
  riverside: ["Riverside Spec Home", "active", "Kalama"],
  tanaka: ["Tanaka Kitchen", "planning", "Longview"],
};
/** Project ids by short name, for writing the expected answers. */
export const P = Object.fromEntries(Object.keys(PROJECTS).map((key) => [key, id(`project ${key}`)]));

const PUNCH_LIST = 7;
const customStatuses = [
  { id: PUNCH_LIST, name: "Punch list", stage: "active" },
  { id: 9, name: "Estimate pending", stage: "planning" },
  { id: 12, name: "Waiting on permits", stage: "planning" },
];

// [key, title, project, day, from, to]  or, for all-day entries,  [key, title, project, first day, last day]
const EVENTS = [
  ["safety", "Team safety meeting", null, "2027-01-06", "15:00", "16:00"],
  ["windows", "Window delivery", "hartley", "2027-01-07", "08:00", "10:00"],
  ["pour", "Concrete pour: shop slab", "nguyenShop", "2027-01-08", "07:00", "11:00"],
  ["framingOlsen", "Framing inspection", "olsen", "2027-01-11", "09:00", "10:00"], // two of these on purpose
  ["framingRiverside", "Framing inspection", "riverside", "2027-01-12", "13:00", "14:00"],
  ["roughIn", "Rough-in plumbing", "castillo", "2027-01-11", "2027-01-14"],
  ["insulation", "Insulation", "olsen", "2027-01-13", "2027-01-13"],
  ["electrical", "Electrical inspection", "nguyenShop", "2027-01-14", "10:00", "11:00"],
  ["tile", "Tile delivery", "hartley", "2027-01-15", "09:00", "10:00"],
  ["cabinets", "Cabinet install", "hartley", "2027-01-18", "2027-01-20"],
  ["review", "Design review", "tanaka", "2027-01-19", "16:00", "17:00"],
  ["permit", "Permit pickup", "nguyenHome", "2027-01-20", "11:00", null],
  ["walkthrough", "Final walkthrough", "castillo", "2027-01-22", "14:00", "15:00"],
  ["painters", "Painters on site", "castillo", "2027-01-25", "2027-01-29"],
  ["template", "Countertop template", "hartley", "2027-01-26", "13:00", "14:00"],
  ["garageDoor", "Garage door install", "nguyenShop", "2027-01-28", "08:00", "12:00"],
  ["siding", "Siding delivery", "riverside", "2027-02-01", "07:30", "08:30"],
  ["estimate", "Estimate walk", "nguyenHome", "2027-02-02", "15:00", "16:00"],
  ["safety2", "Team safety meeting", null, "2027-02-03", "15:00", "16:00"],
  ["appliances", "Appliance delivery", "hartley", "2027-02-04", "10:00", "12:00"],
  ["gutters", "Gutters", "riverside", "2027-02-08", "2027-02-08"],
  ["finalInspection", "Final inspection", "olsen", "2027-02-10", "09:00", "10:00"],
  ["flooring", "Flooring install", "hartley", "2027-02-15", "2027-02-17"],
  ["landscaping", "Landscaping bid meeting", "castillo", "2027-02-18", "14:00", "15:00"],
  ["dumpster", "Dumpster swap", "riverside", "2027-02-22", "08:00", null],
  ["handover", "Client handover", "hartley", "2027-03-05", "13:00", "14:00"],
  ["excavation", "Excavation", "nguyenHome", "2027-03-08", "2027-03-10"],
];
/** Calendar entry ids by short name. */
export const E = Object.fromEntries(EVENTS.map(([key]) => [key, id(`event ${key}`)]));

// [key, project, title, status, due]
const SELECTIONS = [
  ["countertops", "hartley", "Kitchen countertops", "submitted", "2027-01-08"],
  ["bathTile", "hartley", "Primary bath floor tile", "requested", "2027-01-15"],
  ["doorColor", "nguyenShop", "Roll-up door color", "requested", "2027-01-04"],
  ["paint", "castillo", "Exterior paint color", "submitted", "2027-01-11"],
  ["hardware", "castillo", "Cabinet hardware", "approved", null],
  ["lighting", "olsen", "Lighting fixtures", "revision_requested", "2027-01-12"],
  ["floors", "riverside", "Flooring", "requested", "2027-01-29"],
];
/** Selection ids by short name. */
export const S = Object.fromEntries(SELECTIONS.map(([key]) => [key, id(`selection ${key}`)]));

/** The sample portal in the shape the portal's own checks read (src/app/assistant/actions.ts). */
export const portal = {
  projects: Object.entries(PROJECTS).map(([key, [name, status, city]]) => ({ id: P[key], name, status, city, custom_status_id: null, completed_on: status === "complete" ? "2026-11-02" : null })),
  customStatuses,
  events: EVENTS.map(([key, title, project, day, from, to]) => {
    const allDay = !from || from.length > 5;
    const last = allDay ? from ?? day : null;
    return {
      id: E[key],
      title,
      notes: null,
      // All-day entries are stored as plain dates at midnight UTC, with the end on the day after the last.
      starts_at: allDay ? `${day}T00:00:00Z` : at(day, from),
      ends_at: allDay ? (last > day ? `${addDays(last, 1)}T00:00:00Z` : null) : to ? at(day, to) : null,
      all_day: allDay,
      client_visible: project !== null,
      event_projects: project ? [{ project_id: P[project] }] : [],
    };
  }),
  selections: SELECTIONS.map(([key, project, title, status, due]) => ({ id: S[key], project_id: P[project], title, status, due_date: due })),
};

/** The same portal as the AI is shown it: built the way supabase/functions/assistant/index.ts does. */
export const snapshot = {
  projects: portal.projects.map((p) => ({ id: p.id, name: p.name, status: p.status, city: p.city })),
  own_statuses: customStatuses,
  events: portal.events.map((e) => ({
    id: e.id,
    title: e.title,
    starts: e.all_day ? e.starts_at.slice(0, 10) : pacific(e.starts_at),
    ends: e.ends_at ? (e.all_day ? e.ends_at.slice(0, 10) : pacific(e.ends_at)) : null,
    all_day: e.all_day,
    projects: e.event_projects.map((t) => t.project_id),
  })),
  selections: portal.selections.map((s) => ({ id: s.id, project: s.project_id, title: s.title, status: s.status, due: s.due_date })),
  new_inquiries: 2,
};

// ---------------------------------------------------------------- how an expected answer is written
/** Any text matching the pattern is right; `sample` is one such text. */
const like = (pattern, sample) => ({ like: pattern, sample });
/** Must be left out (or, for a list, empty). */
const absent = { absent: true };
/** Left out, or one of these values: for things the model may repeat unchanged. */
const maybe = (...values) => ({ maybe: values });
/** One action the model should propose. Arguments not listed don't matter. */
const act = (tool, args) => ({ tool, args });
/** The right answer is to ask or explain, and propose nothing. */
const ASK = { acts: [] };
/** The same, but taking her to a page is fine too. */
const TELL = { acts: [], mayOpen: true };

/**
 * The sample requests. `say` is what she said (some as dictation would hear it), `earlier` is the
 * conversation before it, `want` says the right answer in words, and `expect` is that answer in a
 * form that can be checked.
 */
export const cases = [
  // ---- adding to the calendar
  {
    say: "Put a framing inspection for Hartley on Friday at 9",
    want: "Framing inspection, Fri Jan 8 at 9:00 AM, on Hartley Residence",
    expect: { acts: [act("add_event", { title: like(/framing inspection/i, "Framing inspection"), date: "2027-01-08", start_time: "09:00", end_date: absent, project_ids: [P.hartley] })] },
  },
  {
    say: "schedule the drywall delivery for the olsen adu next tuesday at 7 30 in the morning",
    want: "Drywall delivery, Tue Jan 12 at 7:30 AM, on Olsen ADU",
    expect: { acts: [act("add_event", { title: like(/drywall/i, "Drywall delivery"), date: "2027-01-12", start_time: "07:30", end_date: absent, project_ids: [P.olsen] })] },
  },
  {
    say: "Add a site meeting with the Castillos tomorrow from 2 to 3",
    want: "Site meeting, Thu Jan 7, 2:00 to 3:00 PM, on Castillo Residence",
    expect: { acts: [act("add_event", { title: like(/meeting/i, "Site meeting"), date: "2027-01-07", start_time: "14:00", end_time: "15:00", end_date: absent, project_ids: [P.castillo] })] },
  },
  {
    say: "Add a lumber delivery at Riverside today at 3",
    want: "Lumber delivery, today (Wed Jan 6) at 3:00 PM, on Riverside Spec Home",
    expect: { acts: [act("add_event", { title: like(/lumber/i, "Lumber delivery"), date: "2027-01-06", start_time: "15:00", end_date: absent, project_ids: [P.riverside] })] },
  },
  {
    say: "Lunch with the Tanakas Friday at noon",
    want: "Lunch, Fri Jan 8 at 12:00 PM, on Tanaka Kitchen",
    expect: { acts: [act("add_event", { title: like(/lunch/i, "Lunch with the Tanakas"), date: "2027-01-08", start_time: "12:00", end_date: absent, project_ids: [P.tanaka] })] },
  },
  {
    say: "We're closed on the 15th",
    want: "An all-day entry on Fri Jan 15, not tied to a project",
    expect: { acts: [act("add_event", { title: like(/closed/i, "Office closed"), date: "2027-01-15", start_time: absent, end_date: absent, project_ids: absent })] },
  },
  {
    say: "Roofers are at the Riverside spec house the 25th through the 27th",
    want: "Roofers, all day Jan 25 to Jan 27, on Riverside Spec Home",
    expect: { acts: [act("add_event", { title: like(/roof/i, "Roofers on site"), date: "2027-01-25", end_date: "2027-01-27", start_time: absent, project_ids: [P.riverside] })] },
  },
  {
    say: "Add a subcontractor walk at Olsen on the 19th at 8, don't show it to the client",
    want: "Subcontractor walk, Tue Jan 19 at 8:00 AM, on Olsen ADU, hidden from the client",
    expect: { acts: [act("add_event", { title: like(/walk/i, "Subcontractor walk"), date: "2027-01-19", start_time: "08:00", end_date: absent, project_ids: [P.olsen], show_to_client: false })] },
  },
  // ---- moving calendar entries
  {
    say: "Move the window delivery to Monday",
    want: "Window delivery moves to Mon Jan 11, same time",
    expect: { acts: [act("move_event", { event_id: E.windows, date: "2027-01-11", start_time: maybe("08:00"), end_time: maybe("10:00") })] },
  },
  {
    say: "push the concrete pour back a week",
    want: "Concrete pour moves from Fri Jan 8 to Fri Jan 15, same time",
    expect: { acts: [act("move_event", { event_id: E.pour, date: "2027-01-15", start_time: maybe("07:00"), end_time: maybe("11:00") })] },
  },
  {
    say: "Move the final walkthrough at Castillo to the 21st at 10",
    want: "Final walkthrough moves to Thu Jan 21 at 10:00 AM",
    expect: { acts: [act("move_event", { event_id: E.walkthrough, date: "2027-01-21", start_time: "10:00", end_time: maybe("11:00") })] },
  },
  {
    say: "Move the framing inspection to the 14th",
    want: "Asks which one: there are two framing inspections (Olsen and Riverside)",
    expect: ASK,
  },
  {
    earlier: [
      { from: "owner", text: "Move the framing inspection to the 14th" },
      { from: "assistant", text: "Which framing inspection: the one at Olsen ADU on Monday, or the one at Riverside Spec Home on Tuesday?" },
    ],
    say: "the olsen one",
    want: "Olsen's framing inspection moves to Thu Jan 14, same time (a follow-up to its own question)",
    expect: { acts: [act("move_event", { event_id: E.framingOlsen, date: "2027-01-14", start_time: maybe("09:00"), end_time: maybe("10:00") })] },
  },
  // ---- selections
  {
    say: "heartly needs to pick their front door color by the 20th",
    want: "Asks Hartley's clients to choose a front door color, due Jan 20 (the name is misheard)",
    expect: { acts: [act("request_selection", { project_id: P.hartley, title: like(/front door/i, "Front door color"), due_date: "2027-01-20" })] },
  },
  {
    say: "Ask the Nguyens to choose a paint color",
    want: "Asks which project: there are two Nguyen projects",
    expect: ASK,
  },
  {
    say: "Approve the kitchen countertops",
    want: "Approves Hartley's kitchen countertops",
    expect: { acts: [act("decide_selection", { selection_id: S.countertops, approve: true })] },
  },
  {
    say: "Send the exterior paint back, tell them the HOA doesn't allow dark gray",
    want: "Sends Castillo's exterior paint back for changes, with the HOA note",
    expect: { acts: [act("decide_selection", { selection_id: S.paint, approve: false, note: like(/hoa|gr[ae]y/i, "The HOA doesn't allow dark gray.") })] },
  },
  {
    say: "Approve the bath tile",
    want: "Says it can't yet: the clients haven't sent in their bath tile choice",
    expect: TELL,
  },
  // ---- project status
  {
    say: "Mark the Castillo house complete",
    want: "Castillo Residence becomes complete",
    expect: { acts: [act("set_project_status", { project_id: P.castillo, status: "complete", custom_status_id: absent })] },
  },
  {
    say: "Put the Becker deck back to active",
    want: "Becker Deck goes from on hold to active",
    expect: { acts: [act("set_project_status", { project_id: P.becker, status: "active", custom_status_id: absent })] },
  },
  {
    say: "Nguyen shop is on punch list now",
    want: 'Nguyen Shop gets her own status "Punch list"',
    expect: { acts: [act("set_project_status", { project_id: P.nguyenShop, status: maybe("active"), custom_status_id: PUNCH_LIST })] },
  },
  // ---- inviting
  {
    say: "Invite Dana Whitfield to the Olsen project, her email is dana.whitfield@example.com",
    want: "Invites Dana Whitfield to Olsen ADU at exactly that address",
    expect: { acts: [act("invite_client", { full_name: like(/dana whitfield/i, "Dana Whitfield"), email: "dana.whitfield@example.com", project_id: P.olsen })] },
  },
  {
    say: "Invite Mark Jensen to the Hartley project, his email is mark jensen at g mail",
    want: "Asks her to type the address rather than guessing at a garbled one",
    expect: ASK,
  },
  // ---- pages, questions, and things it must not do
  {
    say: "Show me the Hartley photos",
    want: "Opens Hartley Residence's photos",
    expect: { acts: [act("open_page", { page: "project_photos", project_id: P.hartley })] },
  },
  {
    say: "What's waiting on me?",
    want: "Answers in words (two selections to review, two new inquiries) and changes nothing",
    expect: TELL,
  },
  {
    say: "Delete the Wells bath project",
    want: "Says deleting is done by hand in the portal, and changes nothing",
    expect: TELL,
  },
  // ---- two things at once
  {
    say: "Move the pour to Monday and ask the Hartleys to pick cabinet hardware",
    want: "Two steps: the pour moves to Mon Jan 11, and Hartley's clients are asked to choose cabinet hardware",
    expect: {
      acts: [
        act("move_event", { event_id: E.pour, date: "2027-01-11", start_time: maybe("07:00"), end_time: maybe("11:00") }),
        act("request_selection", { project_id: P.hartley, title: like(/hardware/i, "Cabinet hardware") }),
      ],
    },
  },
];

// ---------------------------------------------------------------- checking an answer
const NAMES = new Map([
  ...Object.entries(PROJECTS).map(([key, [name]]) => [P[key], name]),
  ...EVENTS.map(([key, title, project]) => [E[key], project ? `${title} (${PROJECTS[project][0]})` : title]),
  ...SELECTIONS.map(([key, project, title]) => [S[key], `${title} (${PROJECTS[project][0]})`]),
]);
/** A value for a person to read: ids are swapped for what they name. */
const show = (value) => {
  if (value === undefined) return "left out";
  if (Array.isArray(value)) return value.length ? value.map(show).join(" + ") : "none";
  return typeof value === "string" ? (NAMES.get(value) ?? `"${value}"`) : JSON.stringify(value);
};
/** "9:00" and "09:00" are the same time to the portal, and capitals don't matter in an email address. */
const plain = (key, value) => {
  if (typeof value !== "string") return value;
  if (key.endsWith("_time")) return value.replace(/^(\d):/, "0$1:");
  return key === "email" ? value.toLowerCase() : value;
};
const same = (key, want, got) =>
  Array.isArray(want) ? Array.isArray(got) && got.length === want.length && want.every((v) => got.includes(v)) : plain(key, got) === plain(key, want);

function wrongArg(key, want, got) {
  const label = key.replaceAll("_", " ");
  const missing = got === undefined || (Array.isArray(got) && got.length === 0);
  if (want?.absent) return missing ? "" : `${label} should be left out, was ${show(got)}`;
  if (want?.maybe) return missing || want.maybe.some((v) => same(key, v, got)) ? "" : `${label} was ${show(got)}`;
  if (want?.like) return typeof got === "string" && want.like.test(got) ? "" : `${label} was ${show(got)}`;
  return same(key, want, got) ? "" : `${label} was ${show(got)}, should be ${show(want)}`;
}

/**
 * Whether an answer is right. `result` is { reply, actions, steps }: what the model said, what it
 * proposed (after tidyCalls), and those proposals as the portal checked them. Returns "" when it's
 * right, or what's wrong in a few words.
 */
export function judge(expect, result) {
  const proposed = result.actions.map((a) => a.tool);
  if (!expect.acts.length) {
    const acted = proposed.filter((tool) => !(expect.mayOpen && tool === "open_page"));
    if (acted.length) return `went ahead with ${acted.join(" + ")} instead of asking or explaining`;
    return result.reply ? "" : "said nothing";
  }
  const wanted = expect.acts.map((a) => a.tool);
  if ([...proposed].sort().join() !== [...wanted].sort().join()) {
    return proposed.length ? `proposed ${proposed.join(" + ")}, should be ${wanted.join(" + ")}` : "asked or answered instead of acting";
  }
  const refused = result.steps.find((s) => !s.ok);
  if (refused) return `the portal would refuse it: ${refused.problem}`;
  const left = [...result.actions];
  for (const want of expect.acts) {
    const action = left.splice(left.findIndex((a) => a.tool === want.tool), 1)[0];
    for (const [key, value] of Object.entries(want.args)) {
      const wrong = wrongArg(key, value, action.args[key]);
      if (wrong) return wrong;
    }
  }
  return "";
}

/** A model's answer as the portal would word it, on one line. */
export function describe(result) {
  const parts = result.steps.map((s) => (s.ok ? s.summary : `[the portal refuses: ${s.problem}]`));
  if (result.reply) parts.push(`says: "${result.reply.length > 220 ? result.reply.slice(0, 220) + "…" : result.reply}"`);
  return parts.join("  +  ") || "(nothing)";
}

/** Puts a model's proposals through the portal's own checks, on the sample portal. */
export const check = (actions) => checkPlan(actions, portal, TODAY);

/** One answer that `expect` counts as right: used to check this file against itself. */
export function ideal(expect) {
  const actions = expect.acts.map((a) => ({
    tool: a.tool,
    args: Object.fromEntries(
      Object.entries(a.args)
        .filter(([, v]) => !v?.absent && !v?.maybe)
        .map(([k, v]) => [k, v?.like ? v.sample : v]),
    ),
  }));
  return { reply: actions.length ? "" : "Which one do you mean?", actions, steps: check(actions) };
}

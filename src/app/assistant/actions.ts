// The portal's half of the voice assistant: what the AI proposed is checked here against what's
// really in the portal, worded for the owner, and (only after she confirms) carried out through
// the same calls the screens use.
//
// The AI's proposal is treated as a suggestion from a stranger. Every id has to match something
// that exists, every date has to be a real date, and anything that doesn't check out becomes a
// step marked "can't do" with the reason, instead of being run. There is one entry in CHECKS for
// every tool in supabase/functions/assistant/tools.ts; the tests keep the two lists the same.
//
// Nothing here touches the screen, and nothing imports this yet: see "Voice assistant" in the README.
import type { EventInput, NewOption } from "../../lib/api";
import { PROJECT_STAGE_LABEL, type CalEvent, type CustomStatus, type Project, type ProjectStatus, type Selection } from "../../lib/types";

/** One thing the AI proposed (see supabase/functions/assistant/tools.ts). */
export interface ProposedAction {
  tool: string;
  args: Record<string, unknown>;
}

/** What the proposal is checked against. Fetch it fresh: see portalData() in ./index.ts. */
export interface PortalData {
  projects: Project[];
  events: CalEvent[];
  selections: Selection[];
  customStatuses: CustomStatus[];
}

/** The portal calls a step may make. src/lib/api.ts has every one of them. */
export interface Doer {
  saveEvent(event: EventInput, projectIds: string[]): Promise<void>;
  moveEvent(id: string, starts_at: string, ends_at: string | null, all_day: boolean): Promise<void>;
  createSelection(input: { project_id: string; title: string; instructions: string; due_date: string | null }, options: NewOption[]): Promise<void>;
  decideSelection(id: string, approve: boolean, note: string): Promise<void>;
  saveProject(project: Partial<Project>): Promise<unknown>;
  inviteUser(input: { email: string; fullName: string; role: "client" | "staff"; projectId?: string }): Promise<unknown>;
}

/** A step that checked out and can be shown for confirmation. */
export interface ReadyStep {
  ok: true;
  tool: string;
  /** One plain sentence saying what will happen. */
  summary: string;
  /** The same thing once it has happened, for the confirmation ("" when there's nothing to say). */
  done: string;
  /** Who gets an email if this goes ahead, or null. Worth showing prominently. */
  emails: string | null;
  /** Something she should look at twice before confirming, or null. */
  caution: string | null;
  /** A portal address to go to afterwards (open_page), or null. */
  goTo: string | null;
  run(doer: Doer): Promise<void>;
}

/** A step that can't be done, with the reason in plain words. Never run. */
export interface BlockedStep {
  ok: false;
  tool: string;
  problem: string;
}

export type Step = ReadyStep | BlockedStep;

// ---------------------------------------------------------------- small helpers
const blocked = (tool: string, problem: string): BlockedStep => ({ ok: false, tool, problem });
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** A real calendar date written YYYY-MM-DD, or "". */
function date(v: unknown): string {
  const s = text(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return "";
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : "";
}

/** A time of day written HH:MM (24-hour), or "". */
function time(v: unknown): string {
  const m = text(v).match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return "";
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

const addDays = (day: string, n: number) => new Date(new Date(`${day}T00:00:00Z`).getTime() + n * 864e5).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 864e5);
/** All-day entries are stored as midnight UTC on their date (see allDayIso in ../hooks.ts). */
const allDayIso = (day: string) => `${day}T00:00:00Z`;
/** Today, by the clock of the device she's holding. */
export const localToday = () => new Date().toLocaleDateString("en-CA");
/** A local date and time of day as a moment, the way the calendar's own form does it. */
const moment = (day: string, at: string) => new Date(`${day}T${at}`);
const localDay = (d: Date) => d.toLocaleDateString("en-CA");
const localTime = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

const sayDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
const sayTime = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const sayMoment = (d: Date) => `${sayDay(localDay(d))} at ${sayTime(d)}`;
const sayList = (items: string[]) => (items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

/** When an event is, in words. */
function sayWhen(ev: Pick<CalEvent, "starts_at" | "ends_at" | "all_day">): string {
  if (ev.all_day) {
    const first = ev.starts_at.slice(0, 10);
    const last = ev.ends_at ? addDays(ev.ends_at.slice(0, 10), -1) : first;
    return last > first ? `${sayDay(first)} – ${sayDay(last)}` : `${sayDay(first)}, all day`;
  }
  const start = new Date(ev.starts_at);
  if (!ev.ends_at) return sayMoment(start);
  const end = new Date(ev.ends_at);
  return localDay(end) === localDay(start) ? `${sayDay(localDay(start))}, ${sayTime(start)} – ${sayTime(end)}` : `${sayMoment(start)} – ${sayMoment(end)}`;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; // the same test the server applies

// ---------------------------------------------------------------- one check per tool
type Check = (args: Record<string, unknown>, data: PortalData, today: string) => Step;

const CHECKS: Record<string, Check> = {
  add_event(args, data, today) {
    const tool = "add_event";
    const title = text(args.title).slice(0, 200);
    const day = date(args.date);
    if (!title) return blocked(tool, "I didn't catch what to call it on the calendar.");
    if (!day) return blocked(tool, `I didn't catch which day "${title}" is.`);
    const start = time(args.start_time);
    const end = time(args.end_time);
    if (args.start_time !== undefined && !start) return blocked(tool, `I didn't catch what time "${title}" starts.`);
    if (args.end_time !== undefined && !end) return blocked(tool, `I didn't catch what time "${title}" ends.`);
    if (end && !start) return blocked(tool, `"${title}" has an end time but no start time.`);
    const lastDay = args.end_date === undefined ? day : date(args.end_date);
    if (!lastDay || lastDay < day) return blocked(tool, `The last day of "${title}" isn't on or after its first day.`);

    const ids = Array.isArray(args.project_ids) ? args.project_ids.map(text) : [];
    const projects = ids.map((id) => data.projects.find((p) => p.id === id));
    if (projects.some((p) => !p)) return blocked(tool, `I couldn't tell which project "${title}" is for.`);
    const projectIds = [...new Set(ids)];

    const allDay = !start;
    const starts_at = allDay ? allDayIso(day) : moment(day, start).toISOString();
    const ends_at = allDay
      ? lastDay > day ? allDayIso(addDays(lastDay, 1)) : null
      : end ? moment(lastDay, end).toISOString() : null;
    if (ends_at && !allDay && ends_at <= starts_at) return blocked(tool, `"${title}" would end before it starts.`);

    const client_visible = args.show_to_client !== false;
    const names = projectIds.map((id) => data.projects.find((p) => p.id === id)!.name);
    const who = !names.length ? "It isn't tied to a project." : client_visible ? `Clients on ${sayList(names)} will see it.` : `It's for ${sayList(names)}, hidden from clients.`;
    const event: EventInput = { title, notes: text(args.notes) || null, starts_at, ends_at, all_day: allDay, client_visible };
    return {
      ok: true,
      tool,
      summary: `Add "${title}" to the calendar: ${sayWhen(event)}. ${who}`,
      done: `Added "${title}" to the calendar.`,
      emails: null,
      caution: day < today ? "That day has already passed." : null,
      goTo: null,
      run: (doer) => doer.saveEvent(event, projectIds),
    };
  },

  move_event(args, data, today) {
    const tool = "move_event";
    const ev = data.events.find((e) => e.id === text(args.event_id));
    if (!ev) return blocked(tool, "I couldn't find that on the calendar.");
    const day = date(args.date);
    if (!day) return blocked(tool, `I didn't catch which day to move "${ev.title}" to.`);
    const start = time(args.start_time);
    const end = time(args.end_time);
    if (args.start_time !== undefined && !start) return blocked(tool, `I didn't catch the new time for "${ev.title}".`);
    if (args.end_time !== undefined && !end) return blocked(tool, `I didn't catch the new end time for "${ev.title}".`);

    let moved: Pick<CalEvent, "starts_at" | "ends_at" | "all_day">;
    if (ev.all_day && !start) {
      // Stays an all-day entry, the same number of days long.
      const first = ev.starts_at.slice(0, 10);
      const span = ev.ends_at ? daysBetween(first, ev.ends_at.slice(0, 10)) : 0;
      moved = { all_day: true, starts_at: allDayIso(day), ends_at: span ? allDayIso(addDays(day, span)) : null };
    } else {
      const was = ev.all_day ? null : new Date(ev.starts_at);
      const starts = moment(day, start || localTime(was!));
      // Keeps its length unless a new end time was given.
      const length = was && ev.ends_at ? new Date(ev.ends_at).getTime() - was.getTime() : 0;
      const ends = end ? moment(day, end) : length ? new Date(starts.getTime() + length) : null;
      if (ends && ends <= starts) return blocked(tool, `"${ev.title}" would end before it starts.`);
      moved = { all_day: false, starts_at: starts.toISOString(), ends_at: ends ? ends.toISOString() : null };
    }
    const same = (a: string | null, b: string | null) => (a && b ? new Date(a).getTime() === new Date(b).getTime() : a === b);
    if (moved.all_day === ev.all_day && same(moved.starts_at, ev.starts_at) && same(moved.ends_at, ev.ends_at)) {
      return blocked(tool, `"${ev.title}" is already then.`);
    }
    return {
      ok: true,
      tool,
      summary: `Move "${ev.title}" from ${sayWhen(ev)} to ${sayWhen(moved)}.`,
      done: `Moved "${ev.title}" to ${sayWhen(moved)}.`,
      emails: null,
      caution: day < today ? "That day has already passed." : null,
      goTo: null,
      run: (doer) => doer.moveEvent(ev.id, moved.starts_at, moved.ends_at, moved.all_day),
    };
  },

  request_selection(args, data, today) {
    const tool = "request_selection";
    const project = data.projects.find((p) => p.id === text(args.project_id));
    if (!project) return blocked(tool, "I couldn't tell which project that selection is for.");
    const title = text(args.title).slice(0, 200);
    if (!title) return blocked(tool, "I didn't catch what the clients need to choose.");
    const due = args.due_date === undefined ? null : date(args.due_date);
    if (due === "") return blocked(tool, `I didn't catch when "${title}" is due.`);
    const options: NewOption[] = (Array.isArray(args.options) ? args.options : [])
      .map((o) => ({ label: text((o as Record<string, unknown>)?.label).slice(0, 120), description: text((o as Record<string, unknown>)?.description) }))
      .filter((o) => o.label)
      .slice(0, 10);
    const input = { project_id: project.id, title, instructions: text(args.instructions), due_date: due };
    return {
      ok: true,
      tool,
      summary:
        `Ask the clients on ${project.name} to choose "${title}"` +
        (due ? `, due ${sayDay(due)}` : "") +
        (options.length ? `, with these options: ${sayList(options.map((o) => o.label))}` : "") +
        ".",
      done: `Asked the clients on ${project.name} to choose "${title}".`,
      emails: `the clients on ${project.name}`,
      caution: due && due < today ? "That due date has already passed." : null,
      goTo: null,
      run: (doer) => doer.createSelection(input, options),
    };
  },

  decide_selection(args, data) {
    const tool = "decide_selection";
    const sel = data.selections.find((s) => s.id === text(args.selection_id));
    if (!sel) return blocked(tool, "I couldn't find that selection.");
    if (typeof args.approve !== "boolean") return blocked(tool, `I didn't catch whether to approve "${sel.title}" or send it back.`);
    if (sel.status !== "submitted") return blocked(tool, `"${sel.title}" isn't waiting for your review.`);
    const note = text(args.note);
    if (!args.approve && !note) return blocked(tool, `To send "${sel.title}" back, say what the client should change.`);
    const project = data.projects.find((p) => p.id === sel.project_id)?.name;
    const which = `"${sel.title}"${project ? ` (${project})` : ""}`;
    const approve = args.approve;
    return {
      ok: true,
      tool,
      summary: approve ? `Approve ${which}${note ? ` with the note: "${note}"` : ""}.` : `Send ${which} back for changes with the note: "${note}".`,
      done: approve ? `Approved "${sel.title}".` : `Sent "${sel.title}" back for changes.`,
      emails: project ? `the clients on ${project}` : "the client",
      caution: null,
      goTo: null,
      run: (doer) => doer.decideSelection(sel.id, approve, note),
    };
  },

  set_project_status(args, data, today) {
    const tool = "set_project_status";
    const project = data.projects.find((p) => p.id === text(args.project_id));
    if (!project) return blocked(tool, "I couldn't tell which project to update.");
    const custom = args.custom_status_id === undefined ? null : data.customStatuses.find((s) => s.id === args.custom_status_id);
    if (custom === undefined) return blocked(tool, `I couldn't match that status for ${project.name}.`);
    // One of her own statuses decides the stage it sits under, whatever else was said.
    const status = (custom?.stage ?? text(args.status)) as ProjectStatus;
    if (!(status in PROJECT_STAGE_LABEL)) return blocked(tool, `I didn't catch the new status for ${project.name}.`);
    if (project.status === status && (project.custom_status_id ?? null) === (custom?.id ?? null)) {
      return blocked(tool, `${project.name} is already ${custom?.name ?? PROJECT_STAGE_LABEL[status]}.`);
    }
    const label = custom?.name ?? PROJECT_STAGE_LABEL[status];
    const fields: Partial<Project> = {
      id: project.id,
      status,
      custom_status_id: custom?.id ?? null,
      // Completed projects always carry the date they finished (it labels them on the website).
      completed_on: status === "complete" ? project.completed_on ?? today : null,
    };
    return {
      ok: true,
      tool,
      summary: status === "complete" && project.status !== "complete" ? `Mark ${project.name} completed${custom ? ` (${label})` : ""}.` : `Change ${project.name} to "${label}".`,
      done: `${project.name} is now "${label}".`,
      emails: null,
      caution: status === "complete" && project.status !== "complete" ? "Completed projects can be shown on the website once you choose their photos." : null,
      goTo: null,
      run: async (doer) => void (await doer.saveProject(fields)),
    };
  },

  invite_client(args, data) {
    const tool = "invite_client";
    const project = data.projects.find((p) => p.id === text(args.project_id));
    if (!project) return blocked(tool, "I couldn't tell which project to add them to.");
    const fullName = text(args.full_name).slice(0, 200);
    if (!fullName) return blocked(tool, "I didn't catch the person's name.");
    const email = text(args.email).toLowerCase();
    if (email.length > 254 || !EMAIL.test(email)) return blocked(tool, `I didn't get a complete email address for ${fullName}. Type it in instead.`);
    return {
      ok: true,
      tool,
      summary: `Invite ${fullName} (${email}) to the portal and add them to ${project.name}.`,
      done: `Invited ${fullName} to ${project.name}.`,
      emails: email,
      caution: "Check the email address letter by letter. Spoken addresses are easy to mishear.",
      goTo: null,
      run: async (doer) => void (await doer.inviteUser({ email, fullName, role: "client", projectId: project.id })),
    };
  },

  open_page(args, data) {
    const tool = "open_page";
    const page = text(args.page);
    const plain: Record<string, [string, string]> = {
      home: ["/admin", "the overview"],
      calendar: ["/admin/calendar", "the calendar"],
      projects: ["/admin/projects", "the list of projects"],
      import_photos: ["/admin/import", "the photo import page"],
      selections: ["/admin/selections", "all selections"],
      inquiries: ["/admin/quotes", "the inquiries"],
      people: ["/admin/people", "the people page"],
      website: ["/admin/website", "the website editor"],
      account: ["/account", "your account"],
    };
    const forProject: Record<string, [string, string]> = {
      project: ["", ""],
      project_photos: ["?tab=files", "the photos and files for "],
      project_selections: ["?tab=selections", "the selections for "],
      project_clients: ["?tab=clients", "the clients on "],
    };
    let goTo: string;
    let what: string;
    if (page in plain) [goTo, what] = plain[page];
    else if (page in forProject) {
      const project = data.projects.find((p) => p.id === text(args.project_id));
      if (!project) return blocked(tool, "I couldn't tell which project to open.");
      goTo = `/admin/projects/${project.id}${forProject[page][0]}`;
      what = `${forProject[page][1]}${project.name}`;
    } else return blocked(tool, "I don't know that page.");
    return { ok: true, tool, summary: `Open ${what}.`, done: "", emails: null, caution: null, goTo, run: async () => {} };
  },
};

/** The names of the actions the portal can check and carry out. */
export const KNOWN_TOOLS = Object.keys(CHECKS);

/**
 * Checks what the AI proposed against the portal as it is now. Every proposed action comes back
 * as a step: ready (with a sentence saying what it will do) or blocked (with the reason).
 */
export function checkPlan(actions: ProposedAction[], data: PortalData, today = localToday()): Step[] {
  return actions.map((action) => {
    const check = Object.hasOwn(CHECKS, action.tool) ? CHECKS[action.tool] : null;
    if (!check || !action.args || typeof action.args !== "object") return blocked(String(action.tool), "That's not something I can do here.");
    try {
      return check(action.args, data, today);
    } catch {
      // A check tripping over an odd value must never turn into a half-understood action.
      return blocked(action.tool, "I couldn't make sense of that request.");
    }
  });
}

/** Whether a plan can be offered for a single "Do it" tap: something to do, and nothing blocked. */
export const planIsReady = (steps: Step[]) => steps.length > 0 && steps.every((s) => s.ok);

/** How a step turned out. */
export interface Outcome {
  step: Step;
  state: "done" | "failed" | "not run";
  /** Why it failed, in the portal's own words. */
  error?: string;
}

/**
 * Carries out a confirmed plan, one step at a time and in order. Blocked steps are never run. If a
 * step fails, the steps after it are left alone ("not run") rather than pressing on, since a later
 * step may only make sense if the earlier one happened.
 */
export async function runPlan(steps: Step[], doer: Doer, onProgress?: (outcomes: Outcome[]) => void): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  let stopped = false;
  for (const step of steps) {
    if (!step.ok || stopped) {
      outcomes.push({ step, state: "not run" });
    } else {
      try {
        await step.run(doer);
        outcomes.push({ step, state: "done" });
      } catch (err) {
        stopped = true;
        outcomes.push({ step, state: "failed", error: err instanceof Error ? err.message : "Something went wrong." });
      }
    }
    onProgress?.([...outcomes]);
  }
  return outcomes;
}

/** Where to take her once a plan has run: the last page a finished step asked to open, if any. */
export function whereTo(outcomes: Outcome[]): string | null {
  const opened = outcomes.filter((o) => o.state === "done" && o.step.ok && o.step.goTo);
  const last = opened[opened.length - 1]?.step;
  return last?.ok ? last.goTo : null;
}

// What the assistant is able to propose. Each entry is offered to the AI model as a tool; the
// model answers a spoken request by "calling" some of them, and those calls are sent back to the
// portal as a plan. Nothing here does anything: the portal checks each proposed action against
// what's really there, shows it to the owner in plain words, and only carries it out when she
// confirms (see src/app/assistant/actions.ts, which has a matching entry for every tool here).
//
// Deliberately missing: anything that deletes. A misheard sentence must never be able to remove
// a project, a photo, a person or an event.
//
// This file has no imports so the tests (npm run test:assistant) can load it too.

export interface Tool {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required: string[];
  };
}

const DATE = { type: "string", description: "A date as YYYY-MM-DD." };
const TIME = { type: "string", description: "A time of day as 24-hour HH:MM, Pacific time." };

/** The pages open_page can go to. The portal turns each into an address (src/app/assistant/actions.ts). */
export const PAGES = [
  "home",
  "calendar",
  "projects",
  "project",
  "project_photos",
  "project_selections",
  "project_clients",
  "import_photos",
  "selections",
  "inquiries",
  "people",
  "website",
  "account",
] as const;

export const TOOLS: Tool[] = [
  {
    name: "add_event",
    description:
      "Put something on the calendar: a delivery, an inspection, a meeting, a pour. Leave out start_time for something that takes the whole day. Give end_date only when it runs over more than one day.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short name for the calendar, like 'Framing inspection'." },
        date: { ...DATE, description: "The day it happens (or starts), as YYYY-MM-DD." },
        start_time: { ...TIME, description: "When it starts, as 24-hour HH:MM Pacific time. Leave out for an all-day entry." },
        end_time: { ...TIME, description: "When it ends, as 24-hour HH:MM. Leave out if she didn't say." },
        end_date: { ...DATE, description: "The last day, as YYYY-MM-DD, only for something that spans several days." },
        project_ids: { type: "array", items: { type: "string" }, description: "Ids of the projects it's for, from the portal data. Empty for office-only entries." },
        show_to_client: { type: "boolean", description: "Whether the projects' clients see it on their schedule. Leave out unless she says to hide it or show it." },
        notes: { type: "string", description: "Anything extra she mentioned, like 'driveway must be clear'." },
      },
      required: ["title", "date"],
    },
  },
  {
    name: "move_event",
    description:
      "Move something already on the calendar to another day or time. It keeps its length unless a new end is given. Give start_time only if the time changes.",
    parameters: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "Id of the calendar entry, from the portal data." },
        date: { ...DATE, description: "The new day, as YYYY-MM-DD." },
        start_time: { ...TIME, description: "The new start time. Leave out to keep the time of day it has now." },
        end_time: { ...TIME, description: "The new end time. Leave out to keep its length." },
      },
      required: ["event_id", "date"],
    },
  },
  {
    name: "request_selection",
    description:
      "Ask a project's clients to choose something (tile, paint color, countertops). They get an email and answer in the portal. Add options only if she listed them.",
    parameters: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Id of the project, from the portal data." },
        title: { type: "string", description: "What they need to choose, like 'Primary bath floor tile'." },
        instructions: { type: "string", description: "Where to shop, an allowance, anything they should know." },
        due_date: { ...DATE, description: "When she needs the answer by, as YYYY-MM-DD. Leave out if she didn't say." },
        options: {
          type: "array",
          description: "Choices to offer, if she named some.",
          items: {
            type: "object",
            properties: { label: { type: "string" }, description: { type: "string" } },
            required: ["label"],
          },
        },
      },
      required: ["project_id", "title"],
    },
  },
  {
    name: "decide_selection",
    description:
      "Approve a client's submitted selection, or send it back for changes. Only for selections whose status is 'submitted'. The client is emailed the decision.",
    parameters: {
      type: "object",
      properties: {
        selection_id: { type: "string", description: "Id of the selection, from the portal data." },
        approve: { type: "boolean", description: "true to approve it, false to ask the client to change it." },
        note: { type: "string", description: "A note to the client. Needed in practice when asking for changes: say what to change." },
      },
      required: ["selection_id", "approve"],
    },
  },
  {
    name: "set_project_status",
    description:
      "Change where a project stands: planning, active (under construction), on_hold or complete. If she names one of her own statuses from the portal data (like 'Punch list'), give its id as custom_status_id as well as the stage it belongs to.",
    parameters: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Id of the project, from the portal data." },
        status: { type: "string", enum: ["planning", "active", "on_hold", "complete"] },
        custom_status_id: { type: "integer", description: "Id of one of the owner's own statuses, if that's what she named." },
      },
      required: ["project_id", "status"],
    },
  },
  {
    name: "invite_client",
    description:
      "Invite a client to the portal and add them to a project. They get an email with a sign-in button. Only when she gave a name and a complete email address.",
    parameters: {
      type: "object",
      properties: {
        full_name: { type: "string" },
        email: { type: "string", description: "Their email address, exactly as given." },
        project_id: { type: "string", description: "Id of the project to add them to, from the portal data." },
      },
      required: ["full_name", "email", "project_id"],
    },
  },
  {
    name: "open_page",
    description:
      "Take her to a page of the portal, when she asks to see something ('show me the Hartley photos') or asks for something that has to be done by hand there. The pages that start with 'project' need project_id.",
    parameters: {
      type: "object",
      properties: {
        page: { type: "string", enum: [...PAGES] },
        project_id: { type: "string", description: "Id of the project, for the project pages." },
      },
      required: ["page"],
    },
  },
];

/** One thing the model proposed, tidied: a tool that exists and only the arguments it defines. */
export interface ProposedAction {
  tool: string;
  args: Record<string, unknown>;
}

const MAX_ACTIONS = 8;
const MAX_TEXT = 2000;

/** Trims text, and drops anything that isn't the kind of value the portal could use. */
function tidy(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.trim().slice(0, MAX_TEXT);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (depth > 2) return undefined;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => tidy(v, depth + 1)).filter((v) => v !== undefined);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value).slice(0, 20)) {
      const t = tidy(v, depth + 1);
      if (t !== undefined) out[k] = t;
    }
    return out;
  }
  return undefined;
}

/**
 * What the model asked for, reduced to what the portal knows how to check: unknown tools are
 * dropped, arguments the tool doesn't define are dropped, and there's a cap on how many.
 * (Whether the ids and dates make sense is the portal's job; it has the live data.)
 */
export function tidyCalls(calls: { name: unknown; args: unknown }[]): ProposedAction[] {
  const out: ProposedAction[] = [];
  for (const call of calls) {
    const tool = TOOLS.find((t) => t.name === call.name);
    if (!tool || !call.args || typeof call.args !== "object" || Array.isArray(call.args)) continue;
    const args: Record<string, unknown> = {};
    for (const key of Object.keys(tool.parameters.properties)) {
      const value = tidy((call.args as Record<string, unknown>)[key]);
      if (value !== undefined && value !== "") args[key] = value;
    }
    out.push({ tool: tool.name, args });
    if (out.length === MAX_ACTIONS) break;
  }
  return out;
}

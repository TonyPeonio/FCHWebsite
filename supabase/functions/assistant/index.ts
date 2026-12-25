// Owner only: turns something the owner said ("put the framing inspection for Hartley on Friday
// at 9") into a plan of portal actions, using an AI model.
//   { text, history?: [{ from: "owner" | "assistant", text }] }  ->  { reply, actions: [{ tool, args }] }
//   { check: true }                                              ->  { ready }   (is a key set? asks no AI)
//
// This function changes nothing. It can't: it only reads, and what it sends back is a proposal.
// The portal checks the proposal against the real data, shows it to the owner in plain words, and
// carries it out through the same calls the screens use, only after she confirms
// (src/app/assistant). So a misheard sentence, or a model that gets it wrong, costs a tap on
// "Cancel" and nothing more.
//
// The portal shows its microphone button to the owner only once { check: true } says a key is set.
// Setting one up: "Voice assistant" in the README.
//
// Secrets (npx supabase secrets set NAME=value):
//   OPENAI_API_KEY or ANTHROPIC_API_KEY   one of them; a ChatGPT or Claude subscription is not a key
//   ASSISTANT_PROVIDER                    "openai" or "anthropic", only needed if both keys are set
//   ASSISTANT_MODEL                       optional: a model other than the default in openai.ts / anthropic.ts
import { adminClient, callerClient, callerIs, HttpError, json, serve, withinEmailLimit } from "../_shared/util.ts";
import { ANTHROPIC_MODEL, askAnthropic } from "./anthropic.ts";
import { askOpenAI, OPENAI_MODEL } from "./openai.ts";
import { instructions, pacific, type PortalSnapshot, type Turn } from "./prompt.ts";
import { type Answer, type Ask, ProviderError } from "./provider.ts";
import { tidyCalls, TOOLS } from "./tools.ts";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

const MAX_TEXT = 1000;
const MAX_HISTORY = 6;
// A generous ceiling for one person talking to her own portal; it's there so a stuck page or a
// stolen session can't run up a bill.
const PER_HOUR = 60;

function service(): { ask: (a: Ask) => Promise<Answer>; key: string; model: string } | null {
  const openai = Deno.env.get("OPENAI_API_KEY");
  const anthropic = Deno.env.get("ANTHROPIC_API_KEY");
  const wanted = Deno.env.get("ASSISTANT_PROVIDER")?.toLowerCase();
  const model = Deno.env.get("ASSISTANT_MODEL");
  if (anthropic && (wanted === "anthropic" || !openai)) return { ask: askAnthropic, key: anthropic, model: model || ANTHROPIC_MODEL };
  if (openai) return { ask: askOpenAI, key: openai, model: model || OPENAI_MODEL };
  return null;
}

function turnsFrom(body: Record<string, unknown>): Turn[] {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) throw new HttpError(400, "Say or type what you'd like done.");
  if (text.length > MAX_TEXT) throw new HttpError(400, "That's too long. Try asking for one thing at a time.");
  const earlier: Turn[] = [];
  for (const turn of Array.isArray(body.history) ? body.history.slice(-MAX_HISTORY) : []) {
    const from = turn?.from === "assistant" ? "assistant" : turn?.from === "owner" ? "owner" : null;
    if (from && typeof turn.text === "string" && turn.text.trim()) earlier.push({ from, text: turn.text.trim().slice(0, MAX_TEXT) });
  }
  // A conversation starts with the owner.
  while (earlier[0]?.from === "assistant") earlier.shift();
  return [...earlier, { from: "owner", text }];
}

/** What the model is shown: names, dates and statuses, read as the owner. */
async function snapshot(db: SupabaseClient): Promise<PortalSnapshot> {
  const day = 864e5;
  const now = Date.now();
  const [projects, statuses, events, selections, inquiries] = await Promise.all([
    db.from("projects").select("id, name, status, city").order("name").limit(300),
    db.from("project_statuses").select("id, name, stage").limit(50),
    db
      .from("events")
      .select("id, title, starts_at, ends_at, all_day, event_projects(project_id)")
      .gte("starts_at", new Date(now - day).toISOString())
      .lte("starts_at", new Date(now + 120 * day).toISOString())
      .order("starts_at")
      .limit(200),
    db
      .from("selections")
      .select("id, project_id, title, status, due_date, decided_at")
      .or(`status.neq.approved,decided_at.gte.${new Date(now - 14 * day).toISOString()}`)
      .order("created_at", { ascending: false })
      .limit(150),
    db.from("quote_requests").select("id", { count: "exact", head: true }).eq("status", "new"),
  ]);
  for (const result of [projects, statuses, events, selections, inquiries]) if (result.error) throw result.error;
  return {
    projects: (projects.data ?? []).map((p) => ({ id: p.id, name: p.name, status: p.status, city: p.city })),
    own_statuses: statuses.data ?? [],
    events: (events.data ?? []).map((e) => ({
      id: e.id,
      title: e.title,
      // All-day entries are stored as plain dates (at midnight UTC), not as a moment in time.
      starts: e.all_day ? e.starts_at.slice(0, 10) : pacific(e.starts_at),
      ends: e.ends_at ? (e.all_day ? e.ends_at.slice(0, 10) : pacific(e.ends_at)) : null,
      all_day: e.all_day,
      projects: (e.event_projects ?? []).map((t: { project_id: string }) => t.project_id),
    })),
    selections: (selections.data ?? []).map((s) => ({ id: s.id, project: s.project_id, title: s.title, status: s.status, due: s.due_date })),
    new_inquiries: inquiries.count ?? 0,
  };
}

serve(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
  const { client, user } = await callerClient(req);
  if (!(await callerIs(client, "is_owner"))) throw new HttpError(403, "Only the owner can use the assistant");

  const body = await req.json().catch(() => ({}));
  const ai = service();
  // The portal asks this once when the owner opens it, to decide whether to show the microphone.
  if (body?.check === true) return json({ ready: ai !== null });
  const turns = turnsFrom(body);
  if (!ai) throw new HttpError(503, "The assistant isn't set up yet.");
  // (The counter's name says "email"; it counts anything by kind.)
  if (!(await withinEmailLimit(adminClient(), "assistant", user.id, PER_HOUR, 60))) {
    throw new HttpError(429, "That's a lot of requests in one hour. Give it a little while and try again.");
  }

  let answer: Answer;
  try {
    answer = await ai.ask({ key: ai.key, model: ai.model, instructions: instructions(await snapshot(client)), turns, tools: TOOLS });
  } catch (err) {
    if (err instanceof ProviderError) throw new HttpError(err.status, err.message);
    throw err;
  }
  return json({ reply: answer.text, actions: tidyCalls(answer.calls) });
});

import { createClient, type SupabaseClient, type User } from "npm:@supabase/supabase-js@2";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

export const env = {
  officeEmail: Deno.env.get("OFFICE_EMAIL") ?? "firstchoicehomesllc@yahoo.com",
  mailFrom: Deno.env.get("MAIL_FROM") ?? "First Choice Homes <noreply@firstchoicehomesllc.org>",
  siteUrl: (Deno.env.get("SITE_URL") ?? "https://firstchoicehomesllc.org").replace(/\/$/, ""),
};

/** Locally, SUPABASE_URL is Docker's internal address; links for browsers need the reachable one. */
export function publicUrl(url: string): string {
  const external = Deno.env.get("PUBLIC_SUPABASE_URL");
  return external ? url.replace(Deno.env.get("SUPABASE_URL")!, external.replace(/\/$/, "")) : url;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Wraps a handler with CORS preflight handling and uniform error responses. */
export function serve(handler: (req: Request) => Promise<Response>) {
  Deno.serve(async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
    try {
      return await handler(req);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: "Something went wrong" }, 500);
    }
  });
}

/** Service-role client: bypasses RLS. Only use after checking permissions yourself. */
export function adminClient(): SupabaseClient {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
}

/** Client acting as the caller, so RLS applies. Throws 401 if not signed in. */
export async function callerClient(req: Request): Promise<{ client: SupabaseClient; user: User }> {
  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) throw new HttpError(401, "Not signed in");

  const client = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, "Not signed in");
  return { client, user: data.user };
}

/** Uses the database's own role checks. */
export async function callerIs(client: SupabaseClient, check: "is_staff" | "is_owner"): Promise<boolean> {
  const { data, error } = await client.rpc(check);
  if (error) throw error;
  return data === true;
}

/**
 * Whether one more `kind` of email about `subjectId` (a person, a selection) is within `max` in
 * the last `minutes`. When it is, this one is counted. Give it the service-role client.
 * If the count can't be read (the database hasn't had its update yet), the email is allowed.
 */
export async function withinEmailLimit(db: SupabaseClient, kind: string, subjectId: string, max: number, minutes: number): Promise<boolean> {
  const since = new Date(Date.now() - minutes * 60_000).toISOString();
  const { count, error } = await db
    .from("sent_emails")
    .select("id", { count: "exact", head: true })
    .eq("kind", kind)
    .eq("subject_id", subjectId)
    .gte("sent_at", since);
  if (error) {
    console.error("Email limit not checked", error);
    return true;
  }
  if ((count ?? 0) >= max) return false;
  await db.from("sent_emails").insert({ kind, subject_id: subjectId });
  // Old entries are no use to anyone.
  await db.from("sent_emails").delete().lt("sent_at", new Date(Date.now() - 7 * 864e5).toISOString());
  return true;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export const isEmail = (s: unknown): s is string =>
  typeof s === "string" && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

import imageCompression from "browser-image-compression";
import { FunctionsHttpError } from "@supabase/supabase-js";
import { supabase } from "./supabase";
import { fastJpeg } from "./images";
import { withDefaults, type SiteContent } from "./siteContent";
import type {
  CalendarProject,
  CalEvent,
  CustomStatus,
  Doc,
  DocumentKind,
  PersonRow,
  Project,
  Quote,
  QuoteStatus,
  ProjectStatus,
  Selection,
  SpaceUsed,
  UsageLimits,
} from "./types";

/** Says what went wrong in plain words when the cause is the connection or an expired sign-in,
 *  rather than passing on the browser's own wording ("Failed to fetch", "JWT expired"). */
function plain(message: string): string {
  if (/failed to fetch|networkerror|load failed|failed to send a request|relay error/i.test(message))
    return "We couldn't reach the portal. Check your connection and try again.";
  if (/jwt expired|invalid jwt/i.test(message)) return "You've been signed out. Please reload the page and sign in again.";
  return message;
}

/** Unwraps a Supabase result: throws on error, otherwise returns non-null data. */
function check<T>(result: { data: T | null; error: { message: string } | null }): NonNullable<T> {
  if (result.error) throw new Error(plain(result.error.message));
  return result.data as NonNullable<T>;
}

/** Calls an edge function and surfaces its `{ error }` message on failure. */
export async function callFunction<T = unknown>(name: string, body: unknown): Promise<T> {
  const { data, error } = await supabase.functions.invoke(name, { body: body as Record<string, unknown> });
  if (error) {
    if (error instanceof FunctionsHttpError) {
      const payload = await error.context.json().catch(() => null);
      throw new Error(plain(payload?.error ?? error.message));
    }
    throw new Error(plain(error.message));
  }
  return data as T;
}

// ---------------------------------------------------------------- projects
/** Project names and colors for labeling calendar events (staff can't read projects themselves). */
export async function fetchCalendarProjects(): Promise<CalendarProject[]> {
  return check(await supabase.rpc("calendar_projects"));
}

export async function fetchProjects(): Promise<Project[]> {
  return check(await supabase.from("projects").select("*").order("name"));
}

export async function saveProject(project: Partial<Project>): Promise<Project> {
  const { id, ...fields } = project;
  const query = id
    ? supabase.from("projects").update(fields).eq("id", id).select().single()
    : supabase.from("projects").insert(fields).select().single();
  return check(await query);
}

// ---------------------------------------------------------------- project statuses
export async function fetchCustomStatuses(): Promise<CustomStatus[]> {
  return check(await supabase.from("project_statuses").select("id, name, stage").order("id"));
}

export async function addCustomStatus(name: string, stage: ProjectStatus): Promise<CustomStatus> {
  const { data, error } = await supabase.from("project_statuses").insert({ name: name.trim(), stage }).select("id, name, stage").single();
  if (error?.code === "23505") throw new Error(`There's already a status called "${name.trim()}".`);
  return check({ data, error });
}

export async function deleteCustomStatus(id: number) {
  check(await supabase.from("project_statuses").delete().eq("id", id));
}

// ---------------------------------------------------------------- space used
export async function fetchSpaceUsed(): Promise<SpaceUsed> {
  return check(await supabase.rpc("space_used"));
}

export async function fetchUsageLimits(): Promise<UsageLimits> {
  return check(await supabase.from("usage_limits").select("database_limit_mb, storage_limit_mb").single());
}

export async function saveUsageLimits(limits: UsageLimits) {
  check(await supabase.from("usage_limits").update(limits).eq("id", true));
}

// ---------------------------------------------------------------- events
export async function fetchEvents(): Promise<CalEvent[]> {
  return check(
    await supabase.from("events").select("*, event_projects(project_id)").order("starts_at"),
  ) as CalEvent[];
}

export type EventInput = Omit<CalEvent, "id" | "event_projects"> & { id?: string };

/** Saves an event and replaces its project tags. */
export async function saveEvent(event: EventInput, projectIds: string[]): Promise<void> {
  const { id, ...fields } = event;
  const saved = check<{ id: string }>(
    await (id
      ? supabase.from("events").update(fields).eq("id", id).select("id").single()
      : supabase.from("events").insert(fields).select("id").single()),
  );
  check(await supabase.from("event_projects").delete().eq("event_id", saved.id));
  if (projectIds.length) {
    check(
      await supabase
        .from("event_projects")
        .insert(projectIds.map((project_id) => ({ event_id: saved.id, project_id }))),
    );
  }
}

export async function moveEvent(id: string, starts_at: string, ends_at: string | null, all_day: boolean) {
  check(await supabase.from("events").update({ starts_at, ends_at, all_day }).eq("id", id));
}

export async function deleteEvent(id: string) {
  check(await supabase.from("events").delete().eq("id", id));
}

// ---------------------------------------------------------------- files
const safeName = (name: string) =>
  name.normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/_+/g, "_").slice(-100) || "file";

const SHRINKABLE = ["image/jpeg", "image/png", "image/webp"];
const UPLOAD_TIMEOUT_MS = 3 * 60_000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

// Files live in Cloudflare R2. The `files` function checks permissions and hands out short-lived
// links to upload (PUT) or download each file; see supabase/functions/files.
type FileArea = "project-files" | "quote-uploads";
const files = <T = unknown>(body: Record<string, unknown>) => callFunction<T>("files", body);

/** Sends a file to its upload link, reporting how much has gone (0 to 1) as it goes. */
function putFile(url: string, body: Blob, contentType: string, onProgress?: (fraction: number) => void, timeoutMs = 0) {
  return new Promise<void>((resolve, reject) => {
    // XMLHttpRequest rather than fetch: it's the only way to see upload progress.
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    if (contentType) xhr.setRequestHeader("Content-Type", contentType);
    xhr.timeout = timeoutMs;
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`The upload failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error("The upload failed. Check your connection and try again"));
    xhr.ontimeout = () => reject(new Error("The upload took too long. Check your connection and try again"));
    xhr.send(body);
  });
}

const removeFiles = (paths: string[]) => (paths.length ? files({ action: "delete", paths }) : Promise.resolve());

/**
 * Resizes an image, or gives null on any trouble or after 20 s so callers can fall back.
 * No web worker: the library's worker loads a script from a CDN and never reports it if the worker
 * dies, which left phone uploads stuck on "Uploading…" forever.
 */
function resize(file: File, maxSizeMB: number, maxWidthOrHeight: number, fileType?: string, onProgress?: (percent: number) => void): Promise<Blob | null> {
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000));
  const out = imageCompression(file, { maxSizeMB, maxWidthOrHeight, useWebWorker: false, fileType, onProgress }).catch(() => null);
  return Promise.race([out, timeout]);
}

const isHeic = (file: File) => /^image\/hei[cf]/.test(file.type) || /\.hei[cf]$/i.test(file.name);

/**
 * iPhone photos saved as HEIC (e.g. from iCloud on a PC) can't be shown by most browsers, so they're
 * turned into JPEGs first. The converter is only downloaded when one turns up; on any trouble the
 * original goes up unchanged, as before.
 */
async function heicToJpeg(file: File): Promise<File> {
  if (!isHeic(file)) return file;
  try {
    const { heicTo } = await import("heic-to");
    const blob = await Promise.race([
      heicTo({ blob: file, type: "image/jpeg", quality: 0.9 }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 30_000)),
    ]);
    return new File([blob], file.name.replace(/\.hei[cf]$/i, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  }
}

/** Shrinks big photos before upload; otherwise uploads the original (the bucket takes 50 MB). */
async function shrinkIfImage(file: File, onProgress?: (percent: number) => void): Promise<File> {
  if (!SHRINKABLE.includes(file.type) || file.size < 1_000_000) return file;
  // Photos (JPEGs) take the quick route; PNG and WebP keep their format, so go the slower way.
  if (file.type === "image/jpeg") {
    let quick = await fastJpeg(file, 2400, 0.85);
    // Unusually detailed photos come out big at that quality, so those get a second, firmer pass.
    if (quick && quick.size > 2_000_000) quick = (await fastJpeg(file, 2400, 0.7)) ?? quick;
    if (quick && quick.size < file.size) return new File([quick], file.name, { type: "image/jpeg" });
  }
  const out = await resize(file, 1.5, 2400, undefined, onProgress);
  return out ? new File([out], file.name, { type: out.type }) : file;
}

/**
 * Uploads a file under `folder`, plus a small thumbnail for photos so grids load quickly on phones.
 * HEIC and other formats many browsers can't decode go up as they are, without a thumbnail.
 */
async function storeFile(original: File, folder: string, onProgress?: (fraction: number) => void) {
  // Getting a photo ready (converting, shrinking) is the first part of the bar; sending it is the rest.
  const PREPARED = 0.15;
  const file = await heicToJpeg(original);
  const upload = await shrinkIfImage(file, (percent) => onProgress?.((percent / 100) * PREPARED * 0.9));
  // Checked here so a phone doesn't spend minutes sending a file the server will refuse.
  if (upload.size > MAX_FILE_BYTES) throw new Error("It's larger than 50 MB");
  const thumb = SHRINKABLE.includes(upload.type) ? ((await fastJpeg(upload, 480, 0.72)) ?? (await resize(upload, 0.06, 480, "image/jpeg"))) : null;
  const id = crypto.randomUUID();
  const path = `${folder}/${id}-${safeName(file.name)}`;
  let thumbPath: string | null = thumb ? `${folder}/thumbs/${id}.jpg` : null;
  const { urls } = await files<{ urls: Record<string, string> }>({ action: "upload", paths: [path, ...(thumbPath ? [thumbPath] : [])] });
  onProgress?.(PREPARED);
  await putFile(urls[path], upload, upload.type, (f) => onProgress?.(PREPARED + f * (0.97 - PREPARED)), UPLOAD_TIMEOUT_MS);
  if (thumb && thumbPath) {
    // Without a thumbnail the grid just shows the full photo.
    await putFile(urls[thumbPath], thumb, "image/jpeg").catch(() => (thumbPath = null));
  }
  const row = { storage_path: path, thumb_path: thumbPath, file_name: file.name, mime_type: upload.type || null, size_bytes: upload.size };
  const discard = () => removeFiles([path, ...(thumbPath ? [thumbPath] : [])]).catch(() => {});
  return { path, row, discard };
}

// ---------------------------------------------------------------- website content
export async function fetchSiteContent(): Promise<SiteContent> {
  const { data, error } = await supabase.from("site_content").select("content").eq("id", 1).single();
  if (error) throw new Error(error.message);
  return withDefaults(data.content as Partial<SiteContent>);
}

export async function saveSiteContent(content: SiteContent) {
  check(await supabase.from("site_content").update({ content }).eq("id", 1).select("id").single());
}

/** Uploads a replacement home-page photo under site/ and returns its path. */
export async function uploadSitePhoto(file: File): Promise<string> {
  // The website shows it as-is, so it must be a format every browser can display.
  file = await heicToJpeg(file);
  if (!SHRINKABLE.includes(file.type)) throw new Error("Use a JPG, PNG, or WebP photo");
  const upload = await shrinkIfImage(file);
  if (upload.size > MAX_FILE_BYTES) throw new Error("It's larger than 50 MB");
  const path = `site/${crypto.randomUUID()}-${safeName(file.name)}`;
  const { urls } = await files<{ urls: Record<string, string> }>({ action: "upload", paths: [path] });
  await putFile(urls[path], upload, upload.type, undefined, UPLOAD_TIMEOUT_MS);
  return path;
}

/** Deletes a home-page photo that's been replaced; leftovers only waste space, so errors are ignored. */
export async function removeSitePhoto(path: string) {
  if (path.startsWith("site/")) await removeFiles([path]).catch(() => {});
}

export async function uploadToProject(
  file: File,
  opts: {
    projectId: string;
    folder: "uploads" | "docs" | "options";
    kind?: DocumentKind;
    caption?: string;
    selectionId?: string;
    clientVisible?: boolean;
    /** Owner, completed projects: put the photo in the website's Our Work gallery straight away. */
    showOnWebsite?: boolean;
    track?: boolean; // insert a documents row (false for selection option images)
    onProgress?: (fraction: number) => void;
  },
): Promise<string> {
  const { path, row, discard } = await storeFile(file, `${opts.projectId}/${opts.folder}`, opts.onProgress);

  if (opts.track !== false) {
    const { error } = await supabase.from("documents").insert({
      ...row,
      project_id: opts.projectId,
      selection_id: opts.selectionId ?? null,
      kind: opts.kind ?? "other",
      caption: opts.caption || null,
      client_visible: opts.clientVisible ?? true,
      show_on_website: opts.showOnWebsite ?? false,
    });
    if (error) {
      await discard();
      throw new Error(error.message);
    }
  }
  return path;
}

export interface UploadFailure {
  file: File;
  reason: string;
}

/** Thrown when some attachments didn't upload; `failed` says which, so only those need retrying. */
export class UploadsFailed extends Error {
  constructor(public failed: UploadFailure[]) {
    super(failed.length === 1 ? `"${failed[0].file.name}" didn't upload: ${failed[0].reason}` : `${failed.length} files didn't upload`);
  }
}

/** How a batch of uploads is going: files finished, and the share of all the bytes sent (0 to 1). */
export interface UploadProgress {
  done: number;
  total: number;
  fraction: number;
}

const UPLOADS_AT_ONCE = 3;

/**
 * Uploads files a few at a time, carrying on past any that fail; returns the failures (in the
 * order the files were given) and why.
 */
export async function uploadAll(
  files: File[],
  upload: (file: File, onProgress: (fraction: number) => void) => Promise<unknown>,
  onProgress: (progress: UploadProgress) => void = () => {},
): Promise<UploadFailure[]> {
  const sent = files.map(() => 0);
  const bytes = files.reduce((sum, f) => sum + f.size, 0) || 1;
  let done = 0;
  const report = () => onProgress({ done, total: files.length, fraction: Math.min(1, sent.reduce((sum, f, i) => sum + f * files[i].size, 0) / bytes) });
  const failures: (UploadFailure | null)[] = files.map(() => null);
  let next = 0;
  report();
  async function worker() {
    while (next < files.length) {
      const i = next++;
      try {
        await upload(files[i], (fraction) => {
          sent[i] = fraction;
          report();
        });
      } catch (err) {
        failures[i] = { file: files[i], reason: err instanceof Error ? err.message : String(err) };
      }
      sent[i] = 1;
      done++;
      report();
    }
  }
  await Promise.all(Array.from({ length: Math.min(UPLOADS_AT_ONCE, files.length) }, worker));
  return failures.filter((f): f is UploadFailure => f !== null);
}

/**
 * Deletes a project for good. The database removes its client access, calendar tags, selections,
 * and file records; stored files aren't removed with them, so they're deleted here too.
 */
export async function deleteProject(id: string) {
  const deleted = check(await supabase.from("projects").delete().eq("id", id).select("id"));
  if (!deleted.length) throw new Error("The project couldn't be deleted");
  await files({ action: "deleteFolder", projectId: id });
}

export async function fetchDocuments(filter: { projectId?: string; selectionId?: string } = {}): Promise<Doc[]> {
  let q = supabase.from("documents").select("*").order("created_at", { ascending: false });
  // Rows without a project were the old photo dump; keep them out of every list.
  q = q.not("project_id", "is", null);
  if (filter.projectId) q = q.eq("project_id", filter.projectId);
  if (filter.selectionId) q = q.eq("selection_id", filter.selectionId);
  return check(await q);
}

export async function deleteDocument(doc: Doc) {
  check(await supabase.from("documents").delete().eq("id", doc.id));
  await removeFiles([doc.storage_path, ...(doc.thumb_path ? [doc.thumb_path] : [])]);
}

export async function setDocumentVisibility(id: string, client_visible: boolean) {
  check(await supabase.from("documents").update({ client_visible }).eq("id", id));
}

export async function setShowOnWebsite(id: string, show_on_website: boolean) {
  check(await supabase.from("documents").update({ show_on_website }).eq("id", id));
}

/** Owner: change a file's caption or which group (Photos, Plans, ...) it's filed under. */
export async function updateDocument(id: string, fields: { caption?: string | null; kind?: DocumentKind }) {
  check(await supabase.from("documents").update(fields).eq("id", id));
}

/** Owner: the same change to many files at once (e.g. put a whole selection of photos on the website). */
export async function updateDocuments(ids: string[], fields: { client_visible?: boolean; show_on_website?: boolean }) {
  if (ids.length) check(await supabase.from("documents").update(fields).in("id", ids));
}

export async function deleteDocuments(docs: Doc[]) {
  if (!docs.length) return;
  check(await supabase.from("documents").delete().in("id", docs.map((d) => d.id)));
  await removeFiles(docs.flatMap((d) => [d.storage_path, ...(d.thumb_path ? [d.thumb_path] : [])]));
}

/** Returns a map of storage path -> download link good for an hour (only paths the caller may see). */
export async function signedUrls(area: FileArea, paths: string[]): Promise<Record<string, string>> {
  const unique = [...new Set(paths.filter(Boolean))];
  if (!unique.length) return {};
  return (await files<{ urls: Record<string, string> }>({ action: "sign", area, paths: unique })).urls;
}

export interface FileUsage {
  areas: { area: FileArea; files: number; bytes: number }[];
}
export const fetchFileUsage = () => files<FileUsage>({ action: "usage" });

// ---------------------------------------------------------------- selections
export async function fetchSelections(projectId?: string): Promise<Selection[]> {
  let q = supabase
    .from("selections")
    .select("*, selection_options!selection_options_selection_id_fkey(*)")
    .order("created_at", { ascending: false });
  if (projectId) q = q.eq("project_id", projectId);
  const rows = check(await q) as Selection[];
  rows.forEach((s) => s.selection_options.sort((a, b) => a.sort_order - b.sort_order));
  return rows;
}

export async function fetchSelection(id: string): Promise<Selection> {
  // maybeSingle: a selection that was deleted (or isn't this person's) comes back empty rather than
  // as an error, so the page can tell "it's gone" from "it didn't load".
  const result = await supabase
    .from("selections")
    .select("*, selection_options!selection_options_selection_id_fkey(*)")
    .eq("id", id)
    .maybeSingle();
  if (!result.error && !result.data) throw new Error("Selection not found");
  const row = check(result) as Selection;
  row.selection_options.sort((a, b) => a.sort_order - b.sort_order);
  return row;
}

export interface NewOption {
  label: string;
  description: string;
  image?: File | null;
}

export async function createSelection(
  input: { project_id: string; title: string; instructions: string; due_date: string | null },
  options: NewOption[],
): Promise<void> {
  // Photos go up first: if one fails, nothing has been created yet, so trying again can't leave
  // a second, half-made request behind.
  const drafts = [];
  for (const [i, opt] of options.entries()) {
    if (!opt.label.trim()) continue;
    const image_path = opt.image
      ? await uploadToProject(opt.image, { projectId: input.project_id, folder: "options", track: false })
      : null;
    drafts.push({ label: opt.label.trim(), description: opt.description || null, image_path, sort_order: i });
  }
  const sel = check<{ id: string }>(await supabase.from("selections").insert(input).select("id").single());
  const rows = drafts.map((d) => ({ selection_id: sel.id, ...d }));
  if (rows.length) check(await supabase.from("selection_options").insert(rows));
  await callFunction("notify", { type: "selection_requested", selectionId: sel.id }).catch(console.error);
}

export async function submitSelection(
  sel: Selection,
  note: string,
  optionId: string | null,
  files: File[],
  onProgress?: (progress: UploadProgress) => void,
) {
  const failed = await uploadAll(
    files,
    (file, onFile) => uploadToProject(file, { projectId: sel.project_id, folder: "uploads", kind: "selection", selectionId: sel.id, onProgress: onFile }),
    onProgress,
  );
  // Nothing is submitted unless every attachment arrived; the ones that did are already saved.
  if (failed.length) throw new UploadsFailed(failed);
  check(await supabase.rpc("submit_selection", { p_selection_id: sel.id, p_note: note, p_option_id: optionId }));
  await callFunction("notify", { type: "selection_submitted", selectionId: sel.id }).catch(console.error);
}

export async function decideSelection(id: string, approve: boolean, note: string) {
  check(await supabase.rpc("decide_selection", { p_selection_id: id, p_approve: approve, p_staff_note: note || null }));
  await callFunction("notify", { type: "selection_decided", selectionId: id }).catch(console.error);
}

export async function deleteSelection(id: string) {
  check(await supabase.from("selections").delete().eq("id", id));
}

// ---------------------------------------------------------------- quotes
export async function fetchQuotes(): Promise<Quote[]> {
  return check(
    await supabase.from("quote_requests").select("*").neq("status", "draft").order("submitted_at", { ascending: false }),
  );
}

export async function updateQuote(id: string, fields: { status?: QuoteStatus; staff_notes?: string; project_id?: string }) {
  check(await supabase.from("quote_requests").update(fields).eq("id", id));
}

// ---------------------------------------------------------------- people
export async function fetchPeople(): Promise<PersonRow[]> {
  return check(await supabase.from("profiles").select("*, project_members(project_id)").order("full_name"));
}

/** Emails a sign-in button and code (see supabase/functions/send-sign-in-email). */
export async function sendSignInEmail(email: string) {
  return callFunction<{ sent: true }>("send-sign-in-email", { email });
}

/** Permanently deletes a client or staff account (see supabase/functions/delete-user). */
export async function deleteUser(userId: string) {
  return callFunction<{ deleted: true }>("delete-user", { userId });
}

export async function inviteUser(input: { email: string; fullName: string; role: "client" | "staff"; projectId?: string }) {
  return callFunction<{ userId: string; invited: boolean }>("invite-user", input);
}

export async function removeMember(projectId: string, userId: string) {
  check(await supabase.from("project_members").delete().eq("project_id", projectId).eq("user_id", userId));
}

export async function setUserRole(userId: string, role: string) {
  check(await supabase.rpc("set_user_role", { p_user_id: userId, p_role: role }));
}

export async function updateMyProfile(id: string, fields: { full_name: string; phone: string | null }) {
  check(await supabase.from("profiles").update(fields).eq("id", id));
}

export async function rotateFeedToken(): Promise<string> {
  return check(await supabase.rpc("rotate_feed_token")) as string;
}

export const feedUrl = (token: string) =>
  `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/calendar-ics?token=${token}`;

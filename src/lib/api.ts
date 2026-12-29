import imageCompression from "browser-image-compression";
import { FunctionsHttpError } from "@supabase/supabase-js";
import { supabase } from "./supabase";
import { fastJpeg } from "./images";
import { heicToJpeg, preparePhoto, resizePhoto, SHRINKABLE, THUMB_SIZE } from "./photoPrep";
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
  // The database hands back at most 1,000 rows at a time. Oldest first, so without asking for the
  // rest, a calendar with years of entries would quietly lose its newest (and upcoming) ones.
  const PAGE = 1000;
  const rows: CalEvent[] = [];
  for (let from = 0; ; from += PAGE) {
    const page = check(
      await supabase.from("events").select("*, event_projects(project_id)").order("starts_at").order("id").range(from, from + PAGE - 1),
    ) as CalEvent[];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return [...new Map(rows.map((e) => [e.id, e])).values()];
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

/** Deletes stored files, a few hundred at a time (the server takes up to 500 paths in one request). */
async function removeFiles(paths: string[]) {
  for (let i = 0; i < paths.length; i += 400) await files({ action: "delete", paths: paths.slice(i, i + 400) });
}

/** Splits a long list up, for requests that can only carry so much. */
function inParts<T>(list: T[], size: number): T[][] {
  const parts: T[][] = [];
  for (let i = 0; i < list.length; i += size) parts.push(list.slice(i, i + size));
  return parts;
}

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
  let file = await heicToJpeg(original);
  let upload = file;
  let thumb: Blob | null = null;
  // Photos (JPEGs, which is what phones take) are scaled down and given a thumbnail in the
  // background, in one go. PNG and WebP keep their format, so they go the slower way.
  const photo = file.type === "image/jpeg" ? await preparePhoto(file) : null;
  if (photo) {
    file = upload = photo.full;
    thumb = photo.thumb;
  } else {
    upload = await shrinkIfImage(file, (percent) => onProgress?.((percent / 100) * PREPARED * 0.9));
    if (SHRINKABLE.includes(upload.type)) thumb = (await resizePhoto(upload, [THUMB_SIZE]))?.[0] ?? (await resize(upload, 0.06, 480, "image/jpeg"));
  }
  // Checked here so a phone doesn't spend minutes sending a file the server will refuse.
  if (upload.size > MAX_FILE_BYTES) throw new Error("It's larger than 50 MB");
  const id = crypto.randomUUID();
  const path = `${folder}/${id}-${safeName(file.name)}`;
  let thumbPath: string | null = thumb ? `${folder}/thumbs/${id}.jpg` : null;
  const { urls } = await files<{ urls: Record<string, string> }>({ action: "upload", paths: [path, ...(thumbPath ? [thumbPath] : [])] });
  onProgress?.(PREPARED);
  // The photo and its thumbnail go up side by side. Without a thumbnail the grid just shows the full photo.
  const thumbSent = thumb && thumbPath ? putFile(urls[thumbPath], thumb, "image/jpeg").then(() => true, () => false) : Promise.resolve(false);
  try {
    await putFile(urls[path], upload, upload.type, (f) => onProgress?.(PREPARED + f * (0.97 - PREPARED)), UPLOAD_TIMEOUT_MS);
  } catch (err) {
    // The photo didn't make it, so its thumbnail (which may have) isn't left behind.
    if (thumbPath && (await thumbSent)) await removeFiles([thumbPath]).catch(() => {});
    throw err;
  }
  if (!(await thumbSent)) thumbPath = null;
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

/** Thrown when every attachment uploaded but the selection itself then couldn't be sent: the files are saved, so they mustn't be sent again. */
export class NotSent extends Error {}

/** How a batch of uploads is going: files finished, and the share of all the bytes sent (0 to 1). */
export interface UploadProgress {
  done: number;
  total: number;
  fraction: number;
}

const UPLOADS_AT_ONCE = 4;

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
  if (!deleted.length) {
    // Nothing was deleted. Either it wasn't allowed, or the project went on an earlier try that
    // then failed to clear out its files (a big job, on a project with thousands of photos): in
    // that case carry on and finish clearing them, or they'd sit in storage for good.
    const still = check(await supabase.from("projects").select("id").eq("id", id));
    if (still.length) throw new Error("The project couldn't be deleted");
  }
  await files({ action: "deleteFolder", projectId: id });
}

export async function fetchDocuments(filter: { projectId?: string; selectionId?: string } = {}): Promise<Doc[]> {
  // The database hands back at most 1,000 rows at a time, and a project with imported photos can
  // have more, so keep asking until a page comes back short.
  const PAGE = 1000;
  const rows: Doc[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = supabase.from("documents").select("*").order("created_at", { ascending: false }).order("id");
    // Rows without a project were the old photo dump; keep them out of every list.
    q = q.not("project_id", "is", null);
    if (filter.projectId) q = q.eq("project_id", filter.projectId);
    if (filter.selectionId) q = q.eq("selection_id", filter.selectionId);
    const page = check<Doc[]>(await q.range(from, from + PAGE - 1));
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  // Photos added while the pages were being read (an import in progress) push the rest down, so a
  // row can turn up on two pages: each is kept once.
  const once = [...new Map(rows.map((d) => [d.id, d])).values()];
  // Newest first, by when a photo was taken where that's known (imported photos), else when added.
  return once.sort((a, b) => docDate(b).localeCompare(docDate(a)));
}

/** The date a photo or file is sorted and shown by. */
export const docDate = (d: Pick<Doc, "taken_at" | "created_at">) => d.taken_at ?? d.created_at;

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
  // A long list of ids doesn't fit in one request (hundreds of photos can be selected at once).
  for (const part of inParts(ids, 150)) check(await supabase.from("documents").update(fields).in("id", part));
}

export async function deleteDocuments(docs: Doc[]) {
  // A part at a time: its rows, then its files, so a failure partway leaves the rest untouched.
  for (const part of inParts(docs, 150)) {
    check(await supabase.from("documents").delete().in("id", part.map((d) => d.id)));
    await removeFiles(part.flatMap((d) => [d.storage_path, ...(d.thumb_path ? [d.thumb_path] : [])]));
  }
}

/** Returns a map of storage path -> download link good for an hour (only paths the caller may see). */
export async function signedUrls(area: FileArea, paths: string[]): Promise<Record<string, string>> {
  const unique = [...new Set(paths.filter(Boolean))];
  // The server takes up to 500 paths in one request, so longer lists are asked for in parts.
  const parts: string[][] = [];
  for (let i = 0; i < unique.length; i += 400) parts.push(unique.slice(i, i + 400));
  const answers = await Promise.all(parts.map((part) => files<{ urls: Record<string, string> }>({ action: "sign", area, paths: part })));
  return Object.assign({}, ...answers.map((a) => a.urls));
}

// ---------------------------------------------------------------- importing folders of photos
// Used by the Import photos page (src/app/pages/admin/Import.tsx, run by src/app/importEngine.ts).
// Thousands of photos go through here, so the server is asked for upload links a hundred photos at
// a time and told about finished photos a batch at a time, instead of once per photo.

/** A reserved place for one photo: where it and its thumbnail will be stored, and links to send them to. */
export interface ImportSlot {
  path: string;
  thumbPath: string;
  url: string;
  thumbUrl: string;
  /** When the links were made (they stop working after 15 minutes). */
  signedAt: number;
}

/** A photo that has been sent and is ready to be listed in its project. */
export interface ImportedPhoto {
  slot: ImportSlot;
  fileName: string;
  sizeBytes: number;
  hasThumb: boolean;
  takenAt: string | null;
  sourceKey: string;
  caption?: string | null;
}

/** Reserves a place for each named photo in the project (up to 200 names at a time). */
export async function reserveImportSlots(projectId: string, names: string[]): Promise<ImportSlot[]> {
  const places = names.map((name) => {
    const id = crypto.randomUUID();
    return { path: `${projectId}/docs/${id}-${safeName(name)}`, thumbPath: `${projectId}/docs/thumbs/${id}.jpg` };
  });
  const { urls } = await files<{ urls: Record<string, string> }>({ action: "upload", paths: places.flatMap((p) => [p.path, p.thumbPath]) });
  const signedAt = Date.now();
  return places.map((p) => ({ ...p, url: urls[p.path], thumbUrl: urls[p.thumbPath], signedAt }));
}

/** Sends a prepared photo and its thumbnail to their reserved place; says whether the thumbnail made it. */
export async function sendImported(slot: ImportSlot, full: Blob, thumb: Blob, onProgress?: (fraction: number) => void): Promise<{ hasThumb: boolean }> {
  const thumbSent = putFile(slot.thumbUrl, thumb, "image/jpeg", undefined, UPLOAD_TIMEOUT_MS).then(() => true, () => false);
  await putFile(slot.url, full, "image/jpeg", onProgress, UPLOAD_TIMEOUT_MS);
  return { hasThumb: await thumbSent };
}

/** Lists sent photos in their project, all in one request. */
export async function saveImported(projectId: string, photos: ImportedPhoto[], opts: { clientVisible: boolean }): Promise<void> {
  if (!photos.length) return;
  const rows = photos.map((p) => ({
    project_id: projectId,
    storage_path: p.slot.path,
    thumb_path: p.hasThumb ? p.slot.thumbPath : null,
    file_name: p.fileName,
    mime_type: "image/jpeg",
    size_bytes: p.sizeBytes,
    kind: "photo" as const,
    caption: p.caption || null,
    client_visible: opts.clientVisible,
    taken_at: p.takenAt,
    source_key: p.sourceKey,
  }));
  // Safe to repeat: if an earlier try got through but its answer was lost (a dropped connection),
  // the rows already there are left alone instead of failing the whole batch.
  const { error } = await supabase.from("documents").upsert(rows, { onConflict: "storage_path", ignoreDuplicates: true });
  if (error) throw new Error(importProblem(error));
}

/** Removes photos that were sent but couldn't be listed, so they don't sit there taking up space. */
export async function discardImported(slots: ImportSlot[]): Promise<void> {
  await removeFiles(slots.flatMap((s) => [s.path, s.thumbPath])).catch(() => {});
}

/** The source keys already in a project, so the same photos aren't imported twice. */
export async function fetchSourceKeys(projectId: string): Promise<string[]> {
  const PAGE = 1000;
  const keys: string[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("documents")
      .select("source_key")
      .eq("project_id", projectId)
      .not("source_key", "is", null)
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(importProblem(error));
    keys.push(...(data as { source_key: string }[]).map((r) => r.source_key));
    if (data.length < PAGE) break;
  }
  return keys;
}

// ---------------------------------------------------------------- shared iCloud albums
// A shared album's public link can be imported like a folder. Older links
// (icloud.com/sharedalbum/#...) and newer ones (photos.icloud.com/shared/album/...) both go through
// the "icloud-album" server function, because Apple's album services can't be called from a page.

export interface AlbumPhoto {
  id: string;
  /** An opaque reference to the copy to download (about 2048 pixels on the long side). */
  download: string;
  /** An opaque reference to the smallest copy, for a quick look. */
  preview: string;
  size: number;
  takenAt: string | null;
  caption: string;
}
export interface Album {
  kind: "sharedstream" | "cloudkit";
  token: string;
  /** The sharedstreams host for older albums; empty for newer CloudKit albums. */
  host: string;
  name: string;
  photos: AlbumPhoto[];
  /** Videos in the album, which aren't imported. */
  videos: number;
}

export const looksLikeAlbumLink = (text: string) => {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // Use the text as pasted.
  }
  return /icloud\.com\/(?:sharedalbum\/[^#\s]*#\w{8,}|shared\/album\/[A-Za-z0-9_-]{8,})/i.test(decoded);
};

/** What's in the album behind a link. */
export function listAlbum(link: string): Promise<Album> {
  return callFunction<Album>("icloud-album", { action: "list", link });
}

/** Download links for up to 50 photos (or their previews), by opaque reference. They last about an hour. */
export async function albumPhotoUrls(album: Pick<Album, "kind" | "token" | "host">, photos: { id: string; ref: string }[]): Promise<Record<string, string>> {
  if (!photos.length) return {};
  return (await callFunction<{ urls: Record<string, string> }>("icloud-album", { action: "urls", kind: album.kind, token: album.token, host: album.host, photos })).urls;
}

// Whether this browser may fetch photos straight from Apple. Unknown until tried; if Apple says
// no, every photo comes by way of our server function instead (slower, but it always works).
let albumDirect: boolean | null = null;

/** Downloads one album photo as a file. */
export async function fetchAlbumPhoto(url: string, name: string): Promise<File> {
  let blob: Blob | null = null;
  if (albumDirect !== false) {
    try {
      const res = await fetch(url, { referrerPolicy: "no-referrer" });
      if (res.ok) blob = await res.blob();
      albumDirect = true;
    } catch {
      // Not allowed from a web page (or the connection dropped; then the next photo tries again).
      if (navigator.onLine && albumDirect === null) albumDirect = false;
    }
  }
  if (!blob) {
    const { data, error } = await supabase.functions.invoke("icloud-album", { body: { action: "photo", url } });
    if (error || !(data instanceof Blob)) throw new Error("Apple didn't send that photo.");
    blob = data;
  }
  const type = imageTypeOf(new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
  if (!type || blob.size < 500) throw new Error("Apple didn't send that photo.");
  const ext = type === "image/jpeg" ? "jpg" : type.split("/")[1];
  return new File([blob], `${name}.${ext}`, { type });
}

/** The kind of picture, from the first bytes of the file. */
function imageTypeOf(b: Uint8Array): string | null {
  const text = String.fromCharCode(...b);
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (text.startsWith("\x89PNG")) return "image/png";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
  if (text.slice(4, 8) === "ftyp") return "image/heic";
  return null;
}

/** Explains the one setup mistake that stops importing: the database change it needs isn't there yet. */
function importProblem(error: { message: string; code?: string }): string {
  if (error.code === "42703" || error.code === "PGRST204" || /source_key|taken_at/.test(error.message))
    return 'The portal\'s database needs its latest update before photos can be imported. Whoever looks after the portal can apply it (see the README, "Importing folders of photos").';
  return plain(error.message);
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
  try {
    check(await supabase.rpc("submit_selection", { p_selection_id: sel.id, p_note: note, p_option_id: optionId }));
  } catch (err) {
    throw new NotSent(err instanceof Error ? err.message : "Your selection couldn't be sent. Please try again.");
  }
  await callFunction("notify", { type: "selection_submitted", selectionId: sel.id }).catch(console.error);
}

export async function decideSelection(id: string, approve: boolean, note: string) {
  check(await supabase.rpc("decide_selection", { p_selection_id: id, p_approve: approve, p_staff_note: note || null }));
  await callFunction("notify", { type: "selection_decided", selectionId: id }).catch(console.error);
}

export async function deleteSelection(id: string) {
  // Deleting the selection takes its options and attachments' rows with it, but not the files
  // themselves, so note where those are first and clear them out afterwards.
  const [attached, options] = await Promise.all([
    supabase.from("documents").select("storage_path, thumb_path").eq("selection_id", id),
    supabase.from("selection_options").select("image_path").eq("selection_id", id),
  ]);
  check(await supabase.from("selections").delete().eq("id", id));
  const paths = [
    ...(attached.data ?? []).flatMap((d) => [d.storage_path, d.thumb_path]),
    ...(options.data ?? []).map((o) => o.image_path),
  ].filter((p): p is string => !!p);
  // The selection is gone either way; files that couldn't be removed only take up space.
  await removeFiles(paths).catch(() => {});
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

// ---------------------------------------------------------------- assistant
/** One line of a conversation with the voice assistant. */
export interface AssistantTurn {
  from: "owner" | "assistant";
  text: string;
}

export interface AssistantAnswer {
  /** What the assistant says back: an answer, or a question of its own. May be empty. */
  reply: string;
  /** What it proposes to do. Unchecked: src/app/assistant/actions.ts checks each one before it's shown. */
  actions: { tool: string; args: Record<string, unknown> }[];
}

/**
 * Owner only: asks the AI assistant what to do about something the owner said or typed (see
 * supabase/functions/assistant). Changes nothing; use it through plan() in src/app/assistant.
 */
export function askAssistant(text: string, history: AssistantTurn[] = []): Promise<AssistantAnswer> {
  return callFunction<AssistantAnswer>("assistant", { text, history });
}

/** Owner only: whether the assistant has been given a key, so the portal knows to offer it. */
export function assistantReady(): Promise<boolean> {
  return callFunction<{ ready?: boolean }>("assistant", { check: true }).then(
    (answer) => answer?.ready === true,
    () => false, // not deployed, or an older version of the function: don't offer it
  );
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

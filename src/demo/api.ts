// Demo stand-in for src/lib/api.ts (swapped in by vite.demo.config.ts). Same functions, but they
// read and change the made-up data in ./store instead of calling Supabase or R2. Visibility follows
// the real database's rules: clients see only their own projects' shared items, staff only the
// calendar, the owner everything.
import type {
  CalendarProject,
  CalEvent,
  CustomStatus,
  Doc,
  DocumentKind,
  PersonRow,
  Project,
  ProjectStatus,
  Quote,
  QuoteStatus,
  Selection,
  SpaceUsed,
  UsageLimits,
} from "../lib/types";
import { withDefaults, type SiteContent } from "../lib/siteContent";
import { db, fileUrl, newId, rememberUpload, save } from "./store";
import { currentUserId, getRole } from "./session";

const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms)); // feels like a real request
const copy = <T>(v: T): T => structuredClone(v);
const now = () => new Date().toISOString();

const isOwner = () => getRole() === "owner";
const isStaff = () => getRole() === "owner" || getRole() === "staff";
const me = () => currentUserId() ?? "";
const myProjects = () => new Set(db.profiles.find((p) => p.id === me())?.project_members.map((m) => m.project_id) ?? []);
const isMember = (projectId: string | null) => !!projectId && myProjects().has(projectId);

function requireOwner() {
  if (!isOwner()) throw new Error("Only the owner can do that (in the demo, switch to the owner view).");
}
async function done<T>(value: T): Promise<T> {
  save();
  await pause();
  return copy(value);
}

export async function callFunction<T = unknown>(): Promise<T> {
  await pause();
  return {} as T;
}

// ---------------------------------------------------------------- projects
export async function fetchCalendarProjects(): Promise<CalendarProject[]> {
  await pause();
  return db.projects
    .filter((p) => isStaff() || isMember(p.id))
    .map(({ id, name, color }) => ({ id, name, color }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function fetchProjects(): Promise<Project[]> {
  await pause();
  return copy(db.projects.filter((p) => isOwner() || isMember(p.id)).sort((a, b) => a.name.localeCompare(b.name)));
}

export async function saveProject(project: Partial<Project>): Promise<Project> {
  requireOwner();
  const { id, ...fields } = project;
  // Same rule as the database: a custom status sets the stage; changing only the stage drops it.
  let row = id ? db.projects.find((p) => p.id === id) : undefined;
  if (id && !row) throw new Error("Project not found");
  if (!row) {
    row = { id: newId("p-new-"), name: "", address: null, status: "planning", color: "#778899", start_date: null, target_completion: null, category: null, city: null, completed_on: null, custom_status_id: null };
    db.projects.push(row);
  }
  const before = { ...row };
  Object.assign(row, fields);
  if (id && fields.status !== undefined && fields.status !== before.status && (fields.custom_status_id ?? before.custom_status_id) === before.custom_status_id) {
    row.custom_status_id = null;
  } else if (row.custom_status_id) {
    row.status = db.statuses.find((s) => s.id === row!.custom_status_id)?.stage ?? row.status;
  }
  return done(row);
}

// ---------------------------------------------------------------- project statuses
export async function fetchCustomStatuses(): Promise<CustomStatus[]> {
  await pause();
  return copy(db.statuses);
}

export async function addCustomStatus(name: string, stage: ProjectStatus): Promise<CustomStatus> {
  requireOwner();
  if (db.statuses.some((s) => s.name.trim().toLowerCase() === name.trim().toLowerCase())) throw new Error(`There's already a status called "${name.trim()}".`);
  const status = { id: db.nextId++, name: name.trim(), stage };
  db.statuses.push(status);
  return done(status);
}

export async function deleteCustomStatus(id: number) {
  requireOwner();
  db.statuses = db.statuses.filter((s) => s.id !== id);
  for (const p of db.projects) if (p.custom_status_id === id) p.custom_status_id = null;
  await done(null);
}

// ---------------------------------------------------------------- space used
export async function fetchSpaceUsed(): Promise<SpaceUsed> {
  requireOwner();
  await pause();
  return { database_bytes: 14.2 * 1024 * 1024 };
}

export async function fetchUsageLimits(): Promise<UsageLimits> {
  requireOwner();
  await pause();
  return copy(db.limits);
}

export async function saveUsageLimits(limits: UsageLimits) {
  requireOwner();
  db.limits = { ...limits };
  await done(null);
}

// ---------------------------------------------------------------- events
export async function fetchEvents(): Promise<CalEvent[]> {
  await pause();
  const mine = myProjects();
  return copy(
    db.events
      .filter((e) => isStaff() || (e.client_visible && e.event_projects.some((t) => mine.has(t.project_id))))
      .map((e) => (isStaff() ? e : { ...e, event_projects: e.event_projects.filter((t) => mine.has(t.project_id)) }))
      .sort((a, b) => a.starts_at.localeCompare(b.starts_at)),
  );
}

export type EventInput = Omit<CalEvent, "id" | "event_projects"> & { id?: string };

export async function saveEvent(event: EventInput, projectIds: string[]): Promise<void> {
  requireOwner();
  const { id, ...fields } = event;
  const tags = projectIds.map((project_id) => ({ project_id }));
  const row = id && db.events.find((e) => e.id === id);
  if (row) Object.assign(row, fields, { event_projects: tags });
  else db.events.push({ id: newId("e"), ...fields, event_projects: tags });
  await done(null);
}

export async function moveEvent(id: string, starts_at: string, ends_at: string | null, all_day: boolean) {
  requireOwner();
  Object.assign(db.events.find((e) => e.id === id) ?? {}, { starts_at, ends_at, all_day });
  await done(null);
}

export async function deleteEvent(id: string) {
  requireOwner();
  db.events = db.events.filter((e) => e.id !== id);
  await done(null);
}

// ---------------------------------------------------------------- files
const safeName = (name: string) =>
  name.normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/_+/g, "_").slice(-100) || "file";

/** Shrinks a photo into a small saved copy so it survives a page reload in this tab. */
async function savedCopy(file: File): Promise<string | null> {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return null;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.7);
  } catch {
    return null;
  }
}

async function storeFile(file: File, folder: string) {
  if (file.size > 50 * 1024 * 1024) throw new Error("It's larger than 50 MB");
  const path = `${folder}/${crypto.randomUUID()}-${safeName(file.name)}`;
  rememberUpload(path, file, await savedCopy(file), file.size);
  const row = { storage_path: path, thumb_path: null, file_name: file.name, mime_type: file.type || null, size_bytes: file.size };
  return { path, row };
}

// ---------------------------------------------------------------- website content
export async function fetchSiteContent(): Promise<SiteContent> {
  requireOwner();
  return done(withDefaults(db.site));
}

export async function saveSiteContent(content: SiteContent) {
  requireOwner();
  db.site = copy(content);
  await done(null);
}

export async function uploadSitePhoto(file: File): Promise<string> {
  requireOwner();
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new Error("Use a JPG, PNG, or WebP photo");
  return done((await storeFile(file, "site")).path);
}

export async function removeSitePhoto(path: string) {
  if (path.startsWith("site/")) delete db.files[path];
  await done(null);
}

function addDoc(fields: Partial<Doc> & Pick<Doc, "storage_path" | "file_name" | "kind">): Doc {
  const doc: Doc = {
    id: newId("d"), project_id: null, selection_id: null, uploaded_by: me(), mime_type: null, size_bytes: null, caption: null,
    client_visible: true, show_on_website: false, thumb_path: null, created_at: now(), ...fields,
  };
  db.documents.push(doc);
  return doc;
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
    showOnWebsite?: boolean;
    track?: boolean;
    onProgress?: (fraction: number) => void;
  },
): Promise<string> {
  if (!isOwner() && !(isMember(opts.projectId) && opts.folder === "uploads")) throw new Error("You can't upload there");
  // Pretend to send it, so the progress bar has something to show.
  for (const fraction of [0.2, 0.5, 0.8, 1]) {
    await pause(120);
    opts.onProgress?.(fraction);
  }
  const { path, row } = await storeFile(file, `${opts.projectId}/${opts.folder}`);
  if (opts.track !== false) {
    addDoc({
      ...row,
      project_id: opts.projectId,
      selection_id: opts.selectionId ?? null,
      kind: opts.kind ?? "other",
      caption: opts.caption || null,
      client_visible: opts.clientVisible ?? true,
      show_on_website: (isOwner() && opts.showOnWebsite) ?? false,
    });
  }
  save();
  return path;
}

export interface UploadFailure {
  file: File;
  reason: string;
}

export class UploadsFailed extends Error {
  constructor(public failed: UploadFailure[]) {
    super(failed.length === 1 ? `"${failed[0].file.name}" didn't upload: ${failed[0].reason}` : `${failed.length} files didn't upload`);
  }
}

export class NotSent extends Error {}

export interface UploadProgress {
  done: number;
  total: number;
  fraction: number;
}

/** Same as the real one: a few at a time, carrying on past failures. */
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
  await Promise.all(Array.from({ length: Math.min(3, files.length) }, worker));
  return failures.filter((f): f is UploadFailure => f !== null);
}

export async function deleteProject(id: string) {
  requireOwner();
  db.projects = db.projects.filter((p) => p.id !== id);
  const selectionIds = new Set(db.selections.filter((s) => s.project_id === id).map((s) => s.id));
  db.selections = db.selections.filter((s) => s.project_id !== id);
  db.documents = db.documents.filter((d) => d.project_id !== id && !selectionIds.has(d.selection_id ?? ""));
  for (const p of db.profiles) p.project_members = p.project_members.filter((m) => m.project_id !== id);
  for (const e of db.events) e.event_projects = e.event_projects.filter((t) => t.project_id !== id);
  await done(null);
}

const canSeeDoc = (d: Doc) =>
  d.project_id === null ? isOwner() : isOwner() || (isMember(d.project_id) && (d.client_visible || d.uploaded_by === me()));

export async function fetchDocuments(filter: { projectId?: string; selectionId?: string } = {}): Promise<Doc[]> {
  await pause();
  return copy(
    db.documents
      .filter(canSeeDoc)
      .filter((d) => d.project_id !== null)
      .filter((d) => !filter.projectId || d.project_id === filter.projectId)
      .filter((d) => !filter.selectionId || d.selection_id === filter.selectionId)
      .sort((a, b) => docDate(b).localeCompare(docDate(a))),
  );
}

/** The date a photo or file is sorted and shown by. */
export const docDate = (d: Pick<Doc, "taken_at" | "created_at">) => d.taken_at ?? d.created_at;

// ---------------------------------------------------------------- importing folders of photos
// Stand-ins for the calls in src/lib/api.ts of the same names: photos are kept in this browser tab.
export interface ImportSlot {
  path: string;
  thumbPath: string;
  url: string;
  thumbUrl: string;
  signedAt: number;
}
export interface ImportedPhoto {
  slot: ImportSlot;
  fileName: string;
  sizeBytes: number;
  hasThumb: boolean;
  takenAt: string | null;
  sourceKey: string;
  caption?: string | null;
}

export async function reserveImportSlots(projectId: string, names: string[]): Promise<ImportSlot[]> {
  requireOwner();
  await pause(120);
  return names.map((name) => {
    const id = crypto.randomUUID();
    return { path: `${projectId}/docs/${id}-${safeName(name)}`, thumbPath: `${projectId}/docs/thumbs/${id}.jpg`, url: "", thumbUrl: "", signedAt: Date.now() };
  });
}

export async function sendImported(slot: ImportSlot, full: Blob, thumb: Blob, onProgress?: (fraction: number) => void): Promise<{ hasThumb: boolean }> {
  requireOwner();
  await pause(60);
  // The small copy is what survives a reload here, so it's the one saved with the sample data.
  const small = await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(thumb);
  });
  rememberUpload(slot.path, full, small, full.size);
  rememberUpload(slot.thumbPath, thumb, small, thumb.size);
  onProgress?.(1);
  return { hasThumb: true };
}

export async function saveImported(projectId: string, photos: ImportedPhoto[], opts: { clientVisible: boolean }): Promise<void> {
  requireOwner();
  for (const p of photos) {
    if (db.documents.some((d) => d.storage_path === p.slot.path)) continue; // safe to repeat, as the real one is
    addDoc({
      project_id: projectId,
      storage_path: p.slot.path,
      thumb_path: p.hasThumb ? p.slot.thumbPath : null,
      file_name: p.fileName,
      mime_type: "image/jpeg",
      size_bytes: p.sizeBytes,
      kind: "photo",
      caption: p.caption || null,
      client_visible: opts.clientVisible,
      taken_at: p.takenAt,
      source_key: p.sourceKey,
    });
  }
  await done(null);
}

export async function discardImported(_slots: ImportSlot[]): Promise<void> {}

// A made-up shared album, so the "paste an album link" path can be tried here. Its photos are
// drawn on the spot: a sky, some ground and the outline of a house at a different stage each time.
export interface AlbumPhoto {
  id: string;
  download: string;
  preview: string;
  size: number;
  takenAt: string | null;
  caption: string;
}
export interface Album {
  kind: "sharedstream" | "cloudkit";
  token: string;
  host: string;
  name: string;
  photos: AlbumPhoto[];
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

const ALBUM_STAGES = ["Lot cleared", "Footings poured", "Foundation walls", "Floor framing", "First-floor walls", "Roof trusses", "Roof sheathing", "Windows in", "Siding started", "Siding done", "Drywall hung", "Cabinets set", "Front porch", "Final walkthrough"];

export async function listAlbum(link: string): Promise<Album> {
  requireOwner();
  await pause(500);
  if (!looksLikeAlbumLink(link)) {
    throw new Error("This isn't a shared album's public link. A working link starts with icloud.com/sharedalbum/#… or photos.icloud.com/shared/album/…. Open the shared album on the iPhone and copy its public link.");
  }
  const start = new Date(2025, 2, 3, 9, 30).getTime();
  return {
    kind: "sharedstream",
    token: "SampleAlbum",
    host: "sample",
    name: "Sample job album",
    videos: 1,
    photos: ALBUM_STAGES.map((caption, i) => ({
      id: `sample-photo-${i + 1}`,
      download: `samplefull${String(i).padStart(8, "0")}`,
      preview: `samplesmall${String(i).padStart(8, "0")}`,
      size: 600_000,
      takenAt: new Date(start + i * 11 * 864e5 + i * 47 * 6e4).toISOString(),
      caption: i % 3 === 0 ? caption : "",
    })),
  };
}

export async function albumPhotoUrls(_album: Pick<Album, "kind" | "token" | "host">, photos: { id: string; ref: string }[]): Promise<Record<string, string>> {
  requireOwner();
  await pause(150);
  return Object.fromEntries(photos.map((p) => [p.ref, drawAlbumPhoto(Number(p.ref.slice(-8)), p.ref.startsWith("samplesmall") ? 240 : 1600)]));
}

export async function fetchAlbumPhoto(url: string, name: string): Promise<File> {
  await pause(200);
  const blob = await (await fetch(url)).blob();
  return new File([blob], `${name}.jpg`, { type: "image/jpeg" });
}

function drawAlbumPhoto(i: number, width: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = Math.round(width * 0.75);
  const c = canvas.getContext("2d")!;
  const u = width / 100; // one hundredth of the width, so the drawing scales
  const sky = c.createLinearGradient(0, 0, 0, canvas.height);
  sky.addColorStop(0, `hsl(${205 + (i % 5) * 4} 55% ${62 + (i % 4) * 4}%)`);
  sky.addColorStop(0.62, "#e9eef2");
  c.fillStyle = sky;
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.fillStyle = i < 2 ? "#8a7458" : "#6f8a55";
  c.fillRect(0, 52 * u, canvas.width, canvas.height);
  // The house grows with each photo: slab, then walls, then a roof, then windows and a door.
  const left = 28 * u;
  const base = 56 * u;
  c.fillStyle = "#b9b4aa";
  c.fillRect(left - 2 * u, base, 48 * u, 2.5 * u);
  if (i >= 3) {
    c.fillStyle = i >= 8 ? "#d9d2c3" : "#d8b98a";
    c.fillRect(left, base - Math.min(20, (i - 2) * 7) * u, 44 * u, Math.min(20, (i - 2) * 7) * u);
  }
  if (i >= 5) {
    c.fillStyle = i >= 6 ? "#4a5560" : "#c9a46f";
    c.beginPath();
    c.moveTo(left - 4 * u, base - 20 * u);
    c.lineTo(left + 22 * u, base - 34 * u);
    c.lineTo(left + 48 * u, base - 20 * u);
    c.closePath();
    c.fill();
  }
  if (i >= 7) {
    c.fillStyle = "#7fa3bd";
    c.fillRect(left + 6 * u, base - 15 * u, 8 * u, 8 * u);
    c.fillRect(left + 30 * u, base - 15 * u, 8 * u, 8 * u);
    c.fillStyle = "#5b4636";
    c.fillRect(left + 19 * u, base - 13 * u, 6 * u, 13 * u);
  }
  return canvas.toDataURL("image/jpeg", 0.85);
}

export async function fetchSourceKeys(projectId: string): Promise<string[]> {
  requireOwner();
  await pause(80);
  return db.documents.filter((d) => d.project_id === projectId && d.source_key).map((d) => d.source_key!);
}

export async function deleteDocument(doc: Doc) {
  if (!isOwner() && doc.uploaded_by !== me()) throw new Error("You can only delete your own uploads");
  db.documents = db.documents.filter((d) => d.id !== doc.id);
  await done(null);
}

export async function setDocumentVisibility(id: string, client_visible: boolean) {
  requireOwner();
  Object.assign(db.documents.find((d) => d.id === id) ?? {}, { client_visible });
  await done(null);
}

export async function setShowOnWebsite(id: string, show_on_website: boolean) {
  requireOwner();
  Object.assign(db.documents.find((d) => d.id === id) ?? {}, { show_on_website });
  await done(null);
}

export async function updateDocument(id: string, fields: { caption?: string | null; kind?: DocumentKind }) {
  requireOwner();
  Object.assign(db.documents.find((d) => d.id === id) ?? {}, fields);
  await done(null);
}

export async function updateDocuments(ids: string[], fields: { client_visible?: boolean; show_on_website?: boolean }) {
  requireOwner();
  for (const d of db.documents) if (ids.includes(d.id)) Object.assign(d, fields);
  await done(null);
}

export async function deleteDocuments(docs: Doc[]) {
  requireOwner();
  const ids = new Set(docs.map((d) => d.id));
  db.documents = db.documents.filter((d) => !ids.has(d.id));
  await done(null);
}

type FileArea = "project-files" | "quote-uploads";

export async function signedUrls(area: FileArea, paths: string[]): Promise<Record<string, string>> {
  await pause(80);
  const readable = (p: string) => {
    if (isOwner()) return true;
    if (area === "quote-uploads" || getRole() !== "client") return false;
    const [projectId, folder] = p.split("/");
    if (folder === "options") return isMember(projectId);
    return db.documents.some((d) => d.storage_path === p && canSeeDoc(d));
  };
  const out: Record<string, string> = {};
  for (const p of new Set(paths.filter(Boolean))) {
    const u = readable(p) ? fileUrl(p) : undefined;
    if (u) out[p] = u;
  }
  return out;
}

export interface FileUsage {
  areas: { area: FileArea; files: number; bytes: number }[];
}
export async function fetchFileUsage(): Promise<FileUsage> {
  requireOwner();
  await pause();
  const quoteFiles = new Set(db.quotes.flatMap((q) => q.file_paths));
  const sum = (inArea: (path: string) => boolean) => {
    const list = Object.entries(db.files).filter(([p]) => inArea(p));
    return { files: list.length, bytes: list.reduce((s, [, f]) => s + f.size, 0) };
  };
  return {
    areas: [
      { area: "project-files", ...sum((p) => !quoteFiles.has(p)) },
      { area: "quote-uploads", ...sum((p) => quoteFiles.has(p)) },
    ],
  };
}

// ---------------------------------------------------------------- selections
const canSeeSelection = (s: Selection) => isOwner() || isMember(s.project_id);

export async function fetchSelections(projectId?: string): Promise<Selection[]> {
  await pause();
  return copy(
    db.selections
      .filter(canSeeSelection)
      .filter((s) => !projectId || s.project_id === projectId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at)),
  );
}

export async function fetchSelection(id: string): Promise<Selection> {
  await pause();
  const s = db.selections.find((x) => x.id === id && canSeeSelection(x));
  if (!s) throw new Error("Selection not found");
  return copy(s);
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
  requireOwner();
  const id = newId("s-");
  const sel: Selection = {
    id, ...input, instructions: input.instructions || null, status: "requested", client_note: null, staff_note: null,
    chosen_option_id: null, submitted_at: null, decided_at: null, created_at: now(), selection_options: [],
  };
  for (const [i, opt] of options.entries()) {
    if (!opt.label.trim()) continue;
    const image_path = opt.image ? await uploadToProject(opt.image, { projectId: input.project_id, folder: "options", track: false }) : null;
    sel.selection_options.push({ id: newId("o"), selection_id: id, label: opt.label.trim(), description: opt.description || null, image_path, sort_order: i });
  }
  db.selections.push(sel);
  await done(null);
}

export async function submitSelection(sel: Selection, note: string, optionId: string | null, files: File[], onProgress?: (progress: UploadProgress) => void) {
  const row = db.selections.find((s) => s.id === sel.id);
  if (!row || !isMember(row.project_id)) throw new Error("Only the client can submit this selection (switch to the client view).");
  if (row.status !== "requested" && row.status !== "revision_requested") throw new Error("This selection was already submitted");
  const failed = await uploadAll(
    files,
    (file, onFile) => uploadToProject(file, { projectId: row.project_id, folder: "uploads", kind: "selection", selectionId: row.id, onProgress: onFile }),
    onProgress,
  );
  if (failed.length) throw new UploadsFailed(failed);
  Object.assign(row, { status: "submitted", client_note: note || null, chosen_option_id: optionId, submitted_at: now() });
  await done(null);
}

export async function decideSelection(id: string, approve: boolean, note: string) {
  requireOwner();
  Object.assign(db.selections.find((s) => s.id === id) ?? {}, {
    status: approve ? "approved" : "revision_requested",
    staff_note: note || null,
    decided_at: now(),
  });
  await done(null);
}

export async function deleteSelection(id: string) {
  requireOwner();
  db.selections = db.selections.filter((s) => s.id !== id);
  await done(null);
}

// ---------------------------------------------------------------- quotes
export async function fetchQuotes(): Promise<Quote[]> {
  await pause();
  if (!isOwner()) return [];
  return copy(db.quotes.filter((q) => q.status !== "draft").sort((a, b) => (b.submitted_at ?? "").localeCompare(a.submitted_at ?? "")));
}

export async function updateQuote(id: string, fields: { status?: QuoteStatus; staff_notes?: string; project_id?: string }) {
  requireOwner();
  Object.assign(db.quotes.find((q) => q.id === id) ?? {}, fields);
  await done(null);
}

// ---------------------------------------------------------------- people
export async function fetchPeople(): Promise<PersonRow[]> {
  await pause();
  return copy(db.profiles.filter((p) => isOwner() || p.id === me()).sort((a, b) => a.full_name.localeCompare(b.full_name)));
}

export async function sendSignInEmail(): Promise<{ sent: true }> {
  await pause();
  return { sent: true };
}

export async function deleteUser(userId: string): Promise<{ deleted: true }> {
  requireOwner();
  if (userId === me()) throw new Error("You can't delete yourself");
  db.profiles = db.profiles.filter((p) => p.id !== userId);
  await done(null);
  return { deleted: true };
}

// ---------------------------------------------------------------- assistant
export interface AssistantTurn {
  from: "owner" | "assistant";
  text: string;
}

export interface AssistantAnswer {
  reply: string;
  actions: { tool: string; args: Record<string, unknown> }[];
}

export async function assistantReady(): Promise<boolean> {
  return isOwner();
}

/**
 * The real assistant asks an AI service, which the demo has no key for. This stand-in recognises
 * a handful of phrasings by simple pattern matching, enough to show how asking, the plan and the
 * confirm step work. What it proposes goes through exactly the same checks as the real thing.
 */
export async function askAssistant(text: string, _history: AssistantTurn[] = []): Promise<AssistantAnswer> {
  requireOwner();
  await pause(500);
  const said = text.toLowerCase().replace(/[.?!]+$/, "");
  const one = (tool: string, args: Record<string, unknown>): AssistantAnswer => ({ reply: "", actions: [{ tool, args }] });
  const say = (reply: string): AssistantAnswer => ({ reply, actions: [] });
  // "hartley" finds Hartley Residence; so does "the hartleys".
  const project = db.projects.find((p) => said.includes(p.name.split(" ")[0].toLowerCase()));
  const titled = <T extends { title: string }>(rows: T[]) => {
    const shared = (r: T) => r.title.toLowerCase().split(/\W+/).filter((w) => w.length > 3 && said.includes(w)).length;
    return rows.reduce<T | undefined>((best, r) => (shared(r) > (best ? shared(best) : 0) ? r : best), undefined);
  };
  const day = (() => {
    const today = new Date();
    const on = (d: Date) => d.toLocaleDateString("en-CA");
    if (/\btoday\b/.test(said)) return on(today);
    if (/\btomorrow\b/.test(said)) return on(new Date(today.getTime() + 864e5));
    const weekday = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].findIndex((name) => said.includes(name));
    if (weekday < 0) return "";
    return on(new Date(today.getTime() + (((weekday - today.getDay() + 7) % 7) || 7) * 864e5));
  })();
  const at = (() => {
    const m = said.match(/\b(?:at|from)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
    if (!m) return "";
    let hour = Number(m[1]) % 12;
    // "at 2" on a job site means the afternoon; "at 9" means the morning.
    if (m[3] ? m[3].startsWith("p") : hour > 0 && hour < 7) hour += 12;
    return `${String(hour).padStart(2, "0")}:${m[2] ?? "00"}`;
  })();
  const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

  if (/what'?s waiting|waiting on me|need(s)? my attention/.test(said)) {
    const review = db.selections.filter((s) => s.status === "submitted").length;
    const fresh = db.quotes.filter((q) => q.status === "new").length;
    return say(`${review === 1 ? "One selection is" : `${review} selections are`} waiting for your review, and there ${fresh === 1 ? "is one new inquiry" : `are ${fresh} new inquiries`}.`);
  }
  if (/^(show|open|go to|take me)/.test(said)) {
    if (/photo|picture|file/.test(said)) return project ? one("open_page", { page: "project_photos", project_id: project.id }) : say("Which project's photos?");
    for (const [word, page] of [["calendar", "calendar"], ["inquir", "inquiries"], ["selection", "selections"], ["people", "people"], ["website", "website"]]) {
      if (said.includes(word)) return one("open_page", { page });
    }
    return project ? one("open_page", { page: "project", project_id: project.id }) : say("Which page would you like?");
  }
  if (/\b(move|reschedule|push)\b/.test(said)) {
    const event = titled(db.events);
    if (!event) return say("I couldn't tell which calendar entry you mean.");
    if (!day) return say(`Which day should "${event.title}" move to?`);
    return one("move_event", { event_id: event.id, date: day, ...(at && { start_time: at }) });
  }
  if (/\bapprove\b/.test(said)) {
    const selection = titled(db.selections.filter((s) => s.status === "submitted"));
    return selection ? one("decide_selection", { selection_id: selection.id, approve: true }) : say("I couldn't find a selection waiting for your review that matches.");
  }
  const choose = said.match(/\b(?:choose|pick|select|decide on)\s+(?:an?\s+|the\s+|their\s+)?(.+?)(?:\s+by\s+.*)?$/);
  if (choose) {
    if (!project) return say("Which project is that for?");
    return one("request_selection", { project_id: project.id, title: capital(choose[1]), ...(day && { due_date: day }) });
  }
  const mark = said.match(/\b(?:mark|set)\b.*\b(complete|completed|finished|done|on hold|planning)\b/);
  if (mark) {
    if (!project) return say("Which project?");
    const status = mark[1] === "on hold" ? "on_hold" : mark[1] === "planning" ? "planning" : "complete";
    return one("set_project_status", { project_id: project.id, status });
  }
  const add = said.match(/^(?:add|put|schedule|book)\s+(?:an?\s+|the\s+)?(.+?)(?:\s+(?:on|for|at|today|tomorrow|this|next)\b.*)?$/);
  if (add) {
    if (!day) return say(`Which day is "${add[1]}"?`);
    return one("add_event", { title: capital(add[1]), date: day, ...(at && { start_time: at }), project_ids: project ? [project.id] : [] });
  }
  return say("This demo's assistant only knows a few phrasings (the real one understands plain speech). Try “Put a framing inspection for Hartley on Friday at 9”, “Move the window delivery to Monday”, “Show me the Nguyen photos” or “What's waiting on me?”");
}

export async function inviteUser(input: { email: string; fullName: string; role: "client" | "staff"; projectId?: string }) {
  requireOwner();
  const email = input.email.trim().toLowerCase();
  let person = db.profiles.find((p) => p.email.toLowerCase() === email);
  const invited = !person;
  if (!person) {
    person = { id: newId("u-"), email, full_name: input.fullName, phone: null, role: input.role, feed_token: newId("t"), project_members: [] };
    db.profiles.push(person);
  }
  if (input.projectId && !person.project_members.some((m) => m.project_id === input.projectId)) person.project_members.push({ project_id: input.projectId });
  await done(null);
  return { userId: person.id, invited }; // in the demo nothing is actually emailed
}

export async function removeMember(projectId: string, userId: string) {
  requireOwner();
  const person = db.profiles.find((p) => p.id === userId);
  if (person) person.project_members = person.project_members.filter((m) => m.project_id !== projectId);
  await done(null);
}

export async function setUserRole(userId: string, role: string) {
  requireOwner();
  if (userId === me()) throw new Error("You can't change your own role");
  Object.assign(db.profiles.find((p) => p.id === userId) ?? {}, { role });
  await done(null);
}

export async function updateMyProfile(id: string, fields: { full_name: string; phone: string | null }) {
  if (id !== me()) throw new Error("You can only change your own profile");
  Object.assign(db.profiles.find((p) => p.id === id) ?? {}, fields);
  await done(null);
}

export async function rotateFeedToken(): Promise<string> {
  const person = db.profiles.find((p) => p.id === me());
  if (person) person.feed_token = newId("demo-feed-");
  await done(null);
  return person?.feed_token ?? "";
}

/** In the demo the calendar link is only an example; it doesn't point at a real feed. */
export const feedUrl = (token: string) => `https://example.com/sample-calendar-feed.ics?token=${token}`;

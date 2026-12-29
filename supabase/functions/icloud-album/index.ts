// Owner only: reads a shared iCloud album from its public link, for the portal's Import photos
// page. Apple's album services don't let other websites call them from the browser, so the portal
// asks here instead.
//   { action: "list", link } -> { kind, token, host, name, photos: [{ id, download, preview, takenAt, caption, size }], videos }
//   { action: "urls", kind, token, host, photos: [{ id, ref }] } -> { urls: { ref: download link } }
//   { action: "photo", url } -> the photo itself (only from Apple's photo servers)
//
// Two kinds of public link are read. Older links (icloud.com/sharedalbum/#...) use Apple's
// sharedstreams service and need Public Website turned on. Newer links (photos.icloud.com/shared/
// album/...) are CloudKit shared collections. Neither service is documented by Apple, so everything
// read from them is checked before use.
import { callerClient, callerIs, corsHeaders, HttpError, json, serve } from "../_shared/util.ts";

const FIRST_HOST = "p23-sharedstreams.icloud.com"; // Apple answers with the right one if it's another
const ALBUM_HOST = /^p\d{1,3}-sharedstreams\.icloud\.com$/;
const LEGACY_TOKEN = /^[A-Za-z0-9]{8,64}$/;
const CLOUD_TOKEN = /^[A-Za-z0-9_-]{8,64}$/;
const CLOUD_REF = /^ck:([A-Za-z0-9+/=_-]{8,128}):(full|thumb)$/;
const PHOTO_ID = /^[A-Za-z0-9+/=_-]{8,128}$/;
const CHECKSUM = /^[A-Za-z0-9]{16,128}$/;
const SAFELINKS = /^([a-z0-9-]+\.)*safelinks\.protection\.outlook\.com$/i;
const CLOUDKIT_HOST = /^p\d{1,3}-ckdatabasews\.icloud\.com$/;
const CLOUDKIT_API = "https://ckdatabasews.icloud.com";
const CLOUDKIT_CONTAINER = "com.apple.photos.cloud";
const CLOUDKIT_BUILD = "2646Build24";
const MAX_LINK = 4096;
const MAX_URLS = 50;
const MAX_CLOUD_PAGES = 100;
const MAX_PHOTO_BYTES = 60 * 1024 * 1024;
const TIMEOUT_MS = 25_000;

const LINK_HELP =
  "Paste a shared iCloud album link. A working link starts with icloud.com/sharedalbum/#… or photos.icloud.com/shared/album/… (a link forwarded by email is fine too). To get one, open the shared album on the iPhone and copy its public link.";

type AlbumKind = "sharedstream" | "cloudkit";
type Link = { kind: AlbumKind; token: string };
type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** Parses a pasted link, including one wrapped by Outlook's SafeLinks, without following redirects. */
function linkFrom(value: unknown): Link {
  if (typeof value !== "string") throw new HttpError(400, "Paste the album's link");
  const text = value.trim();
  if (!text) throw new HttpError(400, "Paste the album's link");
  if (text.length > MAX_LINK) throw new HttpError(400, LINK_HELP);
  if (LEGACY_TOKEN.test(text)) return { kind: "sharedstream", token: text };

  let url = parseUrl(text);
  for (let hop = 0; hop < 3 && SAFELINKS.test(url.hostname); hop++) {
    const inner = url.searchParams.get("url");
    if (!inner) throw new HttpError(400, LINK_HELP);
    url = parseUrl(inner.trim());
  }
  if (SAFELINKS.test(url.hostname)) throw new HttpError(400, LINK_HELP);

  const apple = /(^|\.)icloud\.com$/i.test(url.hostname);
  if (apple && url.pathname.startsWith("/sharedalbum")) {
    const token = url.hash.replace(/^#/, "").split(/[;/?&]/)[0];
    if (LEGACY_TOKEN.test(token)) return { kind: "sharedstream", token };
  }
  if (apple) {
    const match = url.pathname.match(/^\/shared\/album\/([^/]+)\/?$/);
    if (match) {
      let token = "";
      try {
        token = decodeURIComponent(match[1]);
      } catch {
        // Treated as an invalid link below.
      }
      if (CLOUD_TOKEN.test(token)) return { kind: "cloudkit", token };
    }
  }
  throw new HttpError(400, LINK_HELP);
}

function parseUrl(text: string): URL {
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Not http");
    return url;
  } catch {
    throw new HttpError(400, "That doesn't look like a link. Copy the album's link and paste it here.");
  }
}

async function ask(host: string, token: string, what: "webstream" | "webasseturls", body: unknown): Promise<Response> {
  return await fetch(`https://${host}/${token}/sharedstreams/${what}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

interface Derivative {
  checksum?: unknown;
  fileSize?: unknown;
  width?: unknown;
  height?: unknown;
}

/** An older album's contents, following Apple's "ask this other server" answer when it gives one. */
async function readLegacyAlbum(token: string): Promise<{ host: string; album: Record<string, unknown> }> {
  let host = FIRST_HOST;
  for (let hop = 0; hop < 3; hop++) {
    const res = await ask(host, token, "webstream", { streamCtag: null });
    const data = await res.json().catch(() => null);
    const elsewhere = data?.["X-Apple-MMe-Host"] ?? res.headers.get("X-Apple-MMe-Host");
    if (typeof elsewhere === "string" && elsewhere !== host) {
      if (!ALBUM_HOST.test(elsewhere)) break;
      host = elsewhere;
      continue;
    }
    if (res.status === 404) {
      throw new HttpError(404, "Apple couldn't find that album. Check that Public Website is still turned on for it, then copy the link again.");
    }
    if (!res.ok || !data || !Array.isArray(data.photos)) break;
    return { host, album: data };
  }
  throw new HttpError(502, "Apple's album service didn't answer the way it normally does. Try again in a few minutes.");
}

function listLegacy(token: string, host: string, album: Record<string, unknown>) {
  let videos = 0;
  const photos = [];
  for (const item of album.photos as Record<string, unknown>[]) {
    if (item.mediaAssetType === "video") {
      videos++;
      continue;
    }
    const id = item.photoGuid;
    const sizes = Object.values((item.derivatives ?? {}) as Record<string, Derivative>)
      .map((d) => ({ checksum: d.checksum, size: Number(d.fileSize) || 0, side: Math.max(Number(d.width) || 0, Number(d.height) || 0) }))
      .filter((d): d is { checksum: string; size: number; side: number } => typeof d.checksum === "string" && CHECKSUM.test(d.checksum))
      .sort((a, b) => b.size - a.size);
    if (typeof id !== "string" || !PHOTO_ID.test(id) || !sizes.length) continue;
    const taken = typeof item.dateCreated === "string" ? new Date(item.dateCreated) : null;
    photos.push({
      id,
      download: sizes[0].checksum, // the largest copy Apple keeps
      preview: sizes[sizes.length - 1].checksum, // the smallest, for a quick look
      size: sizes[0].size,
      takenAt: taken && !Number.isNaN(taken.getTime()) ? taken.toISOString() : null,
      caption: typeof item.caption === "string" ? item.caption.trim().slice(0, 300) : "",
    });
  }
  return {
    kind: "sharedstream" as const,
    token,
    host,
    name: typeof album.streamName === "string" ? album.streamName.trim().slice(0, 120) : "",
    photos,
    videos,
  };
}

async function urlsLegacy(token: string, host: string, photos: { id: string; ref: string }[]): Promise<Record<string, string>> {
  if (!LEGACY_TOKEN.test(token) || !ALBUM_HOST.test(host)) throw new HttpError(400, "Invalid album");
  const wanted = new Set<string>();
  const ids = new Set<string>();
  for (const p of photos) {
    if (!PHOTO_ID.test(p.id) || !CHECKSUM.test(p.ref)) throw new HttpError(400, "Invalid photos");
    ids.add(p.id);
    wanted.add(p.ref);
  }
  const res = await ask(host, token, "webasseturls", { photoGuids: [...ids] });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || typeof data.items !== "object" || data.items === null) throw new HttpError(502, "Apple's album service didn't hand over the photos. Try again in a few minutes.");
  const urls: Record<string, string> = {};
  for (const [checksum, item] of Object.entries(data.items as Record<string, { url_location?: unknown; url_path?: unknown }>)) {
    if (!wanted.has(checksum) || typeof item?.url_location !== "string" || typeof item?.url_path !== "string") continue;
    const url = photoUrl(`https://${item.url_location}${item.url_path}`);
    if (url) urls[checksum] = url;
  }
  return urls;
}

// ---------------------------------------------------------------- newer CloudKit shared albums

interface CloudAccess {
  shareToken: string;
  token: string;
  partition: string;
  zoneID: JsonObject;
  title: string;
}

const cloudHeaders = { "Content-Type": "text/plain", Origin: "https://photos.icloud.com" };

/** The share behind a photos.icloud.com/shared/album/... link, and its short-lived public access. */
async function resolveCloud(token: string): Promise<CloudAccess> {
  const url = new URL(`${CLOUDKIT_API}/database/1/${CLOUDKIT_CONTAINER}/production/public/records/resolve`);
  url.searchParams.set("remapEnums", "true");
  url.searchParams.set("getCurrentSyncToken", "true");
  url.searchParams.set("clientBuildNumber", CLOUDKIT_BUILD);
  url.searchParams.set("clientMasteringNumber", CLOUDKIT_BUILD);
  url.searchParams.set("sharing_url_key", token);

  const res = await fetch(url, {
    method: "POST",
    headers: cloudHeaders,
    body: JSON.stringify({ shortGUIDs: [{ value: token }] }),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  const results = isObject(data) && Array.isArray(data.results) ? data.results : null;
  if (res.status === 404 || (res.ok && results && !results.length)) {
    throw new HttpError(404, "Apple couldn't find that album. Check that it is still shared, then copy the link again.");
  }
  const result = results?.[0];
  if (!res.ok || !isObject(result)) throw new HttpError(502, "Apple's album service didn't answer the way it normally does. Try again in a few minutes.");

  if (result.requireAppleLogin === true) {
    throw new HttpError(400, "This album needs an iCloud sign-in, so it can't be imported. Turn on public sharing for it, or use one of the other ways below.");
  }
  if (result.containerIdentifier !== CLOUDKIT_CONTAINER || result.environment !== "production" || result.databaseScope !== "SHARED") {
    throw new HttpError(502, "Apple's album service didn't answer the way it normally does. Try again in a few minutes.");
  }

  const zoneID = result.zoneID;
  if (!isObject(zoneID) || typeof zoneID.zoneName !== "string" || typeof zoneID.ownerRecordName !== "string" || typeof zoneID.zoneType !== "string") {
    throw new HttpError(502, "Apple's album service didn't answer the way it normally does. Try again in a few minutes.");
  }
  const share = isObject(result.share) ? result.share : null;
  const rawFields = share ? share.fields : undefined;
  const fields = isObject(rawFields) ? rawFields : {};
  const expiryField = fields.expiryDate;
  const expiry = isObject(expiryField) ? Number(expiryField.value) : 0;
  if (expiry && expiry < Date.now()) throw new HttpError(404, "This shared album has expired. Ask for a new link, or use one of the other ways below.");

  const access = result.anonymousPublicAccess;
  if (!isObject(access) || typeof access.token !== "string" || !access.token || typeof access.databasePartition !== "string") {
    throw new HttpError(400, "This album isn't shared publicly, so it can't be imported. Turn on public sharing for it, or use one of the other ways below.");
  }
  const titleField = fields["cloudkit.title"];
  const title = isObject(titleField) && typeof titleField.value === "string" ? titleField.value : "";
  return { shareToken: token, token: access.token, partition: cloudPartition(access.databasePartition), zoneID, title };
}

/** Apple's per-share database host, only if it is one of Apple's CloudKit servers. */
function cloudPartition(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !CLOUDKIT_HOST.test(url.hostname) || url.username || url.password || (url.port !== "" && url.port !== "443")) throw new Error("Unexpected host");
    return url.origin;
  } catch {
    throw new HttpError(502, "Apple's album service didn't answer the way it normally does. Try again in a few minutes.");
  }
}

async function cloudPost(access: CloudAccess, path: string, body: unknown): Promise<JsonObject> {
  const url = new URL(`${access.partition}/database/1/${CLOUDKIT_CONTAINER}/production/shared/${path}`);
  url.searchParams.set("remapEnums", "true");
  url.searchParams.set("getCurrentSyncToken", "true");
  url.searchParams.set("clientBuildNumber", CLOUDKIT_BUILD);
  url.searchParams.set("clientMasteringNumber", CLOUDKIT_BUILD);
  url.searchParams.set("sharing_url_key", access.shareToken);
  url.searchParams.set("publicAccessAuthToken", access.token);

  const res = await fetch(url, {
    method: "POST",
    headers: cloudHeaders,
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !isObject(data)) throw new HttpError(502, "Apple's album service didn't hand over the photos. Try again in a few minutes.");
  return data;
}

/** Every asset and master record in a newer shared album. */
async function readCloudAlbum(token: string): Promise<{ access: CloudAccess; records: JsonObject[] }> {
  const access = await resolveCloud(token);
  const records: JsonObject[] = [];
  let marker = "";
  for (let page = 0; page < MAX_CLOUD_PAGES; page++) {
    const body: Record<string, unknown> = {
      query: {
        recordType: "CPLAssetAndMasterByAssetDate",
        filterBy: [{ fieldName: "direction", comparator: "EQUALS", fieldValue: { value: "DESCENDING", type: "STRING" } }],
      },
      zoneID: access.zoneID,
      resultsLimit: 200,
    };
    if (marker) body.continuationMarker = marker;
    const data = await cloudPost(access, "records/query", body);
    if (Array.isArray(data.records)) records.push(...data.records.filter(isObject));
    marker = typeof data.continuationMarker === "string" ? data.continuationMarker : "";
    if (!marker) return { access, records };
  }
  throw new HttpError(502, "That album is too large to read in one go. Try again in a few minutes.");
}

function field(record: JsonObject, name: string): unknown {
  const fields = isObject(record.fields) ? record.fields : null;
  const value = fields && isObject(fields[name]) ? fields[name].value : undefined;
  return value;
}

const textField = (record: JsonObject, name: string): string => {
  const value = field(record, name);
  return typeof value === "string" ? value : "";
};
const numberField = (record: JsonObject, name: string): number => {
  const value = Number(field(record, name));
  return Number.isFinite(value) ? value : 0;
};

const EXTENSIONS: [RegExp, string][] = [
  [/jpe?g/i, "jpg"],
  [/png/i, "png"],
  [/hei[cf]/i, "heic"],
  [/webp/i, "webp"],
  [/gif/i, "gif"],
  [/tiff?/i, "tiff"],
];

/** A download link for one derivative of a CloudKit photo, with the filename suffix browsers expect. */
function cloudDerivative(master: JsonObject, slot: "resJPEGThumbRes" | "resJPEGMedRes" | "resOriginalRes"): { url: string; size: number } | null {
  const value = field(master, slot);
  if (!isObject(value) || typeof value.downloadURL !== "string" || !value.downloadURL) return null;
  const type = textField(master, slot.replace(/Res$/, "FileType")) || textField(master, "itemType");
  let ext = EXTENSIONS.find(([pattern]) => pattern.test(type))?.[1] ?? "";
  if (!ext && slot !== "resOriginalRes") ext = "jpg";
  if (!ext) return null;
  const url = photoUrl(value.downloadURL.replaceAll("${f}", encodeURIComponent(`photo.${ext}`)));
  return url ? { url, size: Number(value.size) || 0 } : null;
}

function chosenDerivative(master: JsonObject, variant: "full" | "thumb"): { url: string; size: number } | null {
  const slots = variant === "thumb"
    ? (["resJPEGThumbRes", "resJPEGMedRes", "resOriginalRes"] as const)
    : (["resJPEGMedRes", "resOriginalRes", "resJPEGThumbRes"] as const);
  for (const slot of slots) {
    const found = cloudDerivative(master, slot);
    if (found) return found;
  }
  return null;
}

const cloudRef = (master: string, variant: "full" | "thumb") => `ck:${master}:${variant}`;

function refParts(ref: string): { master: string; variant: "full" | "thumb" } | null {
  const match = CLOUD_REF.exec(ref);
  return match ? { master: match[1], variant: match[2] as "full" | "thumb" } : null;
}

function isVideo(asset: JsonObject, master: JsonObject): boolean {
  const item = textField(master, "itemType").toLowerCase();
  return numberField(master, "dataClassType") === 2 || numberField(asset, "duration") > 0 || /(quicktime|mpeg|mp4|video|avi)/.test(item);
}

function isImage(master: JsonObject): boolean {
  const item = textField(master, "itemType").toLowerCase();
  return numberField(master, "dataClassType") === 1 || /^public\.(jpe?g|png|hei[cf]|tiff?|webp|gif|bmp)/.test(item);
}

function dateValue(...values: number[]): string | null {
  for (const value of values) {
    if (!value) continue;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return null;
}

function listCloud(token: string, access: CloudAccess, records: JsonObject[]) {
  const masters = new Map<string, JsonObject>();
  const assets: JsonObject[] = [];
  for (const record of records) {
    if (record.recordType === "CPLMaster" && typeof record.recordName === "string") masters.set(record.recordName, record);
    else if (record.recordType === "CPLAsset") assets.push(record);
  }

  let videos = 0;
  const photos = [];
  for (const asset of assets) {
    const masterRef = field(asset, "masterRef");
    const masterName = isObject(masterRef) && typeof masterRef.recordName === "string" ? masterRef.recordName : "";
    const master = masters.get(masterName);
    if (!master || !CLOUD_REF.test(`ck:${masterName}:full`)) continue;
    if (isVideo(asset, master)) {
      videos++;
      continue;
    }
    if (!isImage(master)) continue;
    const full = chosenDerivative(master, "full");
    const preview = chosenDerivative(master, "thumb");
    const id = asset.recordName;
    if (!full || !preview || typeof id !== "string" || !PHOTO_ID.test(id)) continue;
    photos.push({
      id,
      download: cloudRef(masterName, "full"),
      preview: cloudRef(masterName, "thumb"),
      size: full.size,
      takenAt: dateValue(numberField(asset, "assetDate"), numberField(master, "originalCreationDate")),
      caption: "",
    });
  }

  return {
    kind: "cloudkit" as const,
    token,
    host: "",
    name: access.title.trim().slice(0, 120),
    photos,
    videos,
  };
}

async function urlsCloud(token: string, photos: { id: string; ref: string }[]): Promise<Record<string, string>> {
  if (!CLOUD_TOKEN.test(token)) throw new HttpError(400, "Invalid album");
  const wanted = new Map<string, { master: string; variant: "full" | "thumb" }>();
  for (const photo of photos) {
    if (!PHOTO_ID.test(photo.id)) throw new HttpError(400, "Invalid photos");
    const parts = refParts(photo.ref);
    if (!parts) throw new HttpError(400, "Invalid photos");
    wanted.set(photo.ref, parts);
  }
  const access = await resolveCloud(token);
  const masterIds = [...new Set([...wanted.values()].map((p) => p.master))];
  const data = await cloudPost(access, "records/lookup", {
    records: masterIds.map((recordName) => ({ recordName })),
    zoneID: access.zoneID,
  });
  const records = new Map<string, JsonObject>();
  for (const record of Array.isArray(data.records) ? data.records : []) {
    if (isObject(record) && typeof record.recordName === "string") records.set(record.recordName, record);
  }
  const urls: Record<string, string> = {};
  for (const [ref, { master, variant }] of wanted) {
    const record = records.get(master);
    const found = record ? chosenDerivative(record, variant) : null;
    if (found) urls[ref] = found.url;
  }
  return urls;
}

serve(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
  const body = await req.json().catch(() => null);
  if (!body || typeof body.action !== "string") throw new HttpError(400, "Invalid request");
  const { client } = await callerClient(req);
  if (!(await callerIs(client, "is_owner"))) throw new HttpError(403, "Only the owner can do that");

  switch (body.action) {
    case "list": {
      const link = linkFrom(body.link);
      if (link.kind === "cloudkit") {
        const { access, records } = await readCloudAlbum(link.token);
        return json(listCloud(link.token, access, records));
      }
      const { host, album } = await readLegacyAlbum(link.token);
      return json(listLegacy(link.token, host, album));
    }

    case "urls": {
      const kind: AlbumKind = body.kind === "cloudkit" ? "cloudkit" : "sharedstream";
      if (!Array.isArray(body.photos) || !body.photos.length || body.photos.length > MAX_URLS) throw new HttpError(400, "Invalid photos");
      const photos = body.photos.map((p: unknown) => {
        if (!isObject(p) || typeof p.id !== "string") throw new HttpError(400, "Invalid photos");
        // "checksum" is what older portal pages called the same opaque reference.
        const ref = typeof p.ref === "string" ? p.ref : typeof p.checksum === "string" ? p.checksum : "";
        return { id: p.id, ref };
      });
      if (kind === "cloudkit") return json({ urls: await urlsCloud(String(body.token ?? ""), photos) });
      if (typeof body.token !== "string" || typeof body.host !== "string") throw new HttpError(400, "Invalid album");
      return json({ urls: await urlsLegacy(body.token, body.host, photos) });
    }

    case "photo": {
      const url = typeof body.url === "string" ? photoUrl(body.url) : null;
      if (!url) throw new HttpError(400, "Invalid photo");
      const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
      const length = Number(res.headers.get("Content-Length") ?? 0);
      if (!res.ok || !res.body || length > MAX_PHOTO_BYTES) throw new HttpError(502, "Apple didn't send that photo");
      // Passed straight through, never read here. Sent as plain bytes; the portal works out the kind of picture.
      return new Response(res.body, {
        headers: { ...corsHeaders, "Content-Type": "application/octet-stream", "Cache-Control": "no-store" },
      });
    }

    default:
      throw new HttpError(400, "Invalid request");
  }
});

/** The link, only if it points at Apple's photo servers over https (nothing else is ever fetched). */
function photoUrl(value: string): string | null {
  try {
    const url = new URL(value);
    const apple = /(^|\.)icloud-content\.com$/i.test(url.hostname);
    return url.protocol === "https:" && apple && !url.username && !url.password && (url.port === "" || url.port === "443") ? url.toString() : null;
  } catch {
    return null;
  }
}

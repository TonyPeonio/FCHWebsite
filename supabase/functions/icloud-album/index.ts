// Owner only: reads a shared iCloud album from its public link, for the portal's Import photos
// page. Apple's album service doesn't let other websites call it from the browser, so the portal
// asks here instead.
//   { action: "list", link }               -> { token, host, name, photos: [{ id, checksum, preview, takenAt, caption, size }], videos }
//   { action: "urls", token, host, photos: [{ id, checksum }] } -> { urls: { checksum: download link } }
//   { action: "photo", url }               -> the photo itself (only from Apple's photo servers)
//
// This is the service behind icloud.com/sharedalbum pages. Apple doesn't document it, so it could
// change; everything read from it is checked before use. It works for albums with "Public Website"
// turned on (albums made before iOS 27). Albums made in iOS 27 or later share a different kind of
// link, which this can't read.
import { callerClient, callerIs, corsHeaders, HttpError, json, serve } from "../_shared/util.ts";

const FIRST_HOST = "p23-sharedstreams.icloud.com"; // Apple answers with the right one if it's another
const ALBUM_HOST = /^p\d{1,3}-sharedstreams\.icloud\.com$/;
const TOKEN = /^[A-Za-z0-9]{8,64}$/;
const PHOTO_ID = /^[A-Za-z0-9-]{8,64}$/;
const CHECKSUM = /^[A-Za-z0-9]{16,128}$/;
const MAX_URLS = 50;
const MAX_PHOTO_BYTES = 60 * 1024 * 1024;
const TIMEOUT_MS = 25_000;

/** The album's code from a link like https://www.icloud.com/sharedalbum/#B0abc123 (or just the code). */
function tokenFrom(link: unknown): string {
  if (typeof link !== "string" || link.length > 500) throw new HttpError(400, "Paste the album's link");
  const text = link.trim();
  if (TOKEN.test(text)) return text;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new HttpError(400, "That doesn't look like a link. Copy the album's link and paste it here.");
  }
  const token = url.hash.replace(/^#/, "").split(/[;/?&]/)[0];
  if (/(^|\.)icloud\.com$/i.test(url.hostname) && url.pathname.startsWith("/sharedalbum") && TOKEN.test(token)) return token;
  throw new HttpError(
    400,
    "This isn't a shared album's public link. A link that works starts with icloud.com/sharedalbum. To get one, open the shared album on the iPhone, turn on Public Website in its details, and copy the link shown there. (Albums shared from iOS 27 or later give a different kind of link, which can't be read here yet.)",
  );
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

/** The album's contents, following Apple's "ask this other server" answer when it gives one. */
async function readAlbum(token: string): Promise<{ host: string; album: Record<string, unknown> }> {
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

serve(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
  const body = await req.json().catch(() => null);
  if (!body || typeof body.action !== "string") throw new HttpError(400, "Invalid request");
  const { client } = await callerClient(req);
  if (!(await callerIs(client, "is_owner"))) throw new HttpError(403, "Only the owner can do that");

  switch (body.action) {
    case "list": {
      const token = tokenFrom(body.link);
      const { host, album } = await readAlbum(token);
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
          checksum: sizes[0].checksum, // the largest copy Apple keeps
          preview: sizes[sizes.length - 1].checksum, // the smallest, for a quick look
          size: sizes[0].size,
          takenAt: taken && !Number.isNaN(taken.getTime()) ? taken.toISOString() : null,
          caption: typeof item.caption === "string" ? item.caption.trim().slice(0, 300) : "",
        });
      }
      return json({ token, host, name: typeof album.streamName === "string" ? album.streamName.trim().slice(0, 120) : "", photos, videos });
    }

    case "urls": {
      const { token, host, photos } = body;
      if (typeof token !== "string" || !TOKEN.test(token) || typeof host !== "string" || !ALBUM_HOST.test(host)) throw new HttpError(400, "Invalid album");
      if (!Array.isArray(photos) || !photos.length || photos.length > MAX_URLS) throw new HttpError(400, "Invalid photos");
      const wanted = new Set<string>();
      const ids = new Set<string>();
      for (const p of photos) {
        if (typeof p?.id !== "string" || !PHOTO_ID.test(p.id) || typeof p?.checksum !== "string" || !CHECKSUM.test(p.checksum)) throw new HttpError(400, "Invalid photos");
        ids.add(p.id);
        wanted.add(p.checksum);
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
      return json({ urls });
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

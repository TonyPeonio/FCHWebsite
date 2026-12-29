// Fetches the photos of a shared iCloud album one at a time, as the import gets to them. Apple's
// download links only last about an hour, so they're asked for a couple of dozen photos at a time,
// shortly before they're needed, and asked for again if one has stopped working.
import * as api from "../lib/api";
import type { PlanPhoto } from "./importPlan";

const LINKS_AT_ONCE = 25;
const LINK_LIFE_MS = 20 * 60_000;

/** `photos` are the ones about to be imported, in the order they will be. */
export function albumLoader(album: Pick<api.Album, "kind" | "token" | "host">, photos: PlanPhoto[]) {
  const position = new Map(photos.map((p, i) => [p.sourceKey, i]));
  const links = new Map<string, { url: string; at: number }>();
  const asking = new Map<number, Promise<void>>();

  const linkFor = async (photo: PlanPhoto): Promise<string> => {
    const { id, download } = photo.remote!;
    const have = links.get(download);
    if (have && Date.now() - have.at < LINK_LIFE_MS) return have.url;
    // Ask for this photo's link along with its neighbours', which will be wanted next.
    const start = Math.floor((position.get(photo.sourceKey) ?? 0) / LINKS_AT_ONCE) * LINKS_AT_ONCE;
    let asked = asking.get(start);
    if (!asked) {
      const batch = photos.slice(start, start + LINKS_AT_ONCE).map((p) => ({ id: p.remote!.id, ref: p.remote!.download }));
      if (!batch.some((p) => p.ref === download)) batch.push({ id, ref: download });
      asked = api
        .albumPhotoUrls(album, batch)
        .then((found) => {
          const at = Date.now();
          for (const [ref, url] of Object.entries(found)) links.set(ref, { url, at });
        })
        .finally(() => asking.delete(start));
      asking.set(start, asked);
    }
    await asked;
    const got = links.get(download);
    if (!got) throw new Error("Apple didn't hand over this photo. It may have been removed from the album.");
    return got.url;
  };

  return {
    async load(photo: PlanPhoto): Promise<File> {
      try {
        return await api.fetchAlbumPhoto(await linkFor(photo), photo.name);
      } catch (err) {
        // The link may have gone stale: forget it, so the engine's next try asks for a new one.
        links.delete(photo.remote!.download);
        throw err;
      }
    },
  };
}

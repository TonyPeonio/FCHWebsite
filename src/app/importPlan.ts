// Working out what a pile of dropped folders means, before anything is uploaded: which files are
// photos, which folder each belongs to, where and when they were taken, and which project a folder
// is probably for. Nothing here touches the network; the Import photos page uses it to build the
// list the owner checks over.

/** A file as it was picked, with the folders it sat in ("Exports/Hartley/IMG_1.jpg"; no folder for a loose file). */
export interface Picked {
  file: File;
  path: string;
}

/** A photo waiting to be imported. */
export interface PlanPhoto {
  name: string;
  /** Picked from this computer... */
  file?: File;
  /** ...or sitting in a shared album, to be downloaded when its turn comes. */
  remote?: { id: string; download: string; preview: string };
  caption?: string;
  /** The original's name and size (or its id in the album): the same photo picked twice has the same key. */
  sourceKey: string;
  /** When it was taken; falls back to the file's own date when the photo doesn't say. */
  takenAt: string | null;
  lat: number | null;
  lng: number | null;
}

/** Photos that arrived together: one dropped folder, the loose files, or one place after sorting. */
export interface PlanGroup {
  key: string;
  name: string;
  /** Loose files that weren't in any folder. */
  loose?: boolean;
  /** A shared album, read from its link. */
  album?: { kind: "sharedstream" | "cloudkit"; token: string; host: string; link: string; videos: number };
  /** Set once a folder has been sorted by place: where this part was taken (absent = no location). */
  place?: { lat: number; lng: number } | null;
  photos: PlanPhoto[];
}

export const isPhotoFile = (name: string) => /\.(jpe?g|png|webp|hei[cf])$/i.test(name);
/** Files computers leave lying in folders, which aren't worth mentioning to anyone. */
export const isClutter = (name: string) => /^\./.test(name) || /^(thumbs\.db|desktop\.ini)$/i.test(name);
export const sourceKeyOf = (file: { name: string; size: number }) => `${file.name.toLowerCase()}|${file.size}`;

/**
 * Sorts picked photos into groups by folder. A folder with photos directly in it is one group,
 * sub-folders included (a job with "Framing" and "Finish" inside stays together). A folder that
 * only holds other folders (say, everything downloaded from iCloud) gives one group per folder inside.
 */
export function groupByFolder<T extends { path: string }>(items: T[]): { key: string; name: string; loose: boolean; items: T[] }[] {
  const folders = (path: string) => path.split("/").filter(Boolean).slice(0, -1);
  // Top-level folders that have photos of their own.
  const hasOwnPhotos = new Set(items.filter((i) => folders(i.path).length === 1).map((i) => folders(i.path)[0]));
  const groups = new Map<string, { key: string; name: string; loose: boolean; items: T[] }>();
  for (const item of items) {
    const dirs = folders(item.path);
    const depth = dirs.length === 0 ? 0 : hasOwnPhotos.has(dirs[0]) || dirs.length === 1 ? 1 : 2;
    const key = depth === 0 ? "" : dirs.slice(0, depth).join("/");
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { key, name: depth === 0 ? "Photos not in a folder" : dirs[depth - 1], loose: depth === 0, items: [] }));
    group.items.push(item);
  }
  return [...groups.values()].sort((a, b) => Number(a.loose) - Number(b.loose) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** Oldest first; photos with no date go last. */
export const byDateTaken = (a: PlanPhoto, b: PlanPhoto) => (a.takenAt ?? "9").localeCompare(b.takenAt ?? "9");

/** The first and last dates in a set of photos (null when none has a date). */
export function dateSpan(photos: PlanPhoto[]): { from: string; to: string } | null {
  let from: string | null = null;
  let to: string | null = null;
  for (const { takenAt } of photos) {
    if (!takenAt) continue;
    if (!from || takenAt < from) from = takenAt;
    if (!to || takenAt > to) to = takenAt;
  }
  return from && to ? { from, to } : null;
}

// ---------------------------------------------------------------- sorting by place
export interface Place {
  lat: number;
  lng: number;
  photos: PlanPhoto[];
}

const metresBetween = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  // Fine for short distances: treat the patch of ground as flat.
  const x = (b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  const y = b.lat - a.lat;
  return Math.sqrt(x * x + y * y) * 111_320;
};

/**
 * Splits photos into the places they were taken: photos within `radius` metres of each other
 * (a building site and its driveway) count as one place. Biggest place first; photos that don't
 * record a location come back separately.
 */
export function splitByPlace(photos: PlanPhoto[], radius = 250): { places: Place[]; unplaced: PlanPhoto[] } {
  const places: Place[] = [];
  const unplaced: PlanPhoto[] = [];
  // Places are filed on a grid of squares `radius` across, so each photo is only compared with
  // the places in its own square and the ones around it (a camera roll can hold thousands of places).
  const grid = new Map<string, Place[]>();
  const step = radius / 111_320; // the radius in degrees of latitude
  const square = (lat: number, lng: number) => {
    const across = step / Math.max(0.2, Math.cos(lat * (Math.PI / 180)));
    return [Math.floor(lat / step), Math.floor(lng / across)] as const;
  };
  for (const photo of photos) {
    if (photo.lat === null || photo.lng === null) {
      unplaced.push(photo);
      continue;
    }
    const here = { lat: photo.lat, lng: photo.lng };
    const [row, column] = square(here.lat, here.lng);
    let nearest: Place | null = null;
    let nearestDistance = radius;
    for (let r = row - 1; r <= row + 1; r++) {
      for (let c = column - 1; c <= column + 1; c++) {
        for (const place of grid.get(`${r}:${c}`) ?? []) {
          const d = metresBetween(place, here);
          if (d <= nearestDistance) {
            nearest = place;
            nearestDistance = d;
          }
        }
      }
    }
    if (!nearest) {
      const place = { ...here, photos: [photo] };
      places.push(place);
      const key = `${row}:${column}`;
      grid.set(key, [...(grid.get(key) ?? []), place]);
      continue;
    }
    // Keep each place centred on its photos as they're added.
    const n = nearest.photos.length;
    nearest.lat = (nearest.lat * n + here.lat) / (n + 1);
    nearest.lng = (nearest.lng * n + here.lng) / (n + 1);
    nearest.photos.push(photo);
  }
  return { places: places.sort((a, b) => b.photos.length - a.photos.length), unplaced };
}

/** Where a set of photos was taken, when most of the ones that say agree (and at least three do). */
export function mainPlace(photos: PlanPhoto[]): { lat: number; lng: number } | null {
  const { places } = splitByPlace(photos);
  const located = places.reduce((n, p) => n + p.photos.length, 0);
  const [biggest] = places;
  return biggest && biggest.photos.length >= 3 && biggest.photos.length * 2 >= located ? { lat: biggest.lat, lng: biggest.lng } : null;
}

/** The nearest of some known spots within `radius` metres of a place, or null. */
export function nearestSpot<T extends { lat: number; lng: number }>(place: { lat: number; lng: number }, spots: T[], radius = 300): T | null {
  let nearest: T | null = null;
  let nearestDistance = radius;
  for (const spot of spots) {
    const d = metresBetween(spot, place);
    if (d <= nearestDistance) {
      nearest = spot;
      nearestDistance = d;
    }
  }
  return nearest;
}

// ---------------------------------------------------------------- guessing the project
// Words that say nothing about which job a folder is for.
const FILLER = new Set(["the", "and", "for", "residence", "house", "home", "job", "jobs", "photos", "photo", "pictures", "pics", "project", "album", "build", "new", "construction", "final", "finished", "progress"]);
const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !FILLER.has(w));

/**
 * The project a folder name most likely means, or null when it's not clear. "Hartley house" matches
 * "Hartley Residence"; a name that fits two projects equally, or none, matches nothing, and the
 * owner chooses.
 */
export function guessProject(folderName: string, projects: { id: string; name: string; address: string | null; city: string | null }[]): string | null {
  const wanted = words(folderName);
  if (!wanted.length) return null;
  const scored = projects
    .map((p) => {
      const has = new Set(words(`${p.name} ${p.address ?? ""} ${p.city ?? ""}`));
      return { id: p.id, score: wanted.filter((w) => has.has(w)).length };
    })
    .sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (!best || best.score === 0 || best.score < Math.ceil(wanted.length / 2)) return null;
  return next && next.score === best.score ? null : best.id;
}

// Reads when and where a photo was taken from the details cameras store inside the file ("EXIF").
// Used by the photo importer to sort photos by date and to group them by job site. Only the first
// part of each file is read, so thousands of photos can be looked through in under a minute.

export interface PhotoMeta {
  /** When the photo was taken, as an ISO time; null if the file doesn't say. */
  takenAt: string | null;
  /** Where it was taken, in decimal degrees; null if the file doesn't say. */
  lat: number | null;
  lng: number | null;
}

const NOTHING: PhotoMeta = { takenAt: null, lat: null, lng: null };
// A JPEG keeps these details near its very start; an iPhone HEIC keeps them a little further in.
const READ_BYTES = { jpeg: 128 * 1024, other: 512 * 1024 };

export async function readPhotoMeta(file: Blob): Promise<PhotoMeta> {
  try {
    const bytes = new Uint8Array(await file.slice(0, file.type === "image/jpeg" ? READ_BYTES.jpeg : READ_BYTES.other).arrayBuffer());
    const start = tiffStart(bytes);
    return start < 0 ? NOTHING : readTiff(new DataView(bytes.buffer, start));
  } catch {
    return NOTHING; // an odd or damaged file just has no details
  }
}

/** Where the details block starts in the file, or -1. */
function tiffStart(b: Uint8Array): number {
  // JPEG: walk its segments to the one labelled "Exif".
  if (b[0] === 0xff && b[1] === 0xd8) {
    let at = 2;
    while (at + 4 <= b.length && b[at] === 0xff) {
      const marker = b[at + 1];
      const size = (b[at + 2] << 8) | b[at + 3];
      if (marker === 0xe1 && isExifAt(b, at + 4)) return at + 10;
      if (marker === 0xda || size < 2) break; // the picture itself starts here
      at += 2 + size;
    }
    return -1;
  }
  // Anything else (HEIC, WebP, PNG): look for the same label wherever it sits.
  for (let at = 0; at + 10 < b.length; at++) {
    if (b[at] === 0x45 && isExifAt(b, at) && isTiffAt(b, at + 6)) return at + 6;
  }
  return -1;
}
const isExifAt = (b: Uint8Array, at: number) => b[at] === 0x45 && b[at + 1] === 0x78 && b[at + 2] === 0x69 && b[at + 3] === 0x66 && b[at + 4] === 0 && b[at + 5] === 0;
const isTiffAt = (b: Uint8Array, at: number) => (b[at] === 0x49 && b[at + 1] === 0x49 && b[at + 2] === 0x2a && b[at + 3] === 0) || (b[at] === 0x4d && b[at + 1] === 0x4d && b[at + 2] === 0 && b[at + 3] === 0x2a);

// The tags we need. Each sits in one of three lists inside the block: the main one, the camera
// details ("Exif") and the location ("GPS").
const TAG = { exifList: 0x8769, gpsList: 0x8825, changed: 0x0132, taken: 0x9003, created: 0x9004, takenZone: 0x9011, latRef: 1, lat: 2, lngRef: 3, lng: 4 };

function readTiff(view: DataView): PhotoMeta {
  const little = view.getUint16(0) === 0x4949;
  const u16 = (at: number) => view.getUint16(at, little);
  const u32 = (at: number) => view.getUint32(at, little);

  /** One list's entries, as tag -> where its 12-byte entry starts. */
  const list = (at: number) => {
    const entries = new Map<number, number>();
    if (!at || at + 2 > view.byteLength) return entries;
    const count = u16(at);
    for (let i = 0; i < count && at + 2 + (i + 1) * 12 <= view.byteLength; i++) entries.set(u16(at + 2 + i * 12), at + 2 + i * 12);
    return entries;
  };
  /** Text stored by an entry: in the entry itself when it's 4 characters or fewer, else elsewhere. */
  const text = (entry: number | undefined) => {
    if (entry === undefined) return "";
    const length = u32(entry + 4);
    const at = length <= 4 ? entry + 8 : u32(entry + 8);
    if (length > 64 || at + length > view.byteLength) return "";
    let out = "";
    for (let i = 0; i < length; i++) {
      const c = view.getUint8(at + i);
      if (c === 0) break;
      out += String.fromCharCode(c);
    }
    return out.trim();
  };
  /** Degrees, minutes and seconds (three fractions) as one decimal number. */
  const degrees = (entry: number | undefined) => {
    if (entry === undefined || u32(entry + 4) !== 3) return null;
    const at = u32(entry + 8);
    if (at + 24 > view.byteLength) return null;
    const part = (i: number) => {
      const bottom = u32(at + i * 8 + 4);
      return bottom ? u32(at + i * 8) / bottom : 0;
    };
    return part(0) + part(1) / 60 + part(2) / 3600;
  };

  const main = list(u32(4));
  const exif = list(main.has(TAG.exifList) ? u32(main.get(TAG.exifList)! + 8) : 0);
  const gps = list(main.has(TAG.gpsList) ? u32(main.get(TAG.gpsList)! + 8) : 0);

  const takenAt = toIso(text(exif.get(TAG.taken)) || text(exif.get(TAG.created)) || text(main.get(TAG.changed)), text(exif.get(TAG.takenZone)));

  let lat = degrees(gps.get(TAG.lat));
  let lng = degrees(gps.get(TAG.lng));
  if (lat !== null && text(gps.get(TAG.latRef)).toUpperCase() === "S") lat = -lat;
  if (lng !== null && text(gps.get(TAG.lngRef)).toUpperCase() === "W") lng = -lng;
  // 0,0 is what a camera writes when it had no fix; anything out of range is junk.
  const placed = lat !== null && lng !== null && !(lat === 0 && lng === 0) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  return { takenAt, lat: placed ? lat : null, lng: placed ? lng : null };
}

/** "2024:03:14 09:26:53" (and maybe "-07:00") as an ISO time; without a zone, this computer's is used. */
function toIso(stamp: string, zone: string): string | null {
  const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(stamp);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  if (year < 1990 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = /^[+-]\d{2}:\d{2}$/.test(zone)
    ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${zone}`)
    : new Date(year, month - 1, day, hour, minute, second);
  // A camera with its clock set wrong can claim a date that hasn't happened yet.
  if (Number.isNaN(date.getTime()) || date.getTime() > Date.now() + 864e5) return null;
  return date.toISOString();
}

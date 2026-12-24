// Gets a photo ready to upload: iPhone HEIC photos become JPEGs, big photos are scaled down, and a
// small thumbnail is made. The scaling runs in background workers (src/lib/photoWorker.ts) so the
// page stays responsive and several photos can be worked on at once; browsers without workers
// fall back to doing it on the page, one at a time.
import { fastJpeg } from "./images";
import type { ResizeJob, ResizeResult } from "./photoWorker";

/** The formats every browser can open and scale down. */
export const SHRINKABLE = ["image/jpeg", "image/png", "image/webp"];

export const isHeic = (file: File) => /^image\/hei[cf]/.test(file.type) || /\.hei[cf]$/i.test(file.name);

/**
 * iPhone photos saved as HEIC (e.g. from iCloud on a PC) can't be shown by most browsers, so they're
 * turned into JPEGs first. The converter is only downloaded when one turns up; on any trouble the
 * original comes back unchanged.
 */
export async function heicToJpeg(file: File): Promise<File> {
  if (!isHeic(file)) return file;
  // Two at a time. Converting is heavy work, and an import asks for several photos at once: let
  // them all start together and the ones at the back run out of time before they've begun.
  while (heicBusy >= 2) await new Promise<void>((resolve) => heicWaiting.push(resolve));
  heicBusy++;
  try {
    const { heicTo } = await import("heic-to");
    const blob = await Promise.race([
      heicTo({ blob: file, type: "image/jpeg", quality: 0.9 }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 30_000)),
    ]);
    return new File([blob], file.name.replace(/\.hei[cf]$/i, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  } finally {
    heicBusy--;
    heicWaiting.shift()?.();
  }
}
let heicBusy = 0;
const heicWaiting: (() => void)[] = [];

// ---------------------------------------------------------------- background workers
type Size = { maxSide: number; quality: number };
interface Waiting {
  job: Omit<ResizeJob, "id">;
  resolve: (blobs: Blob[] | null) => void;
}

const canWork = typeof Worker === "function" && typeof OffscreenCanvas === "function";
// One fewer than the computer's processors (so the page keeps one), and at most four.
const MAX_WORKERS = Math.max(1, Math.min(4, (typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 2 : 2) - 1));
const JOB_TIMEOUT_MS = 30_000;

const idle: Worker[] = [];
const queue: Waiting[] = [];
let running = 0;
let nextId = 1;

function startNext() {
  while (queue.length && (idle.length || running < MAX_WORKERS)) {
    const { job, resolve } = queue.shift()!;
    let worker: Worker;
    try {
      worker = idle.pop() ?? new Worker(new URL("./photoWorker.ts", import.meta.url), { type: "module" });
    } catch {
      resolve(null);
      continue;
    }
    running++;
    const id = nextId++;
    let settled = false;
    const finish = (blobs: Blob[] | null, reuse: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running--;
      // A worker that froze or crashed is thrown away; a new one starts when it's next needed.
      if (reuse) idle.push(worker);
      else worker.terminate();
      resolve(blobs);
      startNext();
    };
    const timer = setTimeout(() => finish(null, false), JOB_TIMEOUT_MS);
    worker.onmessage = (e: MessageEvent<ResizeResult>) => e.data.id === id && finish(e.data.blobs, true);
    worker.onerror = () => finish(null, false);
    worker.postMessage({ id, ...job } satisfies ResizeJob);
  }
}

/** Makes a JPEG at each size (largest first), or null if this photo or browser can't do it here. */
function resizeInBackground(file: Blob, sizes: Size[]): Promise<Blob[] | null> {
  if (!canWork) return Promise.resolve(null);
  return new Promise((resolve) => {
    queue.push({ job: { file, sizes }, resolve });
    startNext();
  });
}

/** JPEGs of `file` at each size, largest first; null if it can't be read as a picture. */
export async function resizePhoto(file: Blob, sizes: Size[]): Promise<Blob[] | null> {
  const made = await resizeInBackground(file, sizes);
  if (made) return made;
  // The slower way, on the page itself.
  const out: Blob[] = [];
  for (const { maxSide, quality } of sizes) {
    const blob = await fastJpeg(out[0] ?? file, maxSide, quality);
    if (!blob) return null;
    out.push(blob);
  }
  return out;
}

// ---------------------------------------------------------------- one call for a whole photo
/** Sizes photos are stored at: big enough to fill a large screen, and a small one for grids. */
export const FULL_SIZE: Size = { maxSide: 2000, quality: 0.8 };
export const THUMB_SIZE: Size = { maxSide: 480, quality: 0.72 };

export interface PreparedPhoto {
  /** The photo as it will be stored: a JPEG no larger than FULL_SIZE. */
  full: File;
  thumb: Blob;
}

/** A photo ready to upload with its thumbnail, or null if the file isn't a picture we can read. */
export async function preparePhoto(original: File): Promise<PreparedPhoto | null> {
  const file = await heicToJpeg(original);
  if (!SHRINKABLE.includes(file.type)) return null;
  const made = await resizePhoto(file, [FULL_SIZE, THUMB_SIZE]);
  if (!made) return null;
  const [scaled, thumb] = made;
  // Always the re-saved copy, even when the original was small: re-saving leaves out the details
  // the camera tucked into the file, including where it was taken (often a client's home).
  const name = file.name.replace(/\.(png|webp|jpe?g)$/i, "") + ".jpg";
  return { full: new File([scaled], name, { type: "image/jpeg" }), thumb };
}

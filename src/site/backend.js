// The website's link to Supabase. The demo build swaps this file for src/demo/site-backend.js.
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;

/** False when the build is missing its Supabase settings; the gallery stays hidden then. */
export const configured = Boolean(SUPABASE_URL && SUPABASE_KEY);

/** Cloudflare Turnstile site key for the inquiry form's spam check (null = no check). */
export const spamCheckKey = import.meta.env.VITE_TURNSTILE_SITE_KEY || null;

/** Whether the inquiry form can send; otherwise it points people to email/phone. */
export const formReady = configured && Boolean(spamCheckKey);

// How long to wait for an answer before giving up, so a stalled connection can't leave the
// visitor waiting for ever.
const CALL_TIMEOUT_MS = 30_000;
// Uploads get far longer (a 50 MB set of plans on a slow connection is slow, not stuck), and are
// only given up on early when nothing at all has moved for a while.
const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const UPLOAD_STALL_MS = 2 * 60_000;

/** An error whose message is written for visitors; main.js shows these as they are (`plain`). */
function plainError(message) {
  return Object.assign(new Error(message), { plain: true });
}

/**
 * Calls an edge function; GET when there's no body. Errors carry a message a visitor can read.
 *
 * GETs go without any headers: the functions read this way (site-content, public-gallery) are
 * public, and a header-less GET spares the browser a separate "may I?" request before each one.
 */
export async function call(name, body) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), CALL_TIMEOUT_MS);
  let res;
  let data;
  try {
    res = await fetch(`${SUPABASE_URL}/functions/v1/${name}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json", apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: stop.signal,
    });
    data = await res.json().catch(() => ({}));
  } catch {
    // The browser's own wording here ("Failed to fetch") means nothing to most people.
    throw plainError(stop.signal.aborted ? "The website took too long to answer." : "We couldn't reach the website just now. Please check your connection.");
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw plainError(data.error || "Something went wrong on our end.");
  return data;
}

/**
 * Uploads an inquiry attachment to the signed link quote-start handed out; resolves to whether it
 * arrived. `onProgress` hears how much has been sent, from 0 to 1.
 */
export function uploadFile(url, file, onProgress) {
  return new Promise((resolve) => {
    // XMLHttpRequest rather than fetch: it's the only way to see upload progress.
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    // Give up sooner if the connection has gone quiet: no progress at all for two minutes.
    let stalled;
    const stillMoving = () => {
      clearTimeout(stalled);
      stalled = setTimeout(() => xhr.abort(), UPLOAD_STALL_MS);
    };
    xhr.upload.onprogress = (e) => {
      stillMoving();
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300);
    xhr.onerror = xhr.ontimeout = xhr.onabort = () => resolve(false);
    xhr.onloadend = () => clearTimeout(stalled);
    xhr.send(file);
    stillMoving();
  });
}

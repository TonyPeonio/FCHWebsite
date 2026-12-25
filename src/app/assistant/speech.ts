// Speech to text, using the recognition built into the browser (Chrome, Edge and Safari have it;
// Firefox doesn't). It costs nothing and needs no key. The browser does the listening: Chrome
// sends the audio to Google and Safari to Apple to be turned into words, the same as the
// microphone button on the phone's keyboard.
//
// Used by the assistant's panel (components/Assistant.tsx): see "Voice assistant" in the README.

// The browser's recognizer isn't in TypeScript's built-in types on every version, so the few
// parts used here are spelled out.
interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognizerClass = new () => Recognizer;

function recognizerClass(): RecognizerClass | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognizerClass; webkitSpeechRecognition?: RecognizerClass };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** Whether this browser can listen. When it can't, offer typing (the keyboard's own microphone still works). */
export const canListen = () => recognizerClass() !== null;

/** Listening failed for a reason worth telling her about. */
export class ListenError extends Error {}

const PROBLEMS: Record<string, string> = {
  "not-allowed": "The microphone is turned off for this site. Allow it in the browser's settings, or type instead.",
  "service-not-allowed": "The microphone is turned off for this site. Allow it in the browser's settings, or type instead.",
  "audio-capture": "No microphone was found. You can type instead.",
  network: "Listening needs an internet connection. Check yours, or type instead.",
  "language-not-supported": "This browser can't listen in English. You can type instead.",
};

export interface Listening {
  /** What was said, once she stops talking. "" if nothing was heard or it was cancelled. */
  heard: Promise<string>;
  /** Finish now and use what has been heard so far. */
  stop(): void;
  /** Give up; `heard` settles with "". */
  cancel(): void;
}

/**
 * Starts listening for one request. It ends by itself when she pauses. Call it from a tap or
 * click: browsers only allow the microphone to start from one. `onHeard` gets the words so far,
 * for showing them as she speaks.
 */
export function listen(opts: { onHeard?: (soFar: string) => void; lang?: string } = {}): Listening {
  const Recognition = recognizerClass();
  if (!Recognition) {
    return { heard: Promise.reject(new ListenError("This browser can't listen. You can type instead.")), stop() {}, cancel() {} };
  }
  const rec = new Recognition();
  rec.lang = opts.lang ?? "en-US";
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  let said = "";
  let cancelled = false;
  let problem: ListenError | null = null;
  const heard = new Promise<string>((resolve, reject) => {
    rec.onresult = (event) => {
      said = Array.from(event.results, (result) => result[0]?.transcript ?? "").join(" ").replace(/\s+/g, " ").trim();
      opts.onHeard?.(said);
    };
    rec.onerror = (event) => {
      // "no-speech" and "aborted" aren't faults: she said nothing, or it was stopped.
      if (event.error in PROBLEMS) problem = new ListenError(PROBLEMS[event.error]);
    };
    rec.onend = () => {
      if (cancelled) resolve("");
      else if (problem && !said) reject(problem);
      else resolve(said);
    };
    try {
      rec.start();
    } catch {
      reject(new ListenError("The microphone couldn't start. Try again, or type instead."));
    }
  });
  return {
    heard,
    stop: () => rec.stop(),
    cancel: () => {
      cancelled = true;
      rec.abort();
    },
  };
}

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
  onresult: ((event: { resultIndex?: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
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

// ---------------------------------------------------------------- hands-free
export interface Standby {
  stop(): void;
}

// The faults that mean hands-free can't work here at all. Anything else (a pause with no speech,
// a dropped connection) just starts the microphone again.
const CANT_STAND_BY: Record<string, string> = {
  "not-allowed": "This browser won't keep the microphone on, so hands-free listening is off. The Ask button still works.",
  "service-not-allowed": "This browser won't keep the microphone on, so hands-free listening is off. The Ask button still works.",
  "audio-capture": "No microphone was found, so hands-free listening is off.",
  "language-not-supported": "This browser can't listen in English, so hands-free listening is off.",
};

/**
 * Keeps the microphone open and reports every phrase heard, until stopped: wake.ts looks through
 * them for the keyword. Browsers end a listening session after a while or after a silence, so it
 * is started again each time it ends. If it can't stay on (some phones won't allow it), it gives
 * up and says so through `onProblem` rather than starting over and over. Start it from a tap.
 */
export function standBy(opts: { onWords(text: string, final: boolean): void; onProblem(message: string): void; lang?: string }): Standby {
  const Recognition = recognizerClass();
  let stopped = false;
  let rec: Recognizer | null = null;
  let again: ReturnType<typeof setTimeout> | undefined;
  let starts: number[] = [];
  const giveUp = (message: string) => {
    if (stopped) return;
    stopped = true;
    opts.onProblem(message);
  };
  const begin = () => {
    if (stopped || !Recognition) return;
    const now = Date.now();
    starts = [...starts.filter((t) => now - t < 10_000), now];
    if (starts.length > 6) return giveUp("Hands-free listening keeps stopping in this browser, so it's been turned off. The Ask button still works.");
    const mine = new Recognition();
    rec = mine;
    mine.lang = opts.lang ?? "en-US";
    mine.continuous = true;
    mine.interimResults = true;
    mine.maxAlternatives = 1;
    let fault = "";
    mine.onresult = (event) => {
      if (stopped) return;
      for (let i = event.resultIndex ?? 0; i < event.results.length; i++) {
        const result = event.results[i];
        const text = result[0]?.transcript ?? "";
        if (text.trim()) opts.onWords(text, result.isFinal);
      }
    };
    mine.onerror = (event) => {
      if (event.error in CANT_STAND_BY) fault = CANT_STAND_BY[event.error];
    };
    mine.onend = () => {
      if (stopped) return;
      if (fault) giveUp(fault);
      else again = setTimeout(begin, 300);
    };
    try {
      mine.start();
    } catch {
      giveUp("The microphone couldn't start, so hands-free listening is off.");
    }
  };
  if (Recognition) begin();
  else setTimeout(() => giveUp("This browser can't listen, so hands-free isn't available here."));
  return {
    stop() {
      stopped = true;
      clearTimeout(again);
      try {
        rec?.abort();
      } catch {
        // already stopped
      }
    },
  };
}

// A short tone when the keyword is heard, so she knows it's listening without looking.
let audio: AudioContext | null = null;
/** Browsers only let a page make sound after a tap: call this from the tap that turns hands-free on. */
export function primeChime() {
  try {
    audio ??= new AudioContext();
    void audio.resume();
  } catch {
    // no sound; the screen still shows it
  }
}
export function chime() {
  try {
    if (!audio) return;
    const t = audio.currentTime;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.frequency.value = 880;
    volume.gain.setValueAtTime(0.0001, t);
    volume.gain.exponentialRampToValueAtTime(0.15, t + 0.02);
    volume.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    tone.connect(volume).connect(audio.destination);
    tone.start(t);
    tone.stop(t + 0.26);
  } catch {
    // no sound; the screen still shows it
  }
}

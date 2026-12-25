// Hands-free: the keyword that tells the assistant it's being spoken to, and working out where
// her request ends. Nothing here touches the microphone (speech.ts does that), so the tests can
// run it: npm run test:assistant.

/** What she says to get the assistant's attention. */
export const WAKE_PHRASE = "Hey First Choice";

// Dictation writes it several ways: "hey first choice", "Hey, 1st Choice", "hay first choice homes".
const WAKE = /\b(?:hey|hay|hi)[,.!]?\s+(?:first|1st)[\s-]+choice\b(?:\s+homes?\b)?[\s,.!?:;-]*/gi;

/** The words after the last "Hey First Choice" in `text` ("" if it ends there), or null if it wasn't said. */
export function afterWakeWord(text: string): string | null {
  let end = -1;
  for (const match of text.matchAll(WAKE)) end = match.index + match[0].length;
  return end < 0 ? null : text.slice(end).trim();
}

export interface WakeEvents {
  /** The keyword was heard: she's talking to the assistant now. */
  onAwake(): void;
  /** Her request so far, as she speaks. */
  onHeard(soFar: string): void;
  /** She stopped talking: this is the whole request. */
  onRequest(text: string): void;
  /** The keyword was heard, but nothing followed. */
  onNothing(): void;
}

/**
 * Listens through everything the microphone hears for the keyword, then collects what follows
 * until she has been quiet for `quietMs`. Everything said before the keyword is ignored and kept
 * nowhere. Feed it each phrase the recognizer reports; `final` marks a phrase that's finished
 * (until then the same phrase arrives again and again, a little longer each time).
 */
export function wakeListener(events: WakeEvents, { quietMs = 1600, giveUpMs = 8000 } = {}) {
  let awake = false;
  let wakePhrase = false; // still inside the phrase that held the keyword
  let finished = ""; // phrases completed since the keyword
  let current = ""; // the phrase being spoken
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const soFar = () => `${finished} ${current}`.replace(/\s+/g, " ").trim();
  const sleep = () => {
    awake = false;
    clearTimeout(quiet);
    clearTimeout(giveUp);
    finished = current = "";
  };
  return {
    words(text: string, final: boolean) {
      if (!awake) {
        if (afterWakeWord(text) === null) return;
        awake = wakePhrase = true;
        giveUp = setTimeout(() => {
          if (soFar()) return; // she's mid-request; the quiet timer will finish it
          sleep();
          events.onNothing();
        }, giveUpMs);
        events.onAwake();
      }
      const phrase = wakePhrase ? (afterWakeWord(text) ?? text) : text;
      if (final) {
        finished = `${finished} ${phrase}`;
        current = "";
        wakePhrase = false;
      } else current = phrase;
      events.onHeard(soFar());
      clearTimeout(quiet);
      quiet = setTimeout(() => {
        const request = soFar();
        if (!request) return; // only the keyword so far: keep waiting until giveUpMs
        sleep();
        events.onRequest(request);
      }, quietMs);
    },
    /** Stop collecting and go back to waiting for the keyword. */
    cancel: sleep,
  };
}

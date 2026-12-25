// The owner's own switches for the assistant, and a way for any page to open its panel.
//
// "On" is remembered on this device (the microphone's permission is per device too), so she turns
// it on once on her phone and once on her computer. Hands-free listening is never remembered: it
// starts only when she switches it on, and is off again whenever the portal is reloaded.
import { useSyncExternalStore } from "react";

// The demo is served from the same site as the real portal, so each keeps its own setting.
const KEY = `fch-assistant:${import.meta.env.BASE_URL}`;

interface Saved {
  /** She has turned the assistant on. */
  on: boolean;
  /** She said "not now" to the offer on the dashboard. */
  hidden: boolean;
  /** How many requests she has confirmed: the examples fold away once she's used to it. */
  uses: number;
}
export interface AssistantSettings extends Saved {
  /** Listening for the keyword right now. */
  handsFree: boolean;
}

function read(): Saved {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return { on: saved.on === true, hidden: saved.hidden === true, uses: Number.isInteger(saved.uses) ? saved.uses : 0 };
  } catch {
    return { on: false, hidden: false, uses: 0 }; // storage is blocked or holds something else
  }
}

let saved = read();
let handsFree = false;
let snapshot: AssistantSettings = { ...saved, handsFree };
const listeners = new Set<() => void>();
function changed() {
  snapshot = { ...saved, handsFree };
  listeners.forEach((listener) => listener());
}
function save(change: Partial<Saved>) {
  saved = { ...saved, ...change };
  try {
    localStorage.setItem(KEY, JSON.stringify(saved));
  } catch {
    // Not remembered next time; it still works for now.
  }
  changed();
}

export const assistantSettings = {
  turnOn: () => save({ on: true, hidden: false }),
  turnOff() {
    handsFree = false;
    save({ on: false });
  },
  hideOffer: () => save({ hidden: true }),
  used: () => save({ uses: saved.uses + 1 }),
  setHandsFree(on: boolean) {
    handsFree = on;
    changed();
  },
};

export function useAssistantSettings(): AssistantSettings {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
  );
}

// ---------------------------------------------------------------- opening the panel from anywhere
export interface AssistantPanel {
  /** Opens the panel and, where the browser can, starts listening straight away. */
  open(): void;
  /** Runs an example as a practice: the plan is shown, and can't be carried out. */
  practice(request: string): void;
}
let panel: AssistantPanel | null = null;
/** The panel (components/Assistant.tsx) is in the page while the assistant is on; this reaches it. */
export const assistantPanel = {
  register(next: AssistantPanel | null) {
    panel = next;
  },
  open: () => panel?.open(),
  practice: (request: string) => panel?.practice(request),
};

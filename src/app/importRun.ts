// The photo import that's running (or just finished), kept outside any one page so it carries on
// while the owner looks at other parts of the portal, and is still there when they come back to
// the Import photos page. Also keeps the screen awake and warns before the tab is closed mid-import.
import { useSyncExternalStore } from "react";
import { startImport, type ImportJob, type ImportProgress, type ImportRun } from "./importEngine";

export interface RunJob extends ImportJob {
  /** What the owner called these photos (the folder or album name). */
  label: string;
  projectName: string;
}

export interface CurrentImport {
  jobs: RunJob[];
  progress: ImportProgress;
  /** Photos left out because they were already in their project. */
  alreadyThere: number;
  run: ImportRun;
}

let current: CurrentImport | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

const warnBeforeLeaving = (e: BeforeUnloadEvent) => e.preventDefault();

// Keeps the screen from sleeping (which can pause uploads on a laptop). Browsers drop the lock
// when the tab is hidden, so it's asked for again each time the tab comes back.
type Lock = { release(): Promise<void> };
let lock: Lock | null = null;
const stayAwake = async () => {
  if (document.visibilityState !== "visible" || !current || isOver(current.progress)) return;
  try {
    lock = await (navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<Lock> } }).wakeLock?.request("screen") ?? null;
  } catch {
    /* not available, or not allowed right now */
  }
};

export const isOver = (progress: ImportProgress) => progress.state === "done" || progress.state === "stopped";

/** Starts importing. `onFinished` runs once everything has been sent (or it was stopped). */
export function beginImport(jobs: RunJob[], alreadyThere: number, onFinished: () => void) {
  if (current && !isOver(current.progress)) return;
  current = null; // the engine reports once as it starts, before there's a run to match it to
  window.addEventListener("beforeunload", warnBeforeLeaving);
  document.addEventListener("visibilitychange", stayAwake);
  const run = startImport(jobs, (progress) => {
    if (!current || current.run !== run) return;
    current = { ...current, progress };
    changed();
  });
  current = {
    jobs,
    alreadyThere,
    run,
    progress: { state: "running", total: jobs.reduce((n, j) => n + j.items.length, 0), done: 0, sent: 0, failed: [], jobs: jobs.map((j) => ({ done: 0, total: j.items.length })), secondsLeft: null, problem: null },
  };
  changed();
  void stayAwake();
  void run.finished.then((progress) => {
    window.removeEventListener("beforeunload", warnBeforeLeaving);
    document.removeEventListener("visibilitychange", stayAwake);
    void lock?.release().catch(() => {});
    lock = null;
    if (current?.run === run) {
      current = { ...current, progress };
      changed();
    }
    onFinished();
  });
}

/** Forgets a finished import, ready for the next one. */
export function clearImport() {
  if (current && !isOver(current.progress)) return;
  current = null;
  changed();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useCurrentImport = () => useSyncExternalStore(subscribe, () => current);

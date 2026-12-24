// Runs a photo import: several photos are shrunk and sent at once, and the server is asked for
// upload links and told about finished photos in batches. It carries on past photos that fail,
// waits out a dropped connection, and can be paused or stopped. The Import photos page
// (src/app/pages/admin/Import.tsx) starts it and shows the progress it reports.
import * as api from "../lib/api";
import { preparePhoto, type PreparedPhoto } from "../lib/photoPrep";

export interface ImportItem {
  /** The photo's name, for the list of any that fail. */
  name: string;
  sourceKey: string;
  takenAt: string | null;
  caption?: string | null;
  /** Hands over the photo: straight away for one picked from this computer, after a download for one in an album. */
  load: () => Promise<File>;
}

/** Photos bound for one project. */
export interface ImportJob {
  projectId: string;
  clientVisible: boolean;
  items: ImportItem[];
}

export interface ImportFailure {
  job: number;
  item: ImportItem;
  reason: string;
}

export interface ImportProgress {
  /** "waiting" = the connection dropped; it carries on by itself when it's back. */
  state: "running" | "paused" | "waiting" | "done" | "stopped";
  total: number;
  /** Photos sent and listed in their project. */
  done: number;
  /** Photos sent and about to be listed (they're listed a batch at a time). */
  sent: number;
  failed: ImportFailure[];
  /** Photos finished and total, for each job in the order given. */
  jobs: { done: number; total: number }[];
  /** A rough guess at the seconds left; null until a few photos are through. */
  secondsLeft: number | null;
  /** Something that stopped the whole import (not one photo), in plain words. */
  problem: string | null;
}

export interface ImportRun {
  pause(): void;
  resume(): void;
  /** Finishes the photos already on their way, then stops. */
  stop(): void;
  finished: Promise<ImportProgress>;
}

const PHOTOS_AT_ONCE = 6;
const LINKS_AT_ONCE = 100; // photos per request for upload links
const LINK_LIFE_MS = 11 * 60_000; // links last 15 minutes; get a fresh one well before that
const SAVE_AT_ONCE = 25; // photos listed per request
const SAVE_WAIT_MS = 2000;
const TRIES = 3;
// Problems that would hit every photo the same way, so there's no point carrying on.
const STOPS_EVERYTHING = /needs its latest update|can't upload there|only the owner|signed out/i;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const jpgName = (name: string) => name.replace(/\.[^.]+$/, "") + ".jpg";

export function startImport(jobs: ImportJob[], onProgress: (progress: ImportProgress) => void): ImportRun {
  const tasks = jobs.flatMap((job, jobIndex) => job.items.map((item, index) => ({ jobIndex, index, item })));
  const progress: ImportProgress = {
    state: "running",
    total: tasks.length,
    done: 0,
    sent: 0,
    failed: [],
    jobs: jobs.map((j) => ({ done: 0, total: j.items.length })),
    secondsLeft: null,
    problem: null,
  };

  // ---- telling the page how it's going (at most a few times a second)
  let workedMs = 0;
  let workingSince: number | null = Date.now();
  let reportTimer: ReturnType<typeof setTimeout> | null = null;
  const report = (now = false) => {
    const send = () => {
      reportTimer = null;
      const settled = progress.done + progress.sent + progress.failed.length;
      const seconds = (workedMs + (workingSince ? Date.now() - workingSince : 0)) / 1000;
      progress.secondsLeft = settled >= 8 && seconds >= 5 ? Math.round(((progress.total - settled) * seconds) / settled) : null;
      onProgress({ ...progress, failed: [...progress.failed], jobs: progress.jobs.map((j) => ({ ...j })) });
    };
    if (now) {
      if (reportTimer) clearTimeout(reportTimer);
      send();
    } else reportTimer ??= setTimeout(send, 250);
  };

  // ---- pausing, stopping and waiting for the connection
  let stopped = false;
  let resumeWaiters: (() => void)[] = [];
  const setState = (state: ImportProgress["state"]) => {
    if (progress.state === state) return;
    const working = state === "running";
    if (working && !workingSince) workingSince = Date.now();
    if (!working && workingSince) {
      workedMs += Date.now() - workingSince;
      workingSince = null;
    }
    progress.state = state;
    report(true);
  };
  const whenRunning = async () => {
    while (progress.state === "paused" && !stopped) await new Promise<void>((resolve) => resumeWaiters.push(resolve));
  };
  const release = () => {
    const waiting = resumeWaiters;
    resumeWaiters = [];
    waiting.forEach((resolve) => resolve());
  };
  const whenOnline = async () => {
    if (navigator.onLine) return;
    if (progress.state === "running") setState("waiting");
    await new Promise<void>((resolve) => window.addEventListener("online", () => resolve(), { once: true }));
    if (progress.state === "waiting") setState("running");
  };
  const giveUp = (problem: string) => {
    progress.problem ??= problem;
    stopped = true;
    release();
  };

  // ---- upload links, fetched a hundred photos at a time
  const linkBatches = new Map<string, Promise<api.ImportSlot[]>>();
  const slotFor = async (task: (typeof tasks)[number]): Promise<api.ImportSlot> => {
    const job = jobs[task.jobIndex];
    const batch = Math.floor(task.index / LINKS_AT_ONCE);
    const key = `${task.jobIndex}:${batch}`;
    let asked = linkBatches.get(key);
    if (!asked) {
      const names = job.items.slice(batch * LINKS_AT_ONCE, (batch + 1) * LINKS_AT_ONCE).map((i) => jpgName(i.name));
      asked = api.reserveImportSlots(job.projectId, names);
      linkBatches.set(key, asked);
      // A failed request is forgotten, so the next photo that needs it asks again.
      asked.catch(() => linkBatches.delete(key));
    }
    const slot = (await asked)[task.index % LINKS_AT_ONCE];
    if (Date.now() - slot.signedAt < LINK_LIFE_MS) return slot;
    // The link went stale (a long pause, or a slow connection): get a fresh one for this photo.
    return (await api.reserveImportSlots(job.projectId, [jpgName(task.item.name)]))[0];
  };

  // ---- listing finished photos in their project, a batch at a time
  const waitingToSave = jobs.map(() => [] as { task: (typeof tasks)[number]; photo: api.ImportedPhoto }[]);
  const saveTimers = jobs.map(() => null as ReturnType<typeof setTimeout> | null);
  const saving = new Set<Promise<void>>();
  const save = (jobIndex: number) => {
    if (saveTimers[jobIndex]) clearTimeout(saveTimers[jobIndex]!);
    saveTimers[jobIndex] = null;
    const batch = waitingToSave[jobIndex].splice(0);
    if (!batch.length) return;
    const job = jobs[jobIndex];
    const work = (async () => {
      let problem = "";
      for (let attempt = 1; attempt <= TRIES; attempt++) {
        try {
          await whenOnline();
          await api.saveImported(job.projectId, batch.map((b) => b.photo), { clientVisible: job.clientVisible });
          progress.done += batch.length;
          progress.sent -= batch.length;
          progress.jobs[jobIndex].done += batch.length;
          return report();
        } catch (err) {
          problem = message(err);
          if (STOPS_EVERYTHING.test(problem)) break;
          await sleep(1500 * attempt);
        }
      }
      // They were sent but couldn't be listed: count them as failed and clear them out.
      progress.sent -= batch.length;
      for (const b of batch) progress.failed.push({ job: jobIndex, item: b.task.item, reason: problem });
      if (STOPS_EVERYTHING.test(problem)) giveUp(problem);
      report();
      await api.discardImported(batch.map((b) => b.photo.slot));
    })();
    saving.add(work);
    work.finally(() => saving.delete(work));
  };
  const queueSave = (task: (typeof tasks)[number], photo: api.ImportedPhoto) => {
    progress.sent++;
    report();
    waitingToSave[task.jobIndex].push({ task, photo });
    if (waitingToSave[task.jobIndex].length >= SAVE_AT_ONCE) save(task.jobIndex);
    else saveTimers[task.jobIndex] ??= setTimeout(() => save(task.jobIndex), SAVE_WAIT_MS);
  };

  // ---- one photo, start to finish
  const handle = async (task: (typeof tasks)[number]) => {
    const fail = (reason: string) => {
      progress.failed.push({ job: task.jobIndex, item: task.item, reason });
      report();
    };
    let photo: PreparedPhoto | null = null;
    for (let attempt = 1; ; ) {
      try {
        photo ??= await preparePhoto(await task.item.load());
        if (!photo) return fail("This file couldn't be opened as a photo.");
        await whenOnline();
        const slot = await slotFor(task);
        const { hasThumb } = await api.sendImported(slot, photo.full, photo.thumb);
        return queueSave(task, { slot, fileName: photo.full.name, sizeBytes: photo.full.size, hasThumb, takenAt: task.item.takenAt, sourceKey: task.item.sourceKey, caption: task.item.caption });
      } catch (err) {
        const problem = message(err);
        if (STOPS_EVERYTHING.test(problem)) {
          fail(problem);
          return giveUp(problem);
        }
        // A dropped connection isn't the photo's fault: wait for it and try again without counting.
        if (!navigator.onLine) continue;
        if (attempt >= TRIES) return fail(problem);
        await sleep(1500 * attempt++);
      }
    }
  };

  let next = 0;
  const lane = async () => {
    for (;;) {
      await whenRunning();
      if (stopped || next >= tasks.length) return;
      await handle(tasks[next++]);
    }
  };

  const finished = (async () => {
    report(true);
    await Promise.all(Array.from({ length: Math.min(PHOTOS_AT_ONCE, tasks.length) }, lane));
    // Photos already sent still get listed, even when stopping early.
    jobs.forEach((_, i) => save(i));
    while (saving.size) await Promise.all([...saving]);
    if (reportTimer) clearTimeout(reportTimer);
    setState(stopped ? "stopped" : "done");
    report(true);
    return { ...progress };
  })();

  return {
    pause: () => progress.state === "running" && setState("paused"),
    resume: () => {
      if (progress.state !== "paused") return;
      setState("running");
      release();
    },
    stop: () => {
      stopped = true;
      release();
    },
    finished,
  };
}

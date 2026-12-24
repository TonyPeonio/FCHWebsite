// Runs the photo import engine (src/app/importEngine.ts) against stand-in server calls and checks
// how it copes when things go wrong: photos that fail, rows that won't save, a dropped connection,
// pausing and stopping. No browser or database needed. Run it with:  npm run test:import
// (Needs Node 23.6 or newer, which can load the engine's TypeScript directly.)

// The engine's waits (retry pauses, the save timer) are shortened so the tests take seconds.
const realTimeout = globalThis.setTimeout;
const SPEED = 40;
globalThis.setTimeout = (fn, ms = 0, ...rest) => realTimeout(fn, ms / SPEED, ...rest);
const wait = (ms) => new Promise((r) => realTimeout(r, ms));

let online = true;
Object.defineProperty(globalThis.navigator, "onLine", { get: () => online, configurable: true });
globalThis.window = new EventTarget();
const goOnline = (value) => {
  online = value;
  if (value) window.dispatchEvent(new Event("online"));
};

const { startImport } = await import("../../src/app/importEngine.ts");
const { mock, reset } = await import("./mock-api.mjs");

let failures = 0;
const check = (what, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail !== "" ? "  [" + detail + "]" : ""}`);
};
const items = (n, prefix = "IMG") =>
  Array.from({ length: n }, (_, i) => ({ name: `${prefix}_${i}.jpg`, sourceKey: `${prefix}_${i}.jpg|100`, takenAt: "2024-01-01T00:00:00.000Z", caption: i === 0 ? "first" : undefined, load: async () => ({ name: `${prefix}_${i}.jpg` }) }));
const within = (promise, ms) => Promise.race([promise, wait(ms).then(() => "TIMED OUT")]);
const consistent = (p) => p.sent === 0 && p.done + p.failed.length <= p.total && p.jobs.reduce((n, j) => n + j.done, 0) === p.done;

async function test(name, fn) {
  console.log(name);
  online = true;
  reset();
  try {
    await fn();
  } catch (err) {
    failures++;
    console.log(`  FAIL threw: ${err?.stack ?? err}`);
  }
}

await test("everything goes through", async () => {
  const states = [];
  const run = startImport(
    [
      { projectId: "A", clientVisible: true, items: items(130, "A") },
      { projectId: "B", clientVisible: false, items: items(5, "B") },
    ],
    (p) => states.push(p.state),
  );
  const p = await within(run.finished, 8000);
  check("finishes", p !== "TIMED OUT" && p.state === "done", p.state);
  check("all listed, none failed", p.done === 135 && p.failed.length === 0, `${p.done}/${p.failed.length}`);
  check("counts consistent", consistent(p));
  check("each photo listed exactly once", new Set(mock.saved.map((s) => s.projectId + s.key)).size === 135 && mock.saved.length === 135, mock.saved.length);
  check("links asked for in batches", JSON.stringify([...mock.reserve].sort((a, b) => b - a)) === "[100,30,5]", mock.reserve.join(","));
  check("rows saved in batches of 25 or fewer", mock.saveCalls.every((n) => n <= 25) && mock.saveCalls.length <= 12, mock.saveCalls.join(","));
  check("at most 6 photos sending at once", mock.maxInFlight <= 6 && mock.maxInFlight >= 4, mock.maxInFlight);
  check("who can see them carried per job", mock.saved.filter((s) => s.projectId === "A").every((s) => s.visible) && mock.saved.filter((s) => s.projectId === "B").every((s) => !s.visible));
  check("caption and date carried", mock.saved.find((s) => s.key === "A_0.jpg|100").caption === "first" && mock.saved[0].takenAt === "2024-01-01T00:00:00.000Z");
  check("ended with a final report", states.at(-1) === "done");
});

await test("one photo can't be read, one keeps failing, one fails twice then works", async () => {
  const list = items(20);
  list[3] = { ...list[3], name: "unreadable.jpg", load: async () => ({ name: "unreadable.jpg" }) };
  const tries = new Map();
  reset({
    sendProblem: (slot) => {
      const n = (tries.get(slot.path) ?? 0) + 1;
      tries.set(slot.path, n);
      if (slot.path.includes("IMG_7.jpg")) return "network hiccup";
      if (slot.path.includes("IMG_9.jpg") && n <= 2) return "network hiccup";
      return null;
    },
  });
  const p = await within(startImport([{ projectId: "A", clientVisible: true, items: list }], () => {}).finished, 8000);
  check("finishes", p !== "TIMED OUT" && p.state === "done", p.state);
  check("18 listed, 2 failed", p.done === 18 && p.failed.length === 2, `${p.done}/${p.failed?.length}`);
  check("failures name the photo and why", p.failed.some((f) => f.item.name === "unreadable.jpg" && /couldn't be opened/.test(f.reason)) && p.failed.some((f) => f.item.name === "IMG_7.jpg" && f.reason === "network hiccup"));
  check("the flaky one got through", mock.saved.some((s) => s.key === "IMG_9.jpg|100"));
  check("counts consistent", consistent(p));
});

await test("a batch of rows can't be saved", async () => {
  let calls = 0;
  reset({ saveProblem: (_, photos) => (photos.some((x) => x.sourceKey === "IMG_2.jpg|100") ? "database hiccup " + ++calls : null) });
  const p = await within(startImport([{ projectId: "A", clientVisible: true, items: items(60) }], () => {}).finished, 10000);
  check("finishes", p !== "TIMED OUT" && p.state === "done", p.state);
  check("that batch is counted as failed, the rest listed", p.failed.length > 0 && p.failed.length <= 25 && p.done === 60 - p.failed.length, `${p.done}/${p.failed?.length}`);
  check("tried three times", calls === 3, calls);
  check("the unsaved files are cleared out", mock.discarded.length === p.failed.length, mock.discarded.length);
  check("counts consistent", consistent(p));
});

await test("the database hasn't had its update (stops everything)", async () => {
  reset({ saveProblem: () => "The portal's database needs its latest update before photos can be imported." });
  const p = await within(startImport([{ projectId: "A", clientVisible: true, items: items(500) }], () => {}).finished, 10000);
  check("finishes", p !== "TIMED OUT", p === "TIMED OUT" ? p : p.state);
  check("stopped with the reason", p.state === "stopped" && /latest update/.test(p.problem ?? ""), p.problem);
  check("didn't plough through all 500", mock.sent.length < 120, mock.sent.length);
  check("nothing listed, sent files cleared out", p.done === 0 && mock.discarded.length === mock.sent.length, `${mock.discarded.length} of ${mock.sent.length}`);
  check("counts consistent", consistent(p));
});

await test("no permission for upload links (stops everything)", async () => {
  reset({ reserveProblem: () => "You can't upload there" });
  const p = await within(startImport([{ projectId: "A", clientVisible: true, items: items(300) }], () => {}).finished, 10000);
  check("finishes", p !== "TIMED OUT", p === "TIMED OUT" ? p : p.state);
  check("stopped with the reason", p.state === "stopped" && p.problem === "You can't upload there", p.problem);
  check("only the photos in flight are marked failed", p.failed.length <= 6 && p.failed.length >= 1, p.failed.length);
});

await test("the connection drops and comes back", async () => {
  const states = new Set();
  const run = startImport([{ projectId: "A", clientVisible: true, items: items(80) }], (p) => states.add(p.state));
  await wait(60);
  goOnline(false);
  await wait(400);
  const during = mock.saved.length;
  await wait(300);
  check("nothing more is listed while offline", mock.saved.length === during, `${during} then ${mock.saved.length}`);
  goOnline(true);
  const p = await within(run.finished, 10000);
  check("finishes", p !== "TIMED OUT" && p.state === "done", p.state);
  check("said it was waiting", states.has("waiting"));
  check("every photo listed, none failed, none twice", p.done === 80 && p.failed.length === 0 && new Set(mock.saved.map((s) => s.key)).size === 80 && mock.saved.length === 80, `${p.done}/${p.failed?.length}/${mock.saved.length}`);
  check("counts consistent", consistent(p));
});

await test("pause, carry on, then stop", async () => {
  const run = startImport([{ projectId: "A", clientVisible: true, items: items(400) }], () => {});
  await wait(50);
  run.pause();
  await wait(250);
  const sentWhilePaused = mock.sent.length;
  await wait(250);
  check("nothing more is sent while paused", mock.sent.length === sentWhilePaused && sentWhilePaused < 400, `${sentWhilePaused} then ${mock.sent.length}`);
  run.resume();
  await wait(100);
  check("carries on after resume", mock.sent.length > sentWhilePaused, mock.sent.length);
  run.stop();
  const p = await within(run.finished, 5000);
  check("finishes", p !== "TIMED OUT" && p.state === "stopped", p.state);
  check("what was sent is listed", p.done === mock.sent.length && p.done === mock.saved.length && p.done < 400, `${p.done} / ${mock.sent.length}`);
  check("nothing marked failed", p.failed.length === 0, p.failed.length);
  check("counts consistent", consistent(p));
});

await test("stop while paused", async () => {
  const run = startImport([{ projectId: "A", clientVisible: true, items: items(100) }], () => {});
  await wait(40);
  run.pause();
  await wait(100);
  run.stop();
  const p = await within(run.finished, 4000);
  check("finishes", p !== "TIMED OUT" && p.state === "stopped", p === "TIMED OUT" ? p : p.state);
});

await test("stop while the connection is down", async () => {
  const run = startImport([{ projectId: "A", clientVisible: true, items: items(100) }], () => {});
  await wait(40);
  goOnline(false);
  await wait(200);
  run.stop();
  const p = await within(run.finished, 4000);
  check("finishes without waiting for the connection", p !== "TIMED OUT" && p.state === "stopped", p === "TIMED OUT" ? p : p.state);
  if (p !== "TIMED OUT") check("counts consistent", consistent(p), `sent ${p.sent} done ${p.done} failed ${p.failed.length}`);
  goOnline(true);
});

await test("pause while the connection is down, then it comes back", async () => {
  const states = [];
  const run = startImport([{ projectId: "A", clientVisible: true, items: items(60) }], (p) => states.push(p.state));
  await wait(40);
  goOnline(false);
  await wait(150);
  run.pause();
  check("shows as paused, not waiting", states.at(-1) === "paused", states.at(-1));
  goOnline(true);
  await wait(300);
  const sent = mock.sent.length;
  await wait(300);
  check("stays paused once the connection is back", mock.sent.length === sent && sent < 60 && states.at(-1) === "paused", `${sent} then ${mock.sent.length}, ${states.at(-1)}`);
  run.resume();
  const p = await within(run.finished, 8000);
  check("finishes with everything listed, none twice", p !== "TIMED OUT" && p.state === "done" && p.done === 60 && mock.sent.length === 60, p === "TIMED OUT" ? p : `${p.state} ${p.done} sent ${mock.sent.length}`);
});

await test("photos that are downloaded first (an album) while the connection is down", async () => {
  let loads = 0;
  const list = items(12).map((it) => ({ ...it, load: async () => { loads++; if (!navigator.onLine) throw new Error("Failed to fetch"); return { name: it.name }; } }));
  goOnline(false);
  const run = startImport([{ projectId: "A", clientVisible: true, items: list }], () => {});
  await wait(400);
  check("waits instead of trying over and over", loads <= 12, `${loads} tries`);
  goOnline(true);
  const p = await within(run.finished, 8000);
  check("finishes with everything listed", p !== "TIMED OUT" && p.state === "done" && p.done === 12, p === "TIMED OUT" ? p : `${p.state} ${p.done}`);
});

await test("rows are saved but the answer is lost on the way back", async () => {
  let lost = 0;
  reset({ answerLost: () => (lost++ === 0 ? "We couldn't reach the portal. Check your connection and try again." : null) });
  const p = await within(startImport([{ projectId: "A", clientVisible: true, items: items(40) }], () => {}).finished, 10000);
  check("finishes with everything listed once", p !== "TIMED OUT" && p.done === 40 && p.failed.length === 0 && mock.saved.length === 40, p === "TIMED OUT" ? p : `${p.done}/${p.failed.length}/${mock.saved.length}`);
  check("no files deleted", mock.discarded.length === 0, mock.discarded.length);
});

await test("rows that may have been saved keep their files", async () => {
  reset({ answerLost: (_, photos) => (photos.some((x) => x.sourceKey === "IMG_2.jpg|100") ? "We couldn't reach the portal. Check your connection and try again." : null) });
  const p = await within(startImport([{ projectId: "A", clientVisible: true, items: items(60) }], () => {}).finished, 10000);
  check("finishes, with that batch reported as not confirmed", p !== "TIMED OUT" && p.state === "done" && p.failed.length > 0 && p.failed.length <= 25, p === "TIMED OUT" ? p : `${p.done}/${p.failed.length}`);
  check("their files are left alone (the rows are there)", mock.discarded.length === 0 && mock.saved.length === 60, `${mock.discarded.length}/${mock.saved.length}`);
});

await test("a photo that can't be sent leaves nothing behind", async () => {
  reset({ sendProblem: (slot) => (slot.path.includes("IMG_3.jpg") ? "storage said no" : null) });
  const p = await within(startImport([{ projectId: "A", clientVisible: true, items: items(10) }], () => {}).finished, 10000);
  check("nine listed, one failed", p !== "TIMED OUT" && p.done === 9 && p.failed.length === 1, p === "TIMED OUT" ? p : `${p.done}/${p.failed.length}`);
  check("its part-sent files are cleared out", mock.discarded.length === 1 && mock.discarded[0].includes("IMG_3.jpg"), mock.discarded.join());
});

await test("the connection is flaky but the browser thinks it's fine", async () => {
  const start = Date.now();
  reset({ sendProblem: () => (Date.now() - start < 300 ? "The upload failed. Check your connection and try again" : null) });
  const p = await within(startImport([{ projectId: "A", clientVisible: true, items: items(40) }], () => {}).finished, 10000);
  check("rides it out: everything listed, nothing failed", p !== "TIMED OUT" && p.done === 40 && p.failed.length === 0, p === "TIMED OUT" ? p : `${p.done}/${p.failed.length}`);
});

await test("upload links that have gone stale are asked for again", async () => {
  reset({ signedAt: (names) => (names.length > 1 ? Date.now() - 12 * 60_000 : Date.now()) });
  const p = await within(startImport([{ projectId: "A", clientVisible: true, items: items(10) }], () => {}).finished, 6000);
  check("finishes with everything listed", p !== "TIMED OUT" && p.done === 10, p.done);
  check("a fresh link was fetched for each photo", mock.reserve.filter((n) => n === 1).length === 10, mock.reserve.join(","));
});

await test("nothing to do", async () => {
  const p = await within(startImport([], () => {}).finished, 2000);
  check("finishes straight away", p !== "TIMED OUT" && p.state === "done" && p.total === 0, p.state);
});

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);

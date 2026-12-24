// Stand-ins for the server calls. `mock` is reset by each test and decides what fails.
export const mock = {};
export function reset(overrides = {}) {
  for (const k of Object.keys(mock)) delete mock[k];
  Object.assign(mock, { reserve: [], sent: [], saved: [], saveCalls: [], discarded: [], nextId: 1, inFlight: 0, maxInFlight: 0, ...overrides });
}
const tick = (ms = 4) => new Promise((r) => setTimeout(r, ms));
const offline = () => { if (!navigator.onLine) throw new Error("We couldn't reach the portal. Check your connection and try again."); };

export async function reserveImportSlots(projectId, names) {
  await tick();
  offline();
  mock.reserve.push(names.length);
  const problem = mock.reserveProblem?.(projectId, names);
  if (problem) throw new Error(problem);
  const signedAt = mock.signedAt?.(names) ?? Date.now();
  return names.map((name) => ({ path: `${projectId}/docs/${mock.nextId++}-${name}`, thumbPath: `${projectId}/docs/thumbs/${mock.nextId}.jpg`, url: "u", thumbUrl: "t", signedAt }));
}
export async function sendImported(slot) {
  mock.inFlight++;
  mock.maxInFlight = Math.max(mock.maxInFlight, mock.inFlight);
  try {
    await tick(20);
    offline();
    const problem = mock.sendProblem?.(slot);
    if (problem) throw new Error(problem);
    mock.sent.push(slot.path);
    return { hasThumb: true };
  } finally {
    mock.inFlight--;
  }
}
export async function saveImported(projectId, photos, opts) {
  await tick();
  offline();
  mock.saveCalls.push(photos.length);
  const problem = mock.saveProblem?.(projectId, photos);
  if (problem) throw new Error(problem);
  for (const p of photos) {
    // Like the real one, safe to repeat: a file that's already listed isn't listed twice.
    if (mock.saved.some((row) => row.path === p.slot.path)) continue;
    mock.saved.push({ projectId, path: p.slot.path, key: p.sourceKey, visible: opts.clientVisible, caption: p.caption ?? null, takenAt: p.takenAt, name: p.fileName });
  }
  // The rows are in, but the answer never reaches the browser.
  const lost = mock.answerLost?.(projectId, photos);
  if (lost) throw new Error(lost);
}
export async function discardImported(slots) {
  mock.discarded.push(...slots.map((s) => s.path));
}

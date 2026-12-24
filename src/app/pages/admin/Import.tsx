// Owner: bring in photos a folder (or a whole shared iCloud album) at a time, instead of picking
// them one by one. Three steps: choose folders or paste an album link; check which project each
// group goes to; then watch it run. The work is done by:
//   src/app/importPlan.ts    grouping by folder and place, guessing the project
//   src/app/importEngine.ts  shrinking and sending the photos
//   src/app/importRun.ts     keeps the import going while other pages are open
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import * as api from "../../../lib/api";
import { readPhotoMeta } from "../../../lib/photoMeta";
import { isHeic, resizePhoto } from "../../../lib/photoPrep";
import type { Project } from "../../../lib/types";
import { albumLoader } from "../../importAlbum";
import { byDateTaken, dateSpan, groupByFolder, guessProject, isClutter, isPhotoFile, mainPlace, nearestSpot, sourceKeyOf, splitByPlace, type Picked, type PlanGroup, type PlanPhoto } from "../../importPlan";
import { beginImport, clearImport, isOver, useCurrentImport, type CurrentImport, type RunJob } from "../../importRun";
import { fmtDate, useProjects } from "../../hooks";
import { Icon, LoadError, Loading, useToast } from "../../components/ui";
import { ProjectForm } from "./Projects";

const SKIP = "skip";
/** A group on the review list: photos, where they're going, and who may see them. */
interface Group extends PlanGroup {
  /** "" = not chosen yet, "skip", or a project's id. */
  dest: string;
  /** The project was picked for the owner: its name matches the folder's, or its photos were taken at the same spot. */
  guessed?: "name" | "place" | false;
  clientVisible: boolean;
  /** Set on the parts of a folder that was sorted by place, so it can be put back together. */
  splitFrom?: { key: string; name: string; loose?: boolean };
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** "Mar 3, 2024" or "Mar 3, 2024 to Jun 9, 2024" for a set of photos; "" when none has a date. */
function spanText(photos: PlanPhoto[]): string {
  const span = dateSpan(photos);
  if (!span) return "";
  const from = fmtDate(span.from);
  const to = fmtDate(span.to);
  return from === to ? from : `${from} to ${to}`;
}

type Remembered = { album?: string; clientVisible?: boolean; place?: { lat: number; lng: number } };
/**
 * What's known about a project from earlier imports, kept on this device only: the album link, who
 * could see the photos, and where its photos were taken (so later photos from the same spot can be
 * matched to it; the stored photos themselves don't keep their location).
 */
const memory = {
  read(projectId: string | null): Remembered {
    try {
      return projectId ? JSON.parse(localStorage.getItem(`fch-import:${projectId}`) ?? "{}") : {};
    } catch {
      return {};
    }
  },
  write(projectId: string, value: Remembered) {
    try {
      localStorage.setItem(`fch-import:${projectId}`, JSON.stringify({ ...memory.read(projectId), ...value }));
    } catch {
      /* storage unavailable */
    }
  },
};

// ---------------------------------------------------------------- reading what was dropped
/** Every file in what was dropped, folders and the folders inside them included. */
async function filesFromDrop(data: DataTransfer): Promise<Picked[]> {
  // The entries have to be asked for straight away: the browser forgets a drop once the event ends.
  const entries = [...data.items].filter((i) => i.kind === "file").map((i) => i.webkitGetAsEntry?.() ?? null);
  const plain = [...data.files];
  if (!entries.some(Boolean)) return plain.map((file) => ({ file, path: file.name }));
  const out: Picked[] = [];
  const walk = async (entry: FileSystemEntry) => {
    try {
      if (entry.isFile) {
        const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
        out.push({ file, path: entry.fullPath.replace(/^\//, "") });
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        // A folder is read a batch at a time until a batch comes back empty.
        for (;;) {
          const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
          if (!batch.length) break;
          for (const inner of batch) await walk(inner);
        }
      }
    } catch {
      /* a file the browser can't read is left out */
    }
  };
  for (const entry of entries) if (entry) await walk(entry);
  return out;
}

// ---------------------------------------------------------------- the page
export function Import() {
  const [params] = useSearchParams();
  const projects = useProjects();
  const current = useCurrentImport();
  // Opened from a project's page: everything goes to that project unless the owner says otherwise.
  const forProject = projects.data?.find((p) => p.id === params.get("project")) ?? null;

  // A file dropped anywhere on this page must never make the browser open it instead: that would
  // leave the portal, and end an import that's running. (While choosing, the drop is picked up below.)
  useEffect(() => {
    const keepPage = (e: DragEvent) => e.dataTransfer?.types.includes("Files") && e.preventDefault();
    window.addEventListener("dragover", keepPage);
    window.addEventListener("drop", keepPage);
    return () => {
      window.removeEventListener("dragover", keepPage);
      window.removeEventListener("drop", keepPage);
    };
  }, []);

  return (
    <div className="page import-page">
      <Link to={forProject ? `/admin/projects/${forProject.id}?tab=files` : "/admin/projects"} className="back-link">
        <Icon name="left" size={16} /> {forProject ? forProject.name : "Projects"}
      </Link>
      <h1>Import photos</h1>
      {current ? (
        <RunView current={current} />
      ) : !projects.data ? (
        // Only when there's nothing to show: a refresh that fails later mustn't throw the list away.
        projects.isError ? (
          <LoadError what="your projects" onRetry={() => projects.refetch()} />
        ) : (
          <Loading />
        )
      ) : (
        <Plan projects={projects.data} forProject={forProject} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- choosing and checking
/**
 * The list being checked, kept while the owner looks at another page and comes back. (Reloading
 * the page still starts afresh: the browser lets go of the chosen files then.)
 */
let kept: { projectId: string | null; groups: Group[]; leftOut: number; seen: Set<string> } | null = null;

function Plan({ projects, forProject }: { projects: Project[]; forProject: Project | null }) {
  const qc = useQueryClient();
  const toast = useToast();
  const remembered = useMemo(() => memory.read(forProject?.id ?? null), [forProject?.id]);
  const forId = forProject?.id ?? null;
  const before = kept?.projectId === forId ? kept : null;
  const [groups, setGroups] = useState<Group[]>(() => before?.groups ?? []);
  const [scan, setScan] = useState<{ done: number; total: number } | null>(null);
  const [leftOut, setLeftOut] = useState(() => before?.leftOut ?? 0);
  const [over, setOver] = useState(false);
  const [link, setLink] = useState(remembered.album ?? "");
  const [album, setAlbum] = useState<{ busy: boolean; problem: string | null }>({ busy: false, problem: null });
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const photosInput = useRef<HTMLInputElement>(null);
  const seen = useRef(before?.seen ?? new Set<string>());
  const busy = !!scan || album.busy;
  const onPage = useRef(true);
  useEffect(() => {
    onPage.current = true;
    return () => {
      onPage.current = false;
    };
  }, []);
  useEffect(() => {
    kept = groups.length ? { projectId: forId, groups, leftOut, seen: seen.current } : null;
  }, [groups, leftOut, forId]);
  // Closing or reloading the tab would lose a list that may have taken a while to sort out.
  const listed = groups.length > 0;
  useEffect(() => {
    if (!listed) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [listed]);
  // Phones and tablets: nothing can be dragged, and iPhones can't hand over a whole folder.
  const canPickFolder = useMemo(() => "webkitdirectory" in HTMLInputElement.prototype && !/iPhone|iPad|iPod/.test(navigator.userAgent), []);
  const touch = useMemo(() => window.matchMedia?.("(pointer: coarse)").matches ?? false, []);

  // React doesn't know the attribute that lets a file box take a whole folder.
  useEffect(() => folderInput.current?.setAttribute("webkitdirectory", ""), []);

  const startingPoint = (name: string, loose?: boolean): Pick<Group, "dest" | "guessed" | "clientVisible"> => {
    const guess = forProject || loose ? null : guessProject(name, projects);
    return { dest: forProject?.id ?? guess ?? "", guessed: guess ? "name" : false, clientVisible: remembered.clientVisible ?? false };
  };
  /** Spots where a project's photos are known to have been taken: from groups on the list already headed for one, and from earlier imports. */
  const knownSpots = (list: Group[]) => [
    ...list.flatMap((g) => {
      const at = projects.some((p) => p.id === g.dest) ? (g.place ?? mainPlace(g.photos)) : null;
      return at ? [{ id: g.dest, ...at }] : [];
    }),
    ...projects.flatMap((p) => {
      const at = memory.read(p.id).place;
      return at && Number.isFinite(at.lat) && Number.isFinite(at.lng) ? [{ id: p.id, ...at }] : [];
    }),
  ];
  /** For a group with no project yet: the one whose photos were taken at the same spot, if any. */
  const matchByPlace = (g: Group, others: Group[]): Group => {
    if (g.dest) return g;
    const at = g.place ?? mainPlace(g.photos);
    const spot = at ? nearestSpot(at, knownSpots(others)) : null;
    return spot ? { ...g, dest: spot.id, guessed: "place" } : g;
  };

  const addPicked = async (picked: Picked[]) => {
    const photos = picked.filter((p) => isPhotoFile(p.file.name));
    const others = picked.filter((p) => !isPhotoFile(p.file.name) && !isClutter(p.file.name)).length;
    const fresh = photos.filter((p) => {
      const key = `${p.path}|${sourceKeyOf(p.file)}`;
      if (seen.current.has(key)) return false;
      seen.current.add(key);
      return true;
    });
    setLeftOut((n) => n + others);
    if (!fresh.length) {
      toast(photos.length ? "Those photos are already on the list." : "There were no photos in what you chose.", photos.length ? undefined : "error");
      return;
    }
    // Look inside each photo for when and where it was taken, several at a time.
    setScan({ done: 0, total: fresh.length });
    const read: { path: string; photo: PlanPhoto }[] = new Array(fresh.length);
    let next = 0;
    let done = 0;
    const dayAgo = Date.now() - 864e5;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (;;) {
          const i = next++;
          if (i >= fresh.length) return;
          const { file, path } = fresh[i];
          const meta = await readPhotoMeta(file);
          // No date inside the photo: the file's own date will do, unless it was only just
          // made (downloading a photo stamps it with today's date, which says nothing).
          const fileDate = file.lastModified && file.lastModified < dayAgo ? new Date(file.lastModified).toISOString() : null;
          read[i] = { path, photo: { name: file.name, file, sourceKey: sourceKeyOf(file), takenAt: meta.takenAt ?? fileDate, lat: meta.lat, lng: meta.lng } };
          if (++done % 20 === 0) setScan({ done, total: fresh.length });
        }
      }),
    );
    // The owner went to another page before these were read: they were never listed, so they
    // aren't remembered as "already on the list" either.
    if (!onPage.current) {
      for (const p of fresh) seen.current.delete(`${p.path}|${sourceKeyOf(p.file)}`);
      return;
    }
    const folders = groupByFolder(read);
    setGroups((prev) => {
      const nextGroups = [...prev];
      for (const folder of folders) {
        const key = `folder:${folder.key}`;
        const added = folder.items.map((i) => i.photo);
        const at = nextGroups.findIndex((g) => g.key === key);
        if (at >= 0) nextGroups[at] = { ...nextGroups[at], photos: [...nextGroups[at].photos, ...added].sort(byDateTaken) };
        else nextGroups.push(matchByPlace({ key, name: folder.name, loose: folder.loose, photos: added.sort(byDateTaken), ...startingPoint(folder.name, folder.loose) }, nextGroups));
      }
      return nextGroups;
    });
    setScan(null);
  };

  const addAlbum = async (e: FormEvent) => {
    e.preventDefault();
    const pasted = link.trim();
    if (!pasted) return;
    setAlbum({ busy: true, problem: null });
    try {
      const found = await api.listAlbum(pasted);
      if (!found.photos.length) throw new Error(found.videos ? "That album only has videos in it, and videos aren't imported." : "That album has no photos in it.");
      const name = found.name || "Shared album";
      const group: Group = {
        key: `album:${found.token}`,
        name,
        album: { token: found.token, host: found.host, link: pasted, videos: found.videos },
        photos: found.photos.map((p, i) => ({
          name: `${name} ${String(i + 1).padStart(4, "0")}`,
          remote: { id: p.id, checksum: p.checksum, preview: p.preview },
          caption: p.caption,
          sourceKey: `icloud:${p.id}`,
          takenAt: p.takenAt,
          lat: null,
          lng: null,
        })),
        ...startingPoint(name),
      };
      setGroups((prev) => [...prev.filter((g) => g.key !== group.key), group]);
      if (forProject) memory.write(forProject.id, { album: pasted });
      else setLink("");
      setAlbum({ busy: false, problem: null });
    } catch (err) {
      setAlbum({ busy: false, problem: errorText(err) });
    }
  };

  // Folders can be dropped anywhere on the page.
  const addRef = useRef(addPicked);
  addRef.current = addPicked;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setOver(true);
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) setOver(false);
    };
    const drop = async (e: DragEvent) => {
      if (!hasFiles(e) || !e.dataTransfer) return;
      e.preventDefault();
      setOver(false);
      // One lot at a time: a second drop while the first is still being read would muddle the count.
      if (busyRef.current) return toastRef.current("Still reading the last lot. Drop these again in a moment.", "error");
      void addRef.current(await filesFromDrop(e.dataTransfer));
    };
    window.addEventListener("dragover", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, []);

  // ---- what's already in each project that photos are headed for
  const isProject = (dest: string) => !!dest && dest !== SKIP;
  const destIds = [...new Set(groups.map((g) => g.dest).filter(isProject))].sort();
  const existing = useQueries({
    queries: destIds.map((id) => ({ queryKey: ["source-keys", id], queryFn: () => api.fetchSourceKeys(id), staleTime: 0 })),
  });
  const existingFailed = existing.find((q) => q.isError);
  // A list that's being fetched again (say, straight after an import) isn't trusted until it's back:
  // going by the old one would send the photos just imported a second time.
  const stamp = existing.map((q) => `${q.dataUpdatedAt}${q.isFetching ? "…" : ""}`).join();
  const plan = useMemo(() => {
    // Each project's photos so far, added to as groups claim theirs, so that the same photo in two
    // folders bound for one project is only sent once.
    const taken = new Map(destIds.map((id, i) => [id, existing[i]?.data && !existing[i].isFetching ? new Set(existing[i].data) : null]));
    return groups.map((g) => {
      const keys = isProject(g.dest) ? taken.get(g.dest) : undefined;
      if (!keys) return { fresh: [] as PlanPhoto[], already: 0, checked: !isProject(g.dest) };
      const fresh: PlanPhoto[] = [];
      for (const photo of g.photos) {
        if (keys.has(photo.sourceKey)) continue;
        keys.add(photo.sourceKey);
        fresh.push(photo);
      }
      return { fresh, already: g.photos.length - fresh.length, checked: true };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, stamp]);

  const total = plan.reduce((n, p) => n + p.fresh.length, 0);
  const already = plan.reduce((n, p) => n + p.already, 0);
  const undecided = groups.filter((g) => !g.dest).length;
  const checking = plan.some((p) => !p.checked) && !existingFailed;
  const destCount = new Set(groups.filter((_, i) => plan[i].fresh.length).map((g) => g.dest)).size;
  const nameOf = (id: string) => projects.find((p) => p.id === id)?.name ?? "the project";

  const change = (key: string, fields: Partial<Group>) =>
    setGroups((prev) => {
      const next = prev.map((g) => (g.key === key ? { ...g, ...fields } : g));
      // A group has just been given a project: groups still waiting that were taken at the same spot follow it.
      return fields.dest && fields.dest !== SKIP ? next.map((g) => matchByPlace(g, next)) : next;
    });

  const sortByPlace = (g: Group) => {
    const { big, rest } = placesIn(g.photos);
    const origin = g.splitFrom ?? { key: g.key, name: g.name, loose: g.loose };
    const part = (suffix: string, label: string, photos: PlanPhoto[], place?: { lat: number; lng: number }): Group => ({
      key: `${g.key}#${suffix}`,
      name: g.loose ? label : `${g.name}: ${label.toLowerCase()}`,
      place: place ?? null,
      photos: [...photos].sort(byDateTaken),
      dest: "",
      clientVisible: g.clientVisible,
      splitFrom: origin,
    });
    const parts = big.map((p, i) => part(String(i), `Place ${i + 1}`, p.photos, { lat: p.lat, lng: p.lng }));
    if (rest.length) parts.push(part("rest", "Everywhere else", rest));
    setGroups((prev) => {
      const others = prev.filter((other) => other.key !== g.key);
      return prev.flatMap((other) => (other.key === g.key ? parts.map((p) => (p.place ? matchByPlace(p, others) : p)) : [other]));
    });
  };
  const putBackTogether = (origin: NonNullable<Group["splitFrom"]>) =>
    setGroups((prev) => {
      const parts = prev.filter((g) => g.splitFrom?.key === origin.key);
      const whole: Group = { ...origin, photos: parts.flatMap((g) => g.photos).sort(byDateTaken), ...startingPoint(origin.name, origin.loose) };
      const at = prev.findIndex((g) => g.splitFrom?.key === origin.key);
      return [...prev.slice(0, at).filter((g) => g.splitFrom?.key !== origin.key), whole, ...prev.slice(at).filter((g) => g.splitFrom?.key !== origin.key)];
    });

  const start = () => {
    const jobs: RunJob[] = groups.flatMap((g, i) => {
      const photos = plan[i].fresh;
      if (!photos.length) return [];
      const fromAlbum = g.album ? albumLoader(g.album, photos) : null;
      const at = g.place ?? mainPlace(g.photos);
      memory.write(g.dest, { clientVisible: g.clientVisible, ...(at && { place: at }) });
      return [
        {
          label: g.name,
          projectId: g.dest,
          projectName: nameOf(g.dest),
          clientVisible: g.clientVisible,
          items: photos.map((photo) => ({
            name: photo.name,
            sourceKey: photo.sourceKey,
            takenAt: photo.takenAt,
            caption: photo.caption,
            load: photo.file ? () => Promise.resolve(photo.file!) : () => fromAlbum!.load(photo),
          })),
        },
      ];
    });
    if (!jobs.length) return;
    kept = null;
    beginImport(jobs, already, () => void qc.invalidateQueries());
    window.scrollTo(0, 0);
  };

  const creating = groups.find((g) => g.key === creatingFor);
  const lastDay = (g: Group) => {
    const span = dateSpan(g.photos);
    return span ? new Date(span.to).toLocaleDateString("en-CA") : undefined;
  };

  return (
    <>
      <p className="lead">
        {forProject ? (
          <>
            Add a whole folder or shared album to <strong>{forProject.name}</strong> in one go. Photos that are already in the project are skipped, so it's safe to choose the same folder or album again later.
          </>
        ) : (
          "Bring in whole folders at once: one folder for each job works best. You'll check where everything is going before anything is uploaded, and photos that were already imported are skipped."
        )}
      </p>

      <section className="card import-choose">
        <div className={`drop-zone${over ? " over" : ""}${busy ? " disabled" : ""}`}>
          <Icon name="upload" size={28} />
          <p>
            <strong>{touch ? "Choose the photos to bring in" : "Drag folders of photos onto this page"}</strong>
          </p>
          <div className="btn-row">
            {canPickFolder && (
              <button type="button" className="btn primary" disabled={busy} onClick={() => folderInput.current?.click()}>
                Choose a folder
              </button>
            )}
            <button type="button" className={`btn${canPickFolder ? "" : " primary"}`} disabled={busy} onClick={() => photosInput.current?.click()}>
              Choose photos
            </button>
          </div>
          <p className="drop-hint small">
            {touch ? "Whole folders work best from a computer, where this page can take thousands of photos at once." : "Folders inside folders are fine. Anything that isn't a photo is left out."}
          </p>
          <input
            ref={folderInput}
            type="file"
            multiple
            hidden
            aria-label="Choose a folder of photos"
            onChange={(e) => {
              void addPicked([...(e.target.files ?? [])].map((file) => ({ file, path: file.webkitRelativePath || file.name })));
              e.target.value = "";
            }}
          />
          <input
            ref={photosInput}
            type="file"
            multiple
            hidden
            accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif"
            aria-label="Choose photos"
            onChange={(e) => {
              void addPicked([...(e.target.files ?? [])].map((file) => ({ file, path: file.name })));
              e.target.value = "";
            }}
          />
        </div>

        <form className="import-album" onSubmit={addAlbum}>
          <label htmlFor="album-link">Or paste the link to a shared iCloud album</label>
          <div className="import-album-row">
            <input id="album-link" type="text" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://www.icloud.com/sharedalbum/#…" value={link} onChange={(e) => setLink(e.target.value)} disabled={busy} />
            <button className="btn" disabled={busy || !link.trim()}>
              {album.busy ? "Reading the album…" : "Get its photos"}
            </button>
          </div>
          {remembered.album && link === remembered.album && !groups.some((g) => g.album) && (
            <span className="hint">This is the album you used for this project last time. Get its photos again to bring in anything added since.</span>
          )}
          {album.problem && (
            <p className="notice error" role="alert">
              {album.problem}
            </p>
          )}
        </form>

        {scan && (
          <div className="import-scan" role="status">
            <p>
              Looking through {count(scan.total, "photo")}… <span className="muted">{scan.done.toLocaleString()} read</span>
            </p>
            <progress max={scan.total} value={scan.done} aria-label="Photos read" />
          </div>
        )}

        <details className="import-help">
          <summary>How do I get photos out of iCloud?</summary>
          <ul>
            <li>
              <strong>On a Mac:</strong> in Photos, open an album, select its photos, then choose File, Export, Export Photos. Save them in a folder named after the job, and drag that folder here.
            </li>
            <li>
              <strong>On a Windows PC:</strong> install iCloud for Windows from the Microsoft Store and turn on Photos. Your photos then appear in File Explorer under iCloud Photos, where you can copy a job's photos into a folder named after it.
            </li>
            <li>
              <strong>From any computer:</strong> sign in at icloud.com/photos, open an album, select its photos (up to 1,000 at a time) and download them. If it asks, choose "Most Compatible".
            </li>
            <li>
              <strong>With an album link:</strong> this works for <em>shared</em> albums that have Public Website turned on. On the iPhone, open the shared album, open its details, turn on Public Website, and copy the link shown. Shared albums made in iOS 27 or later use a different kind of link, which can't be read here; for those, use one of the ways above.
            </li>
          </ul>
        </details>
      </section>

      {existingFailed && (
        <p className="notice error" role="alert">
          {errorText(existingFailed.error)}{" "}
          <button type="button" className="link-btn" onClick={() => existing.forEach((q) => q.isError && q.refetch())}>
            Try again
          </button>
        </p>
      )}

      {groups.length > 0 && (
        <>
          <div className="card-head import-list-head">
            <h2>Check where these are going</h2>
            <button type="button" className="link-btn small" onClick={() => (setGroups([]), seen.current.clear(), setLeftOut(0))}>
              Clear the list
            </button>
          </div>
          {leftOut > 0 && <p className="muted small">{count(leftOut, "file")} that {leftOut === 1 ? "isn't a photo was" : "aren't photos were"} left out.</p>}
          <ul className="import-groups">
            {groups.map((g, i) => (
              <GroupCard
                key={g.key}
                group={g}
                plan={plan[i]}
                projects={projects}
                locked={!!forProject}
                onChange={(fields) => change(g.key, fields)}
                onNewProject={() => setCreatingFor(g.key)}
                onSortByPlace={() => sortByPlace(g)}
                onPutBack={g.splitFrom ? () => putBackTogether(g.splitFrom!) : undefined}
              />
            ))}
          </ul>

          <div className="save-bar import-bar">
            <div className="import-bar-text" aria-live="polite">
              {total > 0 ? (
                <strong>
                  {count(total, "photo")} to import{destCount > 1 ? ` into ${destCount} projects` : destCount === 1 ? ` into ${nameOf(groups.find((_, i) => plan[i].fresh.length)!.dest)}` : ""}
                </strong>
              ) : (
                <strong>{checking ? "Checking what's already there…" : undecided ? "Choose a project for each group" : already ? "Everything here has already been imported" : "Nothing to import yet"}</strong>
              )}
              <span className="muted small">
                {[already > 0 && `${count(already, "photo")} already imported`, undecided > 0 && `${count(undecided, "group")} with no project chosen`].filter(Boolean).join(" · ")}
              </span>
            </div>
            <button type="button" className="btn primary" disabled={!total || checking || busy || !!existingFailed} onClick={start}>
              Start importing
            </button>
          </div>
        </>
      )}

      {creating && (
        <ProjectForm
          defaults={{ name: creating.loose || creating.place !== undefined ? "" : creating.name, status: "complete", completed_on: lastDay(creating) }}
          onClose={(saved) => {
            if (saved) change(creating.key, { dest: saved.id, guessed: false });
            setCreatingFor(null);
          }}
        />
      )}
    </>
  );
}

/** A folder's places worth separating out: those with a handful of photos or more; the rest are lumped together. */
function placesIn(photos: PlanPhoto[]) {
  const { places, unplaced } = splitByPlace(photos);
  const big = places.filter((p) => p.photos.length >= 5);
  const rest = [...places.filter((p) => p.photos.length < 5).flatMap((p) => p.photos), ...unplaced];
  return { big, rest };
}

function GroupCard({
  group: g,
  plan,
  projects,
  locked,
  onChange,
  onNewProject,
  onSortByPlace,
  onPutBack,
}: {
  group: Group;
  plan: { fresh: PlanPhoto[]; already: number; checked: boolean };
  projects: Project[];
  /** Opened for one project: the choice of project is tucked away. */
  locked: boolean;
  onChange: (fields: Partial<Group>) => void;
  onNewProject: () => void;
  onSortByPlace: () => void;
  onPutBack?: () => void;
}) {
  const places = useMemo(() => (g.album || g.place !== undefined ? null : placesIn(g.photos)), [g.album, g.place, g.photos]);
  const canSort = !!places && (places.big.length >= 2 || (places.big.length === 1 && places.rest.length >= 5));
  const span = spanText(g.photos);
  const open = projects.filter((p) => p.status !== "complete");
  const finished = projects.filter((p) => p.status === "complete");
  const isProject = !!g.dest && g.dest !== SKIP;
  const id = `dest-${g.key}`;

  return (
    <li className={`card import-group${g.dest === SKIP ? " skipped" : ""}`}>
      <div className="import-group-head">
        <div>
          <h3>
            {g.album && <span className="badge">iCloud album</span>} {g.name}
          </h3>
          <p className="muted small">
            {count(g.photos.length, "photo")}
            {span && ` · ${span}`}
            {g.album && g.album.videos > 0 && ` · ${count(g.album.videos, "video")} left out`}
          </p>
          {g.place && (
            <a className="small" href={`https://www.google.com/maps/search/?api=1&query=${g.place.lat.toFixed(5)},${g.place.lng.toFixed(5)}`} target="_blank" rel="noopener noreferrer">
              See this spot on a map <Icon name="external" size={13} />
            </a>
          )}
        </div>
        <Previews group={g} />
      </div>

      <div className="import-group-controls">
        <label htmlFor={id}>
          Put these in
          <select
            id={id}
            value={g.dest}
            onChange={(e) => {
              if (e.target.value === "new") onNewProject();
              else onChange({ dest: e.target.value, guessed: false });
            }}
          >
            <option value="">Choose a project…</option>
            <option value={SKIP}>Don't import these</option>
            {open.length > 0 && (
              <optgroup label="In progress">
                {open.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
            {finished.length > 0 && (
              <optgroup label="Completed">
                {finished.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
            {!locked && <option value="new">New project…</option>}
          </select>
        </label>
        {isProject && (
          <label className="check">
            <input type="checkbox" checked={g.clientVisible} onChange={(e) => onChange({ clientVisible: e.target.checked })} />
            Let this project's clients see them
          </label>
        )}
      </div>

      {g.guessed && isProject && (
        <p className="muted small">
          {g.guessed === "place" ? "Matched to this project because these were taken at the same spot as its other photos." : "Matched to this project by its name."} Change it if that isn't right.
        </p>
      )}
      {isProject && !plan.checked && <p className="muted small">Checking what's already in this project…</p>}
      {isProject && plan.checked && plan.already > 0 && (
        <p className="notice info small">
          {plan.fresh.length === 0
            ? "All of these are already in this project, so there's nothing to add."
            : `${count(plan.already, "photo")} already in this project will be skipped; ${count(plan.fresh.length, "new one")} will be added.`}
        </p>
      )}
      {(canSort || onPutBack) && (
        <p className="import-group-more">
          {canSort && (
            <button type="button" className="link-btn small" onClick={onSortByPlace}>
              These were taken in {places!.big.length + (places!.rest.length ? 1 : 0)} different places. Sort them by place
            </button>
          )}
          {onPutBack && (
            <button type="button" className="link-btn small" onClick={onPutBack}>
              Put {g.splitFrom!.loose ? "these photos" : `"${g.splitFrom!.name}"`} back together
            </button>
          )}
        </p>
      )}
    </li>
  );
}

// ---------------------------------------------------------------- a few photos from a group, to recognise it by
function Previews({ group }: { group: Group }) {
  // Spread across the group, so a long job shows its start, middle and end.
  const sample = useMemo(() => {
    const n = Math.min(5, group.photos.length);
    return Array.from({ length: n }, (_, i) => group.photos[Math.floor((i * (group.photos.length - 1)) / Math.max(1, n - 1))]);
  }, [group.photos]);
  const fromAlbum = useQuery({
    queryKey: ["album-previews", group.album?.token, sample.map((p) => p.remote?.preview)],
    queryFn: () => api.albumPhotoUrls(group.album!, sample.map((p) => ({ id: p.remote!.id, checksum: p.remote!.preview }))),
    enabled: !!group.album,
    staleTime: 20 * 60_000,
  });
  return (
    <div className="import-thumbs" aria-hidden="true">
      {sample.map((p) =>
        p.file ? (
          <FileThumb key={p.sourceKey} file={p.file} />
        ) : (
          <span key={p.sourceKey} className="import-thumb">
            {fromAlbum.data?.[p.remote!.preview] ? <img src={fromAlbum.data[p.remote!.preview]} alt="" referrerPolicy="no-referrer" loading="lazy" /> : <Icon name="photo" size={20} />}
          </span>
        ),
      )}
    </div>
  );
}

/** A small picture of a file on this computer, made only once it scrolls into view. */
function FileThumb({ file }: { file: File }) {
  const box = useRef<HTMLSpanElement>(null);
  const [inView, setInView] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!box.current || typeof IntersectionObserver !== "function") return setInView(true);
    const watcher = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && (setInView(true), watcher.disconnect()), { rootMargin: "300px" });
    watcher.observe(box.current);
    return () => watcher.disconnect();
  }, []);
  useEffect(() => {
    if (!inView || isHeic(file)) return; // iPhone HEIC photos take too long to open just for a peek
    let wanted = true;
    let made: string | null = null;
    void resizePhoto(file, [{ maxSide: 160, quality: 0.6 }]).then((blobs) => {
      if (blobs && wanted) setUrl((made = URL.createObjectURL(blobs[0])));
    });
    return () => {
      wanted = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [inView, file]);
  return (
    <span className="import-thumb" ref={box}>
      {url ? <img src={url} alt="" /> : <Icon name="photo" size={20} />}
    </span>
  );
}

// ---------------------------------------------------------------- while it runs, and afterwards
function timeLeft(seconds: number | null): string {
  if (seconds === null) return "";
  if (seconds < 60) return "less than a minute left";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${count(minutes, "minute")} left`;
  const hours = Math.floor(minutes / 60);
  const extra = Math.round((minutes % 60) / 5) * 5;
  return `about ${count(hours, "hour")}${extra ? ` ${extra} minutes` : ""} left`;
}

function RunView({ current }: { current: CurrentImport }) {
  const qc = useQueryClient();
  const { progress, jobs, run } = current;
  const over = isOver(progress);
  const settled = progress.done + progress.sent + progress.failed.length;
  // Each project once, with how many photos reached it.
  const byProject = [...new Set(jobs.map((j) => j.projectId))].map((id) => ({
    id,
    name: jobs.find((j) => j.projectId === id)!.projectName,
    done: jobs.reduce((n, j, i) => (j.projectId === id ? n + progress.jobs[i].done : n), 0),
  }));

  const toast = useToast();
  const [looking, setLooking] = useState(false);
  const retry = async () => {
    setLooking(true);
    try {
      // A photo can be reported as failed when it did get there (the connection dropped before
      // the portal's answer came back), so look at what each project has before sending it again.
      const ids = [...new Set(progress.failed.map((f) => jobs[f.job].projectId))];
      const there = new Map(await Promise.all(ids.map(async (id) => [id, new Set(await api.fetchSourceKeys(id))] as const)));
      const again: RunJob[] = jobs.flatMap((job, i) => {
        const items = progress.failed.filter((f) => f.job === i && !there.get(job.projectId)?.has(f.item.sourceKey)).map((f) => f.item);
        return items.length ? [{ ...job, items }] : [];
      });
      clearImport();
      if (again.length) beginImport(again, current.alreadyThere, () => void qc.invalidateQueries());
      else {
        void qc.invalidateQueries();
        toast("Those photos had made it after all. Nothing left to send.");
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't check what's already there. Try again.", "error");
    } finally {
      setLooking(false);
    }
  };

  if (!over) {
    return (
      <section className="card import-run">
        <h2>{progress.state === "paused" ? "Paused" : progress.state === "waiting" ? "Waiting for the internet connection…" : "Importing…"}</h2>
        <p className="import-run-count" role="status">
          <strong>
            {settled.toLocaleString()} of {count(progress.total, "photo")}
          </strong>
          {progress.state === "running" && progress.secondsLeft !== null && <span className="muted"> · {timeLeft(progress.secondsLeft)}</span>}
        </p>
        <progress max={progress.total} value={settled} aria-label="Photos imported" />
        {progress.state === "waiting" && <p className="notice warn">The connection dropped. It will carry on by itself as soon as it's back.</p>}
        <div className="btn-row">
          {progress.state === "paused" ? (
            <button type="button" className="btn primary" onClick={() => run.resume()}>
              Carry on
            </button>
          ) : (
            <button type="button" className="btn" onClick={() => run.pause()}>
              Pause
            </button>
          )}
          <button type="button" className="btn" onClick={() => run.stop()}>
            Stop
          </button>
        </div>
        <ul className="rows import-jobs">
          {jobs.map((job, i) => (
            <li key={i}>
              <span>
                {job.label} <span className="muted">into {job.projectName}</span>
              </span>
              <small className="muted">
                {progress.jobs[i].done.toLocaleString()} of {progress.jobs[i].total.toLocaleString()}
              </small>
            </li>
          ))}
        </ul>
        {progress.failed.length > 0 && <p className="muted small">{count(progress.failed.length, "photo")} couldn't be imported so far. You can try them again at the end.</p>}
        <p className="muted small">
          Keep this tab open until it finishes; you can use other tabs, programs and other pages of the portal meanwhile. If it gets cut off, choose the same folders again and it picks up where it left off.
        </p>
      </section>
    );
  }

  return (
    <section className="card import-run">
      {/* Stopped just as the last photo went through: nothing was left behind, so it simply finished. */}
      <h2>{progress.state === "stopped" && progress.done < progress.total ? "Import stopped" : progress.failed.length ? "Import finished, with some left over" : "Import finished"}</h2>
      {progress.problem && (
        <p className="notice error" role="alert">
          {progress.problem}
        </p>
      )}
      <p className={`notice ${progress.done ? "ok" : "info"}`} role="status">
        <strong>{count(progress.done, "photo")} imported.</strong>
        {current.alreadyThere > 0 && ` ${count(current.alreadyThere, "photo")} skipped as already imported.`}
        {progress.state === "stopped" && progress.total - settled > 0 && ` ${count(progress.total - settled, "photo")} not started: choose the same folders again to finish them.`}
      </p>
      {byProject.some((p) => p.done > 0) && (
        <ul className="rows import-jobs">
          {byProject
            .filter((p) => p.done > 0)
            .map((p) => (
              <li key={p.id}>
                <Link to={`/admin/projects/${p.id}?tab=files`}>{p.name}</Link>
                <small className="muted">{count(p.done, "photo")} added</small>
              </li>
            ))}
        </ul>
      )}
      {progress.failed.length > 0 && (
        <details className="import-failed" open={progress.failed.length <= 10}>
          <summary>{count(progress.failed.length, "photo")} couldn't be imported</summary>
          <ul>
            {progress.failed.slice(0, 200).map((f, i) => (
              <li key={i}>
                {f.item.name} <span className="muted">: {f.reason}</span>
              </li>
            ))}
            {progress.failed.length > 200 && <li className="muted">and {count(progress.failed.length - 200, "more")}</li>}
          </ul>
        </details>
      )}
      <div className="btn-row">
        {progress.failed.length > 0 && !progress.problem && (
          <button type="button" className="btn primary" disabled={looking} onClick={retry}>
            {looking ? "Checking…" : <>Try those {progress.failed.length === 1 ? "one" : progress.failed.length.toLocaleString()} again</>}
          </button>
        )}
        <button type="button" className={`btn${progress.failed.length && !progress.problem ? "" : " primary"}`} onClick={clearImport}>
          Import more photos
        </button>
      </div>
      {progress.done > 0 && (
        <p className="muted small">
          To put the best ones on the website, open a completed project's photos, choose "Select several", pick them, then "Show on website".
        </p>
      )}
    </section>
  );
}

import { useEffect, useState, type FormEvent, type MouseEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as api from "../../../lib/api";
import { DAYS, SITE_PHOTOS, withDefaults, type Faq, type Review, type SiteContent, type SitePhoto } from "../../../lib/siteContent";
import { DropZone, ErrorNote, Icon, Loading, useConfirm, useToast } from "../../components/ui";
import { useSignedUrls, useSiteContent } from "../../hooks";

type TextKey = Exclude<keyof SiteContent, "hours" | "photos" | "reviews" | "faq">;

const TEXT_FIELDS: { key: TextKey; label: string; long?: boolean }[] = [
  { key: "heroTitle", label: "Top of the page: heading" },
  { key: "heroText", label: "Top of the page: text", long: true },
  { key: "legacyTitle", label: "About us: heading" },
  { key: "legacyText", label: "About us: text", long: true },
  { key: "welcomeText", label: "Welcome: text", long: true },
  { key: "welcomeTagline", label: "Welcome: closing line (in italics)" },
];

const STRING_KEYS: TextKey[] = [...TEXT_FIELDS.map((f) => f.key), "phone", "email", "address"];

const sameText = (a: SiteContent, b: SiteContent) =>
  JSON.stringify({ ...a, photos: null }) === JSON.stringify({ ...b, photos: null });

// Unsaved edits are kept here, for this browser tab only, so going to another page of the portal
// and coming back doesn't lose them.
const DRAFT_KEY = "fch-website-draft";
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Unsaved edits left from an earlier visit to this page, or null if there are none. */
function storedDraft(): SiteContent | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const kept = JSON.parse(raw) as Partial<SiteContent>;
    // withDefaults guarantees the shape this page expects, but it also tidies: it would drop a
    // half-written review and refill a box that had been emptied. A draft should come back as it
    // was typed, so what was typed goes back on top.
    const draft = withDefaults(kept);
    for (const key of STRING_KEYS) {
      const typed = kept[key];
      if (typeof typed === "string") draft[key] = typed;
    }
    if (Array.isArray(kept.reviews)) {
      draft.reviews = kept.reviews.map((r) => ({
        title: str(r?.title),
        text: str(r?.text),
        name: str(r?.name),
        date: str(r?.date),
        stars: Math.min(5, Math.max(1, Math.round(Number(r?.stars) || 5))),
      }));
    }
    if (Array.isArray(kept.faq)) draft.faq = kept.faq.map((f) => ({ question: str(f?.question), answer: str(f?.answer) }));
    return draft;
  } catch {
    return null; // storage is blocked or the copy is unreadable: start from what's saved
  }
}

/** Owner-only: edit the public home page's hours, contact details, text, and photos. */
export function Website() {
  const qc = useQueryClient();
  const saved = useSiteContent();
  // Starts from any unsaved edits left here earlier; otherwise it's filled from what's saved, below.
  const [draft, setDraft] = useState<SiteContent | null>(storedDraft);
  const [notice, setNotice] = useState<string | null>(null);
  const toast = useToast();
  const ask = useConfirm();
  useEffect(() => {
    if (saved.data && !draft) setDraft(saved.data);
  }, [saved.data, draft]);
  const unsaved = !!draft && !!saved.data && !sameText(draft, saved.data);
  // Closing or reloading the tab with unsaved changes asks first.
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
  // Moving around inside the portal doesn't reload the tab, so nothing asks first: keep the unsaved
  // edits instead, and bring them back when this page is opened again. Saving or undoing clears them.
  useEffect(() => {
    if (!draft || !saved.data) return;
    try {
      if (unsaved) sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ ...draft, photos: {} }));
      else sessionStorage.removeItem(DRAFT_KEY);
    } catch {
      // Storage is full or blocked: the edits just aren't kept between pages.
    }
  }, [draft, saved.data, unsaved]);
  // A photo dropped just outside one of the small photo boxes would make the browser open the image
  // file in place of the portal, losing any unsaved text. While this page is open, a miss does nothing.
  useEffect(() => {
    const miss = (e: DragEvent) => {
      if (e.defaultPrevented) return; // a photo box is handling it
      if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return; // e.g. dragging text
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", miss);
    window.addEventListener("drop", miss);
    return () => {
      window.removeEventListener("dragover", miss);
      window.removeEventListener("drop", miss);
    };
  }, []);

  const save = useMutation({
    mutationFn: async (d: SiteContent) => {
      // Photos are saved as soon as they're uploaded, so keep whatever is saved for them now: read
      // fresh, as a photo swapped a moment ago (or still uploading when this page last looked)
      // would otherwise be put back to a file that's since been deleted.
      const content = { ...d, photos: (await api.fetchSiteContent()).photos };
      await api.saveSiteContent(content);
      return content;
    },
    onSuccess: (content, sent) => {
      // Saved text is tidied when it's read back (stray spaces trimmed, empty reviews dropped). Show
      // that tidied copy in the boxes too; otherwise a trailing space would count as an "unsaved
      // change" for ever. Anything typed while the save was under way is kept as it is.
      const stored = withDefaults(content);
      qc.setQueryData(["site-content"], stored);
      setDraft((now) => (now && sameText(now, sent) ? stored : now));
      setNotice("Saved. The website shows the changes within about a minute.");
      toast("Website saved.");
      qc.invalidateQueries({ queryKey: ["site-content"] });
    },
  });

  if (!draft || !saved.data) {
    return <div className="page">{saved.error ? <ErrorNote error={saved.error} /> : <Loading rows={6} />}</div>;
  }
  const dirty = !sameText(draft, saved.data);
  const set = (patch: Partial<SiteContent>) => {
    setNotice(null);
    setDraft({ ...draft, ...patch });
  };
  const problem =
    draft.phone.replace(/\D/g, "").length < 10
      ? "Enter the full phone number, with area code."
      : !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.email.trim())
        ? "Enter a valid email address."
        : null;

  return (
    <div className="page">
      <div className="title-row">
        <h1>Website</h1>
        <a className="btn" href={import.meta.env.BASE_URL} target="_blank" rel="noopener">
          <Icon name="external" size={16} /> View website
        </a>
      </div>
      <p className="lead">
        Edit what visitors see on the home page. Press <strong>Save changes</strong> at the bottom when you're done; photos save on their own as soon as they
        upload. The Our Work photos come from each completed project's Photos & files tab.
      </p>
      <nav className="section-nav" aria-label="Jump to a section">
        <a href="#hours" onClick={jump}>Hours</a>
        <a href="#contact" onClick={jump}>Contact details</a>
        <a href="#text" onClick={jump}>Text</a>
        <a href="#reviews" onClick={jump}>Reviews</a>
        <a href="#faq" onClick={jump}>FAQ</a>
        <a href="#photos" onClick={jump}>Photos</a>
      </nav>

      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (!problem) save.mutate(draft);
        }}
      >
        <section className="card" id="hours">
          <h2>Hours</h2>
          <p className="muted small">
            While every day says the same thing (like "By Appointment Only"), the website shows it as one line. Type set times for a day, like "09:00 am – 05:00
            pm", and it shows each day instead.
          </p>
          <div className="hours-grid">
            {DAYS.map((day, i) => (
              <label key={day}>
                {day}
                <input
                  required
                  maxLength={60}
                  value={draft.hours[i]}
                  placeholder="e.g. By Appointment Only, 09:00 am – 05:00 pm, or Closed"
                  onChange={(e) => set({ hours: draft.hours.map((h, j) => (j === i ? e.target.value : h)) })}
                />
              </label>
            ))}
          </div>
        </section>

        <section className="card" id="contact">
          <h2>Contact details</h2>
          <div className="grid-2 tight">
            <label>
              Phone
              <input required type="tel" maxLength={30} value={draft.phone} onChange={(e) => set({ phone: e.target.value })} />
            </label>
            <label>
              Email
              <input required type="email" maxLength={120} value={draft.email} onChange={(e) => set({ email: e.target.value })} />
            </label>
          </div>
          <label>
            Address
            <input required maxLength={160} value={draft.address} onChange={(e) => set({ address: e.target.value })} />
          </label>
          <p className="muted small">
            Shown on the home page with a map link. Website inquiries are still emailed to the office address set up for the
            portal.
          </p>
        </section>

        <section className="card" id="text">
          <h2>Text</h2>
          {TEXT_FIELDS.map((f) => (
            <label key={f.key}>
              {f.label}
              {f.long ? (
                <textarea required rows={4} maxLength={1200} value={draft[f.key]} onChange={(e) => set({ [f.key]: e.target.value })} />
              ) : (
                <input required maxLength={160} value={draft[f.key]} onChange={(e) => set({ [f.key]: e.target.value })} />
              )}
            </label>
          ))}
        </section>

        <section className="card" id="reviews">
          <h2>Reviews</h2>
          <p className="muted small">Shown in this order. Remove them all to hide the reviews section.</p>
          {draft.reviews.map((r, i) => {
            const update = (patch: Partial<Review>) => set({ reviews: draft.reviews.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
            return (
              <fieldset key={i} className="list-item">
                <legend>Review {i + 1}</legend>
                <div className="grid-2 tight">
                  <label>
                    Title
                    <input maxLength={80} value={r.title} placeholder="e.g. Home Renovation" onChange={(e) => update({ title: e.target.value })} />
                  </label>
                  <label>
                    Stars
                    <select value={r.stars} onChange={(e) => update({ stars: Number(e.target.value) })}>
                      {[5, 4, 3, 2, 1].map((n) => (
                        <option key={n} value={n}>
                          {"★".repeat(n)} ({n})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Name
                    <input required maxLength={80} value={r.name} onChange={(e) => update({ name: e.target.value })} />
                  </label>
                  <label>
                    Date
                    <input maxLength={40} value={r.date} placeholder="e.g. 2/12/2026" onChange={(e) => update({ date: e.target.value })} />
                  </label>
                </div>
                <label>
                  Review
                  <textarea required rows={4} maxLength={1500} value={r.text} onChange={(e) => update({ text: e.target.value })} />
                </label>
                <ListControls index={i} count={draft.reviews.length} onChange={(order) => set({ reviews: order(draft.reviews) })} noun="review" />
              </fieldset>
            );
          })}
          <button
            type="button"
            className="btn"
            onClick={() => set({ reviews: [...draft.reviews, { title: "", text: "", name: "", date: "", stars: 5 }] })}
          >
            + Add a review
          </button>
        </section>

        <section className="card" id="faq">
          <h2>Frequently asked questions</h2>
          {draft.faq.map((f, i) => {
            const update = (patch: Partial<Faq>) => set({ faq: draft.faq.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
            return (
              <fieldset key={i} className="list-item">
                <legend>Question {i + 1}</legend>
                <label>
                  Question
                  <input required maxLength={200} value={f.question} onChange={(e) => update({ question: e.target.value })} />
                </label>
                <label>
                  Answer
                  <textarea required rows={3} maxLength={1500} value={f.answer} onChange={(e) => update({ answer: e.target.value })} />
                </label>
                <ListControls index={i} count={draft.faq.length} onChange={(order) => set({ faq: order(draft.faq) })} noun="question" />
              </fieldset>
            );
          })}
          <button type="button" className="btn" onClick={() => set({ faq: [...draft.faq, { question: "", answer: "" }] })}>
            + Add a question
          </button>
        </section>

        <div className="save-bar">
          <button className="btn primary" disabled={!dirty || save.isPending || !!problem}>
            {save.isPending ? "Saving…" : "Save changes"}
          </button>
          {dirty && (
            <>
              <span className="unsaved">You have unsaved changes</span>
              <button type="button" className="link-btn small" onClick={async () => (await ask({ text: "Undo everything you've changed since the last save?", action: "Undo changes" })) && setDraft(saved.data)}>
                Undo changes
              </button>
            </>
          )}
          {dirty && problem && (
            <span className="notice error" role="alert">
              {problem}
            </span>
          )}
          {notice && !dirty && (
            <span className="notice ok" role="status">
              {notice}
            </span>
          )}
          <ErrorNote error={save.error} />
        </div>
      </form>

      <section className="card" id="photos">
        <h2>Photos</h2>
        <div className="site-photos">
          {SITE_PHOTOS.map((p) => (
            <PhotoSlot key={p.key} slot={p.key} />
          ))}
        </div>
      </section>
    </div>
  );
}

/** The portal's addresses live after the "#", so in-page links scroll by hand instead. */
function jump(e: MouseEvent<HTMLAnchorElement>) {
  e.preventDefault();
  const target = document.getElementById(e.currentTarget.hash.slice(1));
  target?.scrollIntoView({ behavior: "smooth", block: "start" });
  target?.querySelector<HTMLElement>("input, textarea, select, button")?.focus({ preventScroll: true });
}

/** Move up / move down / remove for one entry in an editable list. */
function ListControls({
  index,
  count,
  noun,
  onChange,
}: {
  index: number;
  count: number;
  noun: string;
  onChange: (reorder: <T>(list: T[]) => T[]) => void;
}) {
  const ask = useConfirm();
  const swap = (a: number, b: number) =>
    onChange(<T,>(list: T[]) => list.map((x, i) => (i === a ? list[b] : i === b ? list[a] : x)));
  return (
    <div className="btn-row list-controls">
      <button type="button" className="link-btn small" disabled={index === 0} onClick={() => swap(index, index - 1)}>
        Move up
      </button>
      <button type="button" className="link-btn small" disabled={index === count - 1} onClick={() => swap(index, index + 1)}>
        Move down
      </button>
      <button
        type="button"
        className="link-btn small danger"
        onClick={async () => (await ask({ text: `Remove this ${noun}?`, action: "Remove", danger: true })) && onChange(<T,>(list: T[]) => list.filter((_, i) => i !== index))}
      >
        Remove
      </button>
    </div>
  );
}

/** One home-page photo: preview, replace by dropping or choosing a file, or go back to the original. */
function PhotoSlot({ slot }: { slot: SitePhoto }) {
  const qc = useQueryClient();
  const saved = useSiteContent();
  const info = SITE_PHOTOS.find((p) => p.key === slot)!;
  const toast = useToast();
  const ask = useConfirm();
  const current = saved.data?.photos[slot];
  const { data: urls } = useSignedUrls("project-files", current ? [current] : []);

  const change = useMutation({
    mutationFn: async (file: File | null) => {
      const path = file ? await api.uploadSitePhoto(file) : null;
      let old: string | undefined;
      try {
        // Read after the upload, which can take a while: text saved in the meantime must not be
        // written over with what was there before.
        const latest = await api.fetchSiteContent();
        old = latest.photos[slot];
        const photos = { ...latest.photos };
        if (path) photos[slot] = path;
        else delete photos[slot];
        await api.saveSiteContent({ ...latest, photos });
      } catch (err) {
        if (path) await api.removeSitePhoto(path);
        throw err;
      }
      if (old && old !== path) await api.removeSitePhoto(old);
    },
    onSuccess: (_, file) => toast(file ? "Photo replaced. The website shows it within about a minute." : "Back to the original photo."),
    onSettled: () => qc.invalidateQueries({ queryKey: ["site-content"] }),
  });

  const src = current ? urls?.[current] : import.meta.env.BASE_URL + info.original;
  return (
    <div className="site-photo">
      <h3>{info.label}</h3>
      <p className="muted small">{info.shape} It's cropped to fit.</p>
      {src ? <img src={src} alt={`Current ${info.label} photo`} /> : <div className="img-ph" />}
      <DropZone
        multiple={false}
        accept="image/jpeg,image/png,image/webp,.heic,.heif"
        label={change.isPending ? "Uploading…" : current ? "Choose a different photo" : "Replace photo"}
        hint="Drag and drop a photo here, or"
        disabled={change.isPending}
        onFiles={([file]) => change.mutate(file)}
      />
      {current && (
        <button
          type="button"
          className="link-btn small"
          disabled={change.isPending}
          onClick={async () => (await ask({ text: "Go back to the original photo?", action: "Use the original" })) && change.mutate(null)}
        >
          Use the original photo
        </button>
      )}
      <ErrorNote error={change.error} />
    </div>
  );
}

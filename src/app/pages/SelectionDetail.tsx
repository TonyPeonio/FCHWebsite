import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as api from "../../lib/api";
import { useAuth } from "../auth";
import { byId, fmtDate, isPast, relativeDay, useDocuments, useProjects, useSignedUrls } from "../hooks";
import { DocList, Empty, ErrorNote, FilePicker, Icon, LoadError, Loading, StatusBadge, UploadBar, UploadFailures, useConfirm, useToast } from "../components/ui";

export function SelectionDetail() {
  const { id = "" } = useParams();
  const { isStaff, isOwner, session } = useAuth();
  const qc = useQueryClient();
  const sel = useQuery({ queryKey: ["selection", id], queryFn: () => api.fetchSelection(id) });
  const docs = useDocuments({ selectionId: id });
  const projects = useProjects();
  const project = byId(projects.data)[sel.data?.project_id ?? ""];
  const optionImages = useSignedUrls(
    "project-files",
    (sel.data?.selection_options ?? []).map((o) => o.image_path ?? "").filter(Boolean),
  );

  const [optionId, setOptionId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [staffNote, setStaffNote] = useState("");
  const [progress, setProgress] = useState<api.UploadProgress | null>(null);
  const [needChoice, setNeedChoice] = useState(false);
  const toast = useToast();
  const ask = useConfirm();
  const navigate = useNavigate();

  // When we've sent a selection back for changes, start the form from the client's earlier answer.
  // Otherwise the form opens blank, and sending just a new note would wipe the option they picked.
  // Done once per selection and status, so a refresh in the background never replaces what they're typing.
  const seededFor = useRef("");
  useEffect(() => {
    const s = sel.data;
    if (!s) return;
    const key = `${s.id}:${s.status}`;
    if (seededFor.current === key) return;
    seededFor.current = key;
    const onOffer = (optionId: string | null) => (s.selection_options.some((o) => o.id === optionId) ? optionId : null);
    if (s.status === "revision_requested") {
      // Only an option that's still on offer can be picked again.
      setOptionId(onOffer(s.chosen_option_id));
      setNote(s.client_note ?? "");
    }
    // An answer they'd started and left (to look at their photos, say) comes back as they left it.
    const started = unsentAnswer.read(key);
    if (started) {
      setNote(started.note);
      if (onOffer(started.optionId)) setOptionId(started.optionId);
    }
  }, [sel.data]);
  // ...and it's kept as they go, until it's sent. (Picked files can't be kept this way.)
  useEffect(() => {
    if (seededFor.current && !isStaff) unsentAnswer.write(seededFor.current, { note, optionId });
  }, [note, optionId, isStaff]);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["selection", id] });
    qc.invalidateQueries({ queryKey: ["selections"] });
    qc.invalidateQueries({ queryKey: ["documents"] });
  };

  const submit = useMutation({
    mutationFn: () => api.submitSelection(sel.data!, note, optionId, files, setProgress),
    onSuccess: () => {
      setFiles([]);
      unsentAnswer.write(seededFor.current, { note: "", optionId: null });
      toast("Sent! We'll review your selection and let you know.");
      invalidate();
    },
    onError: (err) => {
      // Files that did upload are saved already; keep only the ones that still need sending.
      if (err instanceof api.UploadsFailed) setFiles(err.failed.map((f) => f.file));
      // Every file arrived but the answer itself didn't go: trying again mustn't attach them twice.
      if (err instanceof api.NotSent) setFiles([]);
      invalidate();
    },
    onSettled: () => setProgress(null),
  });
  const decide = useMutation({
    mutationFn: (approve: boolean) => api.decideSelection(id, approve, staffNote),
    onSuccess: (_, approve) => {
      toast(approve ? "Approved. The client has been emailed." : staffNote.trim() ? "Sent back to the client with your note." : "Sent back to the client.");
      invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.deleteSelection(id),
    onSuccess: () => {
      toast("Selection deleted.");
      navigate(`/admin/projects/${sel.data?.project_id ?? ""}?tab=selections`, { replace: true });
      qc.invalidateQueries({ queryKey: ["selections"] });
      qc.invalidateQueries({ queryKey: ["documents"] });
    },
    onError: (err) => toast(`The selection wasn't deleted. ${err instanceof Error ? err.message : "Please try again."}`, "error"),
  });
  const removeDoc = useMutation({
    mutationFn: api.deleteDocument,
    onError: (err) => toast(`That file wasn't deleted. ${err instanceof Error ? err.message : "Please try again."}`, "error"),
    // Refresh the list either way: a delete that fails partway can still have taken the file off the list.
    onSettled: invalidate,
  });

  // Closing or reloading the tab with files picked but not sent yet (or still sending) asks first.
  const unsent = files.length > 0 || submit.isPending;
  useEffect(() => {
    if (!unsent) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsent]);

  const back = (
    <Link to={isStaff ? `/admin/projects/${sel.data?.project_id ?? ""}?tab=selections` : "/selections"} className="back-link">
      <Icon name="left" size={16} /> {isStaff ? project?.name ?? "Project" : "All selections"}
    </Link>
  );
  if (!sel.data) {
    if (!sel.isError) {
      return (
        <div className="page narrow">
          <Loading rows={5} />
        </div>
      );
    }
    // Asking for a selection that's gone (or someone else's) also comes back as an error, so tell
    // the two apart by the message: "doesn't exist" only for those, "couldn't load" for anything else.
    const gone = /single JSON object|JSON object requested|not found|invalid input syntax/i.test(sel.error instanceof Error ? sel.error.message : "");
    return (
      <div className="page narrow">
        <Link to={isStaff ? "/admin/selections" : "/selections"} className="back-link">
          <Icon name="left" size={16} /> All selections
        </Link>
        {gone ? (
          <Empty icon="list">This selection doesn't exist any more, or isn't yours to see.</Empty>
        ) : (
          <LoadError what="this selection" onRetry={() => sel.refetch()} />
        )}
      </div>
    );
  }
  const s = sel.data;
  const canRespond = !isStaff && (s.status === "requested" || s.status === "revision_requested");
  const chosen = s.selection_options.find((o) => o.id === s.chosen_option_id);
  // Past its due date and still waiting on the client.
  const late = isPast(s.due_date) && s.status !== "submitted";

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    // With options to pick from, a response needs a pick, a note, or a file; otherwise a note or a file.
    if (!optionId && !note.trim() && !files.length) return setNeedChoice(true);
    setNeedChoice(false);
    submit.mutate();
  }

  return (
    <div className="page narrow">
      {back}
      <div className="title-row">
        <h1>{s.title}</h1>
        <StatusBadge status={s.status} />
      </div>
      {s.due_date && s.status !== "approved" && (
        <p className={late ? "overdue" : "muted"}>
          {/* Clients get lateness in words, not just red text; once they've answered, only the date. */}
          {isStaff
            ? `Due ${fmtDate(s.due_date)} (${relativeDay(s.due_date)})`
            : s.status === "submitted"
              ? `Due ${fmtDate(s.due_date)}`
              : late
                ? `This was due ${fmtDate(s.due_date)}. Please respond as soon as you can.`
                : `Please respond by ${fmtDate(s.due_date)} (${relativeDay(s.due_date)})`}
        </p>
      )}
      {s.instructions && <p className="pre">{s.instructions}</p>}

      {s.status === "revision_requested" && s.staff_note && (
        <p className="notice warn">
          <strong>Note from First Choice Homes:</strong> {s.staff_note}
        </p>
      )}
      {canRespond && s.status === "revision_requested" && (chosen || s.client_note) && (
        <p className="muted">Your earlier answer is filled in below. Change what you need and send it again.</p>
      )}
      {s.status === "submitted" && !isStaff && (
        <p className="notice info">Thanks! We have your selection and will review it soon. You'll get an email when we do.</p>
      )}
      {s.status === "approved" && (
        <p className="notice ok">
          Approved{s.decided_at && ` on ${fmtDate(s.decided_at)}`}.{s.staff_note && ` ${s.staff_note}`}
        </p>
      )}

      <form onSubmit={onSubmit}>
        {s.selection_options.length > 0 && (
          <div className="options" role={canRespond ? "radiogroup" : undefined} aria-label={canRespond ? "Options to choose from" : undefined}>
            {s.selection_options.map((o) => {
              const selected = canRespond ? optionId === o.id : s.chosen_option_id === o.id;
              // A label only while there's a radio button inside it to pick; otherwise a plain box.
              const Box = canRespond ? "label" : "div";
              return (
                <Box key={o.id} className={`option ${selected ? "selected" : ""} ${canRespond ? "" : "readonly"}`}>
                  {canRespond && (
                    <input type="radio" name="option" checked={optionId === o.id} onChange={() => (setOptionId(o.id), setNeedChoice(false))} />
                  )}
                  {/* The name is right below the picture, so the picture needs no description of its own. */}
                  {o.image_path && optionImages.data?.[o.image_path] && <img src={optionImages.data[o.image_path]} alt="" />}
                  <strong>{o.label}</strong>
                  {o.description && <small>{o.description}</small>}
                  {!canRespond && selected && (
                    <span className="chosen">
                      <Icon name="check" size={14} /> Chosen
                    </span>
                  )}
                </Box>
              );
            })}
          </div>
        )}

        {canRespond ? (
          <div className="card">
            <label>
              Notes {s.selection_options.length ? "(optional)" : ""}
              <textarea
                rows={4}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Tell us what you chose, a product name/code, or anything we should know."
              />
            </label>
            <FilePicker wholePage files={files} onChange={(f) => (setFiles(f), setNeedChoice(false))} label="Add photos or files" disabled={submit.isPending} />
            {needChoice && (
              <p className="notice warn" role="alert">
                {s.selection_options.length ? "Pick one of the options above, or tell us what you'd like in the notes." : "Add a note or a photo so we know what you'd like."}
              </p>
            )}
            {submit.isPending && files.length > 0 ? (
              <UploadBar progress={progress} />
            ) : (
              <button className="btn primary" disabled={submit.isPending}>
                {submit.isPending ? "Sending…" : "Submit my selection"}
              </button>
            )}
            {submit.error instanceof api.UploadsFailed ? <UploadFailures failed={submit.error.failed} /> : <ErrorNote error={submit.error} />}
            <p className="muted small" style={{ marginTop: 12 }}>
              After you send this we'll review it. Changed your mind afterwards? Call us at <a href="tel:+13606732926">(360) 673-2926</a>.
            </p>
          </div>
        ) : (
          (s.client_note || chosen) && (
            <div className="card">
              <h2>{isStaff ? "Client response" : "Your response"}</h2>
              {chosen && <p>Chose: <strong>{chosen.label}</strong></p>}
              {s.client_note && <p className="pre">{s.client_note}</p>}
              {s.submitted_at && <small className="muted">Submitted {fmtDate(s.submitted_at)}</small>}
            </div>
          )
        )}
      </form>

      {!docs.data && docs.isError && <LoadError what="the files for this selection" onRetry={() => docs.refetch()} />}
      {(docs.data?.length ?? 0) > 0 && (
        <section className="card">
          <h2>Uploaded files</h2>
          <DocList
            docs={docs.data!}
            onDelete={(d) => removeDoc.mutate(d)}
            canDelete={(d) => isOwner || (canRespond && d.uploaded_by === session?.user.id)}
          />
        </section>
      )}

      {isOwner && s.status === "submitted" && (
        <section className="card">
          <h2>Review</h2>
          <label>
            Note to client (optional)
            <textarea rows={3} value={staffNote} onChange={(e) => setStaffNote(e.target.value)} placeholder="e.g. Great choice, ordering this week." />
          </label>
          <div className="btn-row">
            <button className="btn primary" disabled={decide.isPending} onClick={() => decide.mutate(true)}>
              <Icon name="check" size={16} /> Approve
            </button>
            <button
              className="btn"
              disabled={decide.isPending}
              onClick={async () => {
                if (staffNote.trim() || (await ask({ text: "Send it back without a note? The client won't know what to change.", action: "Send it back" }))) decide.mutate(false);
              }}
            >
              Ask for changes
            </button>
          </div>
          <p className="muted small">Either way the client gets an email. Asking for changes lets them choose again.</p>
          <ErrorNote error={decide.error} />
        </section>
      )}

      {isOwner && (
        <p className="page-end">
          <button
            type="button"
            className="link-btn small danger"
            disabled={remove.isPending}
            onClick={async () =>
              (await ask({
                text: `Delete "${s.title}"? Its options and anything the client answered or attached go with it. The client isn't emailed.`,
                action: "Delete",
                danger: true,
              })) && remove.mutate()
            }
          >
            {remove.isPending ? "Deleting…" : "Delete this selection"}
          </button>
        </p>
      )}
    </div>
  );
}

/** A client's answer in progress (their note and chosen option), kept for this visit to the portal. */
const unsentAnswer = {
  read(key: string): { note: string; optionId: string | null } | null {
    try {
      const kept = JSON.parse(sessionStorage.getItem(`fch-answer:${key}`) ?? "null");
      return kept && typeof kept.note === "string" ? { note: kept.note, optionId: typeof kept.optionId === "string" ? kept.optionId : null } : null;
    } catch {
      return null;
    }
  },
  write(key: string, answer: { note: string; optionId: string | null }) {
    try {
      if (answer.note || answer.optionId) sessionStorage.setItem(`fch-answer:${key}`, JSON.stringify(answer));
      else sessionStorage.removeItem(`fch-answer:${key}`);
    } catch {
      // Private browsing with storage turned off: the answer just isn't kept.
    }
  },
};

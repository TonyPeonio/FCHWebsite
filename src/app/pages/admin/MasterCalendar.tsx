import { useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as api from "../../../lib/api";
import type { CalEvent, CalendarProject } from "../../../lib/types";
import { ScheduleCalendar } from "../../components/ScheduleCalendar";
import { ErrorNote, Icon, LoadError, Loading, Modal, ProjectDot, useConfirm, useToast } from "../../components/ui";
import { allDayDate, allDayIso, byId, fmtEventWhen, useCalendarProjects, useEvents } from "../../hooks";
import { useAuth } from "../../auth";

// <input type="datetime-local"> works in local time without a timezone suffix.
const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const addDays = (date: string, n: number) => new Date(new Date(`${date}T00:00:00Z`).getTime() + n * 864e5).toISOString().slice(0, 10);

interface Draft {
  id?: string;
  title: string;
  notes: string;
  allDay: boolean;
  startDate: string; // all-day: YYYY-MM-DD
  endDate: string; // all-day: last day, inclusive
  start: string; // timed: datetime-local
  end: string;
  clientVisible: boolean;
  projectIds: string[];
}

function draftFrom(ev: CalEvent | null, date?: string, allDay = true, projectId?: string): Draft {
  if (ev) {
    // An all-day event is stored as midnight UTC of its date, a timed one as an exact moment. Each
    // has to be read its own way, or the date slips by a day in Pacific time: an all-day event
    // read as a moment lands on the afternoon before, and a 6 PM event read by its UTC date lands
    // on the day after.
    const startDate = ev.all_day ? allDayDate(ev.starts_at) : toLocalInput(ev.starts_at).slice(0, 10);
    const lastDate = ev.all_day
      ? ev.ends_at ? addDays(allDayDate(ev.ends_at), -1) : startDate
      : ev.ends_at ? toLocalInput(ev.ends_at).slice(0, 10) : startDate;
    return {
      id: ev.id,
      title: ev.title,
      notes: ev.notes ?? "",
      allDay: ev.all_day,
      startDate,
      endDate: lastDate > startDate ? lastDate : startDate,
      // The other set of boxes is filled in by switchAllDay if "All day" is ticked or unticked.
      start: ev.all_day ? `${startDate}T08:00` : toLocalInput(ev.starts_at),
      end: !ev.all_day && ev.ends_at ? toLocalInput(ev.ends_at) : "",
      clientVisible: ev.client_visible,
      projectIds: ev.event_projects.map((t) => t.project_id),
    };
  }
  const d = (date ?? new Date().toLocaleDateString("en-CA")).slice(0, 10);
  const timed = !allDay && date ? date.slice(0, 16) : `${d}T08:00`;
  return {
    title: "",
    notes: "",
    allDay,
    startDate: d,
    endDate: d,
    start: timed,
    end: "",
    clientVisible: true,
    projectIds: projectId ? [projectId] : [],
  };
}

/**
 * Ticking or unticking "All day" keeps the event on the same day(s): the dates carry across, a
 * timed event keeps its times, and an all-day one starts at 8 AM (ending 5 PM on its last day if
 * it runs for several days).
 */
function switchAllDay(d: Draft, allDay: boolean): Draft {
  if (allDay) {
    const startDate = d.start.slice(0, 10) || d.startDate;
    const lastDate = d.end.slice(0, 10);
    return { ...d, allDay, startDate, endDate: lastDate > startDate ? lastDate : startDate };
  }
  const start = `${d.startDate}T${d.start.slice(11, 16) || "08:00"}`;
  const end = d.endDate > d.startDate ? `${d.endDate}T${d.end.slice(11, 16) || "17:00"}` : d.end ? `${d.startDate}T${d.end.slice(11, 16)}` : "";
  // An end that would now fall before the start is dropped; it's optional.
  return { ...d, allDay, start, end: end > start ? end : "" };
}

export function EventEditor({ initial, projects, onClose }: { initial: Draft; projects: CalendarProject[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [d, setD] = useState<Draft>(initial);
  const toast = useToast();
  const ask = useConfirm();
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((prev) => ({ ...prev, [k]: v }));
  const done = () => {
    qc.invalidateQueries({ queryKey: ["events"] });
    onClose();
  };

  const save = useMutation({
    mutationFn: () => {
      if (d.allDay && d.endDate < d.startDate) throw new Error("End date is before the start date.");
      if (!d.allDay && d.end && d.end < d.start) throw new Error("End time is before the start time.");
      return api.saveEvent(
        {
          id: d.id,
          title: d.title.trim(),
          notes: d.notes.trim() || null,
          all_day: d.allDay,
          starts_at: d.allDay ? allDayIso(d.startDate) : new Date(d.start).toISOString(),
          ends_at: d.allDay
            ? d.endDate > d.startDate ? allDayIso(addDays(d.endDate, 1)) : null
            : d.end ? new Date(d.end).toISOString() : null,
          client_visible: d.clientVisible,
        },
        d.projectIds,
      );
    },
    onSuccess: () => {
      toast(d.id ? "Event saved." : "Event added.");
      done();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.deleteEvent(d.id!),
    onSuccess: () => {
      toast("Event deleted.");
      done();
    },
  });


  function toggleProject(id: string) {
    set("projectIds", d.projectIds.includes(id) ? d.projectIds.filter((p) => p !== id) : [...d.projectIds, id]);
  }

  return (
    <Modal title={d.id ? "Edit event" : "New event"} onClose={onClose}>
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <label>
          Title
          <input required autoFocus={!d.id} value={d.title} onChange={(e) => set("title", e.target.value)} placeholder="e.g. Framing inspection" />
        </label>

        <fieldset>
          <legend>Which projects is this for?</legend>
          <div className="chips">
            {projects.map((p) => (
              <label key={p.id} className={`chip ${d.projectIds.includes(p.id) ? "on" : ""}`}>
                <input type="checkbox" checked={d.projectIds.includes(p.id)} onChange={() => toggleProject(p.id)} />
                <ProjectDot color={p.color} /> {p.name}
              </label>
            ))}
          </div>
          <span className="hint">
            {projects.length === 0 ? "No projects yet. " : ""}Clients on a chosen project see this event. Choose none for a company-only event.
          </span>
        </fieldset>

        <label className="check">
          <input type="checkbox" checked={d.allDay} onChange={(e) => setD((prev) => switchAllDay(prev, e.target.checked))} /> All day
        </label>
        {d.allDay ? (
          <div className="grid-2 tight">
            <label>
              Start date
              <input type="date" required value={d.startDate} onChange={(e) => setD({ ...d, startDate: e.target.value, endDate: d.endDate < e.target.value ? e.target.value : d.endDate })} />
            </label>
            <label>
              End date
              <input type="date" required value={d.endDate} min={d.startDate} onChange={(e) => set("endDate", e.target.value)} />
            </label>
          </div>
        ) : (
          <div className="grid-2 tight">
            <label>
              Starts
              <input type="datetime-local" required value={d.start} onChange={(e) => set("start", e.target.value)} />
            </label>
            <label>
              Ends (optional)
              <input type="datetime-local" value={d.end} min={d.start} onChange={(e) => set("end", e.target.value)} />
            </label>
          </div>
        )}


        <label>
          Notes {d.clientVisible && d.projectIds.length > 0 && <small className="muted">(clients can read these)</small>}
          <textarea rows={3} value={d.notes} onChange={(e) => set("notes", e.target.value)} />
        </label>

        <label className="check">
          <input type="checkbox" checked={d.clientVisible} onChange={(e) => set("clientVisible", e.target.checked)} /> Let clients see this event
        </label>
        {!d.clientVisible && <p className="muted small">Staff only: shown with a dashed outline on the calendar and hidden from every client.</p>}

        <div className="btn-row">
          <button className="btn primary" disabled={save.isPending}>
            {save.isPending ? "Saving…" : d.id ? "Save" : "Add event"}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          {d.id && (
            <button type="button" className="btn danger" disabled={remove.isPending} onClick={async () => (await ask({ text: initial.title ? `Delete "${initial.title}"?` : "Delete this event?", action: "Delete", danger: true })) && remove.mutate()}>
              Delete
            </button>
          )}
        </div>
        <ErrorNote error={save.error ?? remove.error} />
      </form>
    </Modal>
  );
}

export function MasterCalendar() {
  const qc = useQueryClient();
  const events = useEvents();
  const projects = useCalendarProjects();
  const projectMap = byId(projects.data);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [showInternal, setShowInternal] = useState(true);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [viewing, setViewing] = useState<CalEvent | null>(null);
  // Staff can view the calendar; only owners can change it.
  const { isOwner } = useAuth();
  const toast = useToast();
  // "Add to the calendar" on the home page lands here with a new event already open.
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (!params.has("new")) return;
    if (isOwner) setEditing(draftFrom(null));
    const rest = new URLSearchParams(params);
    rest.delete("new");
    setParams(rest, { replace: true });
  }, [params, setParams, isOwner]);

  const move = useMutation({
    // `ev` is the event with its new times already filled in (see onMove below).
    mutationFn: (ev: CalEvent) => api.moveEvent(ev.id, ev.starts_at, ev.ends_at, ev.all_day),
    // Say where it went: a slip of the mouse is otherwise easy to miss.
    onSuccess: (_, ev) => toast(`Moved "${ev.title}" to ${fmtEventWhen(ev)}.`),
    onError: (err) => toast(err instanceof Error ? err.message : String(err), "error"),
    // Reloading also puts the event back where it was if the move didn't save.
    onSettled: () => qc.invalidateQueries({ queryKey: ["events"] }),
  });

  const visible = (events.data ?? []).filter((e) => {
    if (!showInternal && !e.client_visible) return false;
    if (e.event_projects.length === 0) return !hidden.has("none");
    return e.event_projects.some((t) => !hidden.has(t.project_id));
  });

  const toggle = (id: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="page wide">
      <div className="title-row">
        <h1>Master calendar</h1>
        {isOwner && (
          <button className="btn primary" onClick={() => setEditing(draftFrom(null))}>
            <Icon name="plus" size={16} /> New event
          </button>
        )}
      </div>
      <p className="lead">
        {isOwner
          ? "Click a day to add an event, click an event to edit it, or drag it to reschedule. Dashed events are staff only."
          : "View only. Click an event for details."}
      </p>
      <div className="chips filter" role="group" aria-label="Projects shown on the calendar">
        {projects.data?.map((p) => (
          <button key={p.id} className={`chip toggle ${hidden.has(p.id) ? "" : "on"}`} aria-pressed={!hidden.has(p.id)} title={hidden.has(p.id) ? "Hidden: click to show" : "Shown: click to hide"} onClick={() => toggle(p.id)}>
            <ProjectDot color={p.color} /> {p.name}
          </button>
        ))}
        <button className={`chip toggle ${hidden.has("none") ? "" : "on"}`} aria-pressed={!hidden.has("none")} onClick={() => toggle("none")}>
          <ProjectDot color="#6b7280" /> Company (no project)
        </button>
        <label className="check inline">
          <input type="checkbox" checked={showInternal} onChange={(e) => setShowInternal(e.target.checked)} /> Show staff-only events
        </label>
        {hidden.size > 0 && (
          <button className="link-btn small" onClick={() => setHidden(new Set())}>
            Show all
          </button>
        )}
      </div>

      {/* An empty calendar says "nothing scheduled", so it's only shown once the events have loaded. */}
      {events.data ? (
        <ScheduleCalendar
          events={visible}
          projects={projectMap}
          editable={isOwner}
          showProjectNames
          onEventClick={(ev) => (isOwner ? setEditing(draftFrom(ev)) : setViewing(ev))}
          onDateClick={isOwner ? (date, allDay) => setEditing(draftFrom(null, date, allDay)) : undefined}
          onMove={(ev, start, end, allDay) =>
            move.mutate({
              ...ev,
              all_day: allDay,
              starts_at: allDay ? allDayIso(start.toLocaleDateString("en-CA")) : start.toISOString(),
              ends_at: end ? (allDay ? allDayIso(end.toLocaleDateString("en-CA")) : end.toISOString()) : null,
            })
          }
        />
      ) : events.isError ? (
        <LoadError what="the calendar" onRetry={() => events.refetch()} />
      ) : (
        <Loading rows={8} label="Loading the calendar…" />
      )}

      {editing && <EventEditor initial={editing} projects={projects.data ?? []} onClose={() => setEditing(null)} />}
      {viewing && (
        <Modal title={viewing.title} onClose={() => setViewing(null)}>
          <p>
            <strong>{fmtEventWhen(viewing)}</strong>
          </p>
          <p className="muted">
            {viewing.event_projects.map((t) => projectMap[t.project_id]?.name).filter(Boolean).join(", ") || "Not tagged to a project"}
            {!viewing.client_visible && " · staff only"}
          </p>
          {viewing.notes && <p className="pre">{viewing.notes}</p>}
        </Modal>
      )}
    </div>
  );
}

export { draftFrom };

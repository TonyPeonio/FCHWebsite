import { useState } from "react";
import type { CalEvent } from "../../lib/types";
import { ScheduleCalendar } from "../components/ScheduleCalendar";
import { LoadError, Loading, Modal, ProjectDot } from "../components/ui";
import { byId, fmtEventWhen, useEvents, useProjects } from "../hooks";
import { CalendarFeed } from "./Account";

export function Schedule() {
  const events = useEvents();
  const projects = useProjects();
  const projectMap = byId(projects.data);
  const [open, setOpen] = useState<CalEvent | null>(null);
  const multiple = (projects.data?.length ?? 0) > 1;
  const openProjects = open?.event_projects.map((t) => projectMap[t.project_id]?.name).filter(Boolean).join(", ");

  return (
    <div className="page">
      <h1>Project schedule</h1>
      <p className="lead">Tap an event for details. Dates can shift with weather, inspections, and material deliveries; we keep this up to date.</p>
      {multiple && (
        <p className="legend">
          {projects.data?.map((p) => (
            <span key={p.id}>
              <ProjectDot color={p.color} /> {p.name}
            </span>
          ))}
        </p>
      )}
      {/* The calendar waits for the events, so a slow or failed load never reads as "nothing scheduled". */}
      {events.data ? (
        <ScheduleCalendar events={events.data} projects={projectMap} showProjectNames={multiple} onEventClick={setOpen} />
      ) : events.isError ? (
        <LoadError what="your schedule" onRetry={() => events.refetch()} />
      ) : (
        <div className="card">
          <Loading rows={5} label="Loading your schedule…" />
        </div>
      )}
      <CalendarFeed compact />

      {open && (
        <Modal title={open.title} onClose={() => setOpen(null)}>
          <p>
            <strong>{fmtEventWhen(open)}</strong>
          </p>
          {/* With more than one project, say which one this is for. */}
          {multiple && openProjects && <p className="muted">{openProjects}</p>}
          {open.notes && <p className="pre">{open.notes}</p>}
        </Modal>
      )}
    </div>
  );
}

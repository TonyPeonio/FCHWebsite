import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../../auth";
import { PROJECT_STAGE_LABEL, projectStatusLabel, type CustomStatus, type Project, type ProjectStatus } from "../../../lib/types";
import { AssistantCard } from "../../components/AssistantCard";
import { SpaceUsed } from "../../components/SpaceUsed";
import { Empty, Icon, LoadError, Loading, Modal, ProjectDot, StatusBadge } from "../../components/ui";
import { handOver } from "../../quick";
import {
  byId,
  fmtDate,
  fmtEventWhen,
  projectColor,
  upcoming,
  useCustomStatuses,
  useEvents,
  useProjects,
  useQuotes,
  useSelections,
} from "../../hooks";

export function AdminHome() {
  const { profile } = useAuth();
  const events = useEvents();
  const projects = useProjects();
  const quotes = useQuotes();
  const selections = useSelections();
  const statuses = useCustomStatuses();
  const projectMap = byId(projects.data);

  const newQuotes = (quotes.data ?? []).filter((q) => q.status === "new");
  const toReview = (selections.data ?? []).filter((s) => s.status === "submitted");
  const waiting = (selections.data ?? []).filter((s) => s.status === "requested" || s.status === "revision_requested");
  const inStage = (stage: ProjectStatus) => (projects.data ?? []).filter((p) => p.status === stage);
  const overdue = waiting.filter((s) => s.due_date && s.due_date < new Date().toLocaleDateString("en-CA"));
  // Anything that couldn't load is said once at the top. Its numbers show a dash and its card says
  // it didn't load: a dropped connection must never read as "0 inquiries" or "nothing scheduled".
  const failed = [events, projects, quotes, selections].filter((q) => q.isError && !q.data);
  const count = (loaded: boolean, n: number) => (loaded ? n : "–");
  const [picking, setPicking] = useState<"photos" | "selection" | null>(null);

  return (
    <div className="page">
      <h1>Good {new Date().getHours() < 12 ? "morning" : new Date().getHours() < 17 ? "afternoon" : "evening"}{profile?.full_name ? `, ${profile.full_name.split(" ")[0]}` : ""}</h1>

      {failed.length > 0 && <LoadError what="everything on this page" onRetry={() => failed.forEach((q) => q.refetch())} />}

      {/* The everyday jobs, without going through Projects first. */}
      <div className="quick">
        <button type="button" className="quick-btn" onClick={() => setPicking("photos")}>
          <Icon name="photo" size={20} /> Add photos
        </button>
        <Link to="/admin/calendar?new=1" className="quick-btn">
          <Icon name="calendar" size={20} /> Add to the calendar
        </Link>
        <button type="button" className="quick-btn" onClick={() => setPicking("selection")}>
          <Icon name="choice" size={20} /> Ask a client to choose
        </button>
      </div>
      {picking && <PickProject what={picking} projects={projects.data} statuses={statuses.data} onClose={() => setPicking(null)} />}

      <AssistantCard projects={projects.data} events={events.data} />

      <div className="stats">
        <Link to="/admin/quotes" className={`stat${newQuotes.length ? " hot" : ""}`}>
          <strong>{count(!!quotes.data, newQuotes.length)}</strong> new {newQuotes.length === 1 ? "inquiry" : "inquiries"}
        </Link>
        <Link to="/admin/selections?show=review" className={`stat${toReview.length ? " hot" : ""}`}>
          <strong>{count(!!selections.data, toReview.length)}</strong> selection{toReview.length === 1 ? "" : "s"} to review
        </Link>
        <Link to="/admin/selections?show=waiting" className="stat">
          <strong>{count(!!selections.data, waiting.length)}</strong> waiting on clients{overdue.length > 0 && <em> · {overdue.length} overdue</em>}
        </Link>
        <Link to="/admin/projects?stage=planning" className="stat">
          <strong>{count(!!projects.data, inStage("planning").length)}</strong> in planning
        </Link>
        <Link to="/admin/projects?stage=active" className="stat">
          <strong>{count(!!projects.data, inStage("active").length)}</strong> under construction
        </Link>
      </div>

      <div className="grid-2">
        <section className="card">
          <div className="card-head">
            <h2>Next up</h2>
            <Link to="/admin/calendar">Calendar →</Link>
          </div>
          {!events.data ? (
            events.isError ? <NotLoaded /> : <Loading />
          ) : upcoming(events.data, 10).length ? (
            <ul className="rows">
              {upcoming(events.data, 10).map((e) => (
                <li key={e.id}>
                  <span>
                    <ProjectDot color={projectColor(e, projectMap)} /> {e.title}
                    <small className="muted"> {e.event_projects.map((t) => projectMap[t.project_id]?.name).join(", ")}</small>
                  </span>
                  <small>{fmtEventWhen(e)}</small>
                </li>
              ))}
            </ul>
          ) : (
            <Empty>
              Nothing scheduled. <Link to="/admin/calendar">Add an event on the calendar</Link>.
            </Empty>
          )}
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Selections needing attention</h2>
            <Link to="/admin/selections">Selections →</Link>
          </div>
          {!selections.data ? (
            selections.isError ? <NotLoaded /> : <Loading />
          ) : [...toReview, ...overdue].length ? (
            <ul className="rows">
              {[...toReview, ...overdue].map((s) => (
                <li key={s.id}>
                  <span>
                    <Link to={`/selections/${s.id}`}>{s.title}</Link>
                    <small className="muted"> {projectMap[s.project_id]?.name}</small>
                  </span>
                  <span>
                    {s.status !== "submitted" && s.due_date && <small className="overdue">Due {fmtDate(s.due_date)} </small>}
                    <StatusBadge status={s.status} />
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <Empty>All caught up: nothing to review and nothing overdue.</Empty>
          )}
        </section>

        <StageCard stage="active" projects={projects.data && inStage("active")} failed={projects.isError} statuses={statuses.data} />
        <StageCard stage="planning" projects={projects.data && inStage("planning")} failed={projects.isError} statuses={statuses.data} />

        <SpaceUsed />
      </div>
    </div>
  );
}

/**
 * "Which project?" for a quick action. For photos, tapping a project opens the phone's photo
 * picker straight away; the chosen photos are then waiting on that project's Photos & files tab.
 */
function PickProject({
  what,
  projects,
  statuses,
  onClose,
}: {
  what: "photos" | "selection";
  projects: Project[] | undefined;
  statuses: CustomStatus[] | undefined;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  // The jobs being worked on first; finished ones last.
  const order: ProjectStatus[] = ["active", "planning", "on_hold", "complete"];
  const groups = order.map((stage) => ({ stage, list: (projects ?? []).filter((p) => p.status === stage) })).filter((g) => g.list.length);
  return (
    <Modal title={what === "photos" ? "Add photos to which project?" : "Which project is it for?"} onClose={onClose} guardTyping={false}>
      {!projects ? (
        <Loading />
      ) : !groups.length ? (
        <Empty>
          No projects yet. <Link to="/admin/projects">Add one first</Link>.
        </Empty>
      ) : (
        <div className="pick-list">
          {groups.map((g) => (
            <div key={g.stage} className="pick-list">
              <h3>{g.stage === "planning" ? "In planning" : PROJECT_STAGE_LABEL[g.stage]}</h3>
              {g.list.map((p) =>
                what === "photos" ? (
                  <label key={p.id} className="pick-row">
                    <ProjectDot color={p.color} /> {p.name}
                    <small>{projectStatusLabel(p, statuses)}</small>
                    <input
                      type="file"
                      multiple
                      accept="image/*,.heic,.heif"
                      aria-label={`Choose photos for ${p.name}`}
                      onChange={(e) => {
                        const files = Array.from(e.target.files ?? []);
                        if (!files.length) return;
                        handOver(p.id, files);
                        navigate(`/admin/projects/${p.id}?tab=files`);
                      }}
                    />
                  </label>
                ) : (
                  <Link key={p.id} to={`/admin/projects/${p.id}?tab=selections&new=1`} className="pick-row">
                    <ProjectDot color={p.color} /> {p.name}
                    <small>{projectStatusLabel(p, statuses)}</small>
                  </Link>
                ),
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

/** Stands in for a card's list when it couldn't load; the "Try again" button is at the top of the page. */
function NotLoaded() {
  return <Empty>This didn't load. Use "Try again" at the top of the page.</Empty>;
}

/** The projects in one stage, each with its status (custom statuses like "Estimate pending" included).
 *  `projects` is undefined until the list has loaded. */
function StageCard({
  stage,
  projects,
  failed,
  statuses,
}: {
  stage: ProjectStatus;
  projects: Project[] | undefined;
  failed: boolean;
  statuses: CustomStatus[] | undefined;
}) {
  const title = stage === "planning" ? "In planning" : PROJECT_STAGE_LABEL[stage];
  return (
    <section className="card">
      <div className="card-head">
        <h2>{title}</h2>
        <Link to={`/admin/projects?stage=${stage}`}>Projects →</Link>
      </div>
      {!projects ? (
        failed ? <NotLoaded /> : <Loading />
      ) : projects.length ? (
        <ul className="rows">
          {projects.map((p) => (
            <li key={p.id}>
              <span>
                <ProjectDot color={p.color} /> <Link to={`/admin/projects/${p.id}`}>{p.name}</Link>
              </span>
              <span className="badge">{projectStatusLabel(p, statuses)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>No projects {stage === "planning" ? "in planning" : PROJECT_STAGE_LABEL[stage].toLowerCase()}.</Empty>
      )}
    </section>
  );
}

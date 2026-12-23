import { Link } from "react-router-dom";
import { useAuth } from "../../auth";
import { PROJECT_STAGE_LABEL, projectStatusLabel, type CustomStatus, type Project, type ProjectStatus } from "../../../lib/types";
import { SpaceUsed } from "../../components/SpaceUsed";
import { Empty, LoadError, Loading, ProjectDot, StatusBadge } from "../../components/ui";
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

  return (
    <div className="page">
      <h1>Good {new Date().getHours() < 12 ? "morning" : new Date().getHours() < 17 ? "afternoon" : "evening"}{profile?.full_name ? `, ${profile.full_name.split(" ")[0]}` : ""}</h1>

      {failed.length > 0 && <LoadError what="everything on this page" onRetry={() => failed.forEach((q) => q.refetch())} />}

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

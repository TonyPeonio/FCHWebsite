import { Link } from "react-router-dom";
import { byId, fmtDate, isPast, useProjects, useSelections } from "../hooks";
import { Empty, LoadError, Loading, StatusBadge } from "../components/ui";

export function Selections() {
  const selections = useSelections();
  const projects = useProjects();
  const projectMap = byId(projects.data);
  const rows = selections.data ?? [];
  const open = rows.filter((s) => s.status === "requested" || s.status === "revision_requested");
  const done = rows.filter((s) => !open.includes(s));

  const list = (items: typeof rows) => (
    <ul className="rows">
      {items.map((s) => (
        <li key={s.id}>
          <span>
            {/* row-link stretches the link over the whole row, so anywhere on it can be tapped. */}
            <Link to={`/selections/${s.id}`} className="row-link">
              <strong>{s.title}</strong>
            </Link>
            {(projects.data?.length ?? 0) > 1 && <small className="muted"> · {projectMap[s.project_id]?.name}</small>}
          </span>
          <span>
            {s.due_date &&
              s.status !== "approved" &&
              (isPast(s.due_date) && s.status !== "submitted" ? (
                <small className="overdue">Overdue · was due {fmtDate(s.due_date, { month: "short", day: "numeric" })} </small>
              ) : (
                <small>Due {fmtDate(s.due_date)} </small>
              ))}
            <StatusBadge status={s.status} />
          </span>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="page">
      <h1>Selections</h1>
      <p className="lead">
        When we need you to choose something, like tile, paint colors, or fixtures, it shows up here. Open it to pick an option, add notes, or upload photos of
        what you like.
      </p>
      <section className="card">
        <h2>Needs your choice</h2>
        {/* "All caught up" only once the list has really loaded; a failed load says so instead. */}
        {!selections.data ? (
          selections.isError ? (
            <LoadError what="your selections" onRetry={() => selections.refetch()} />
          ) : (
            <Loading />
          )
        ) : open.length ? (
          list(open)
        ) : (
          <Empty icon="check">You're all caught up. We'll email you when there's something new to choose.</Empty>
        )}
      </section>
      {done.length > 0 && (
        <section className="card">
          <h2>Submitted & approved</h2>
          {list(done)}
        </section>
      )}
    </div>
  );
}

// Things to try saying, written about her own projects and calendar so they read as real. The
// dashboard offers them as practice runs: the plan is shown, and nothing is changed.

/**
 * A handful of example requests. `projects` and `events` are what the portal has (either may be
 * missing or empty); the examples fall back to general ones.
 */
export function examplePrompts(
  projects: { name: string; status: string }[] = [],
  events: { title: string; starts_at: string }[] = [],
  now = new Date(),
): string[] {
  const project = projects.find((p) => p.status === "active") ?? projects.find((p) => p.status !== "complete") ?? projects[0];
  const next = events.filter((e) => new Date(e.starts_at) > now).sort((a, b) => a.starts_at.localeCompare(b.starts_at))[0];
  // "Window delivery" reads better mid-sentence as "the window delivery".
  const spoken = (title: string) => title.charAt(0).toLowerCase() + title.slice(1);
  const out = [project ? `Put a site meeting at ${project.name} on Friday at 9` : "Put a team meeting on Friday at 9"];
  if (next) out.push(`Move the ${spoken(next.title)} to Monday`);
  if (project) out.push(`Ask the ${project.name} clients to pick a front door color by Friday`, `Show me the ${project.name} photos`);
  out.push("What's waiting on me?");
  return out;
}

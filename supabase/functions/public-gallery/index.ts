// Public: the website's "Our Work" gallery. Only completed projects with a build type and city,
// and only photos the owner marked "Show on website". Project names are never sent: they're
// often the client's surname.
//   GET                  -> build types, each with its projects ({ id, label, cover })
//   GET ?project=<uuid>  -> that project's website photos ({ thumb, full, caption })
import { adminClient, corsHeaders, HttpError, serve } from "../_shared/util.ts";
import { presign } from "../_shared/r2.ts";

const CATEGORY_LABEL: Record<string, string> = {
  new_construction: "New construction homes",
  shop: "Shops",
  remodel: "Remodels",
  adu: "ADUs",
  multi_family: "Multi-family",
  commercial: "Commercial",
};
const URL_TTL_SECONDS = 60 * 60 * 24;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Kalama-January-2025": the city, then the month and year the project was completed. */
function projectLabel(city: string, completedOn: string | null): string {
  if (!completedOn) return city.trim();
  const [year, month] = completedOn.split("-"); // a plain date (YYYY-MM-DD), so no time-zone shifts
  return `${city.trim()}-${MONTHS[Number(month) - 1]}-${year}`;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ProjectRow {
  id: string;
  city: string;
  category: string;
  completed_on: string | null;
}
interface PhotoRow {
  project_id: string;
  storage_path: string;
  thumb_path: string | null;
  caption: string | null;
  created_at: string;
  /** Only photos brought in with the portal's Import photos page have this. */
  taken_at?: string | null;
}

function cached(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "public, max-age=60" },
  });
}

serve(async (req) => {
  if (req.method !== "GET") throw new HttpError(405, "Method not allowed");
  const db = adminClient();
  const projectParam = new URL(req.url).searchParams.get("project");
  if (projectParam !== null && !UUID.test(projectParam)) throw new HttpError(400, "Invalid project");

  let projectQuery = db
    .from("projects")
    .select("id, city, category, completed_on")
    .eq("status", "complete")
    .not("category", "is", null)
    .not("city", "is", null)
    .neq("city", "")
    .order("completed_on", { ascending: false, nullsFirst: false });
  if (projectParam) projectQuery = projectQuery.eq("id", projectParam);
  const { data: projects, error } = await projectQuery;
  if (error) throw error;

  const ids = (projects as ProjectRow[]).map((p) => p.id);
  // The database hands back at most 1,000 rows at a time, so keep asking until a page comes back short.
  const PAGE = 1000;
  const findPhotos = async (columns: string) => {
    const rows: unknown[] = [];
    for (let from = 0; ids.length; from += PAGE) {
      const { data, error } = await db
        .from("documents")
        .select(columns)
        .eq("show_on_website", true)
        .like("mime_type", "image/%")
        .in("project_id", ids)
        .order("created_at")
        .order("id")
        .range(from, from + PAGE - 1);
      if (error) return { data: null, error };
      rows.push(...data);
      if (data.length < PAGE) break;
    }
    return { data: rows, error: null };
  };
  let found = await findPhotos("project_id, storage_path, thumb_path, caption, created_at, taken_at");
  // A database that hasn't had the photo-import update yet has no taken_at: carry on without it.
  if (found.error) found = await findPhotos("project_id, storage_path, thumb_path, caption, created_at");
  if (found.error) throw found.error;
  // Photos uploaded one by one come first, in the order they were added, as always. Imported
  // photos all arrive at once, so they follow by the day they were taken, newest (the finished
  // job) first.
  const photos = (found.data as unknown as PhotoRow[]).sort((a, b) => {
    if (!a.taken_at || !b.taken_at) return a.taken_at ? 1 : b.taken_at ? -1 : 0;
    return b.taken_at.localeCompare(a.taken_at);
  });

  const sign = async (paths: string[]) => {
    const unique = [...new Set(paths)];
    return Object.fromEntries(await Promise.all(unique.map(async (p) => [p, await presign("project-files", p, "GET", URL_TTL_SECONDS)])));
  };

  if (projectParam) {
    const mine = photos.filter((p) => p.project_id === projectParam);
    if (!projects?.length || !mine.length) throw new HttpError(404, "Project not found");
    const urls = await sign(mine.flatMap((p) => [p.storage_path, p.thumb_path ?? p.storage_path]));
    return cached({
      photos: mine.map((p) => ({
        full: urls[p.storage_path],
        thumb: urls[p.thumb_path ?? p.storage_path],
        caption: p.caption ?? "",
      })),
    });
  }

  // Cover = first website photo of each project; projects without one are left out.
  const covers = new Map<string, string>();
  for (const p of photos) if (!covers.has(p.project_id)) covers.set(p.project_id, p.thumb_path ?? p.storage_path);
  const urls = await sign([...covers.values()]);

  const categories = Object.entries(CATEGORY_LABEL)
    .map(([key, label]) => ({
      key,
      label,
      projects: (projects as ProjectRow[])
        .filter((p) => p.category === key && covers.has(p.id))
        .map((p) => ({
          id: p.id,
          label: projectLabel(p.city, p.completed_on),
          cover: urls[covers.get(p.id)!],
        })),
    }))
    .filter((c) => c.projects.length > 0);

  return cached({ categories });
});

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import * as api from "../lib/api";
import type { CalEvent, CalendarProject } from "../lib/types";

export const useProjects = () => useQuery({ queryKey: ["projects"], queryFn: api.fetchProjects });
export const useCustomStatuses = () => useQuery({ queryKey: ["project-statuses"], queryFn: api.fetchCustomStatuses });
export const useSiteContent = () => useQuery({ queryKey: ["site-content"], queryFn: api.fetchSiteContent });
export const useCalendarProjects = () => useQuery({ queryKey: ["projects", "calendar"], queryFn: api.fetchCalendarProjects });
export const useEvents = () => useQuery({ queryKey: ["events"], queryFn: api.fetchEvents });
export const useSelections = (projectId?: string, enabled = true) =>
  useQuery({ queryKey: ["selections", projectId ?? "all"], queryFn: () => api.fetchSelections(projectId), enabled });
export const useDocuments = (filter: { projectId?: string; selectionId?: string } = {}) =>
  useQuery({ queryKey: ["documents", filter], queryFn: () => api.fetchDocuments(filter) });
export const usePeople = () => useQuery({ queryKey: ["people"], queryFn: api.fetchPeople });
/** Whether to offer the voice assistant: owner only, and only once it has been set up. Asked once. */
export const useAssistantReady = (isOwner: boolean) =>
  useQuery({ queryKey: ["assistant-ready"], queryFn: api.assistantReady, enabled: isOwner, staleTime: Infinity, gcTime: Infinity, retry: false });
export const useQuotes = (enabled = true) => useQuery({ queryKey: ["quotes"], queryFn: api.fetchQuotes, enabled });

/** Signed URLs for a list of storage paths, refreshed before they expire. */
export const useSignedUrls = (bucket: "project-files" | "quote-uploads", paths: string[]) =>
  useQuery({
    queryKey: ["signed", bucket, [...paths].sort()],
    queryFn: () => api.signedUrls(bucket, paths),
    enabled: paths.length > 0,
    staleTime: 45 * 60_000,
    // The links last an hour. A page left open (a photo list on a job-site tablet, say) gets new
    // ones before then, rather than photos that stop loading until the page is reopened.
    refetchInterval: 45 * 60_000,
    // Adding or deleting one file asks for a fresh set of links; keep showing the ones already
    // issued meanwhile, so every thumbnail doesn't blank and reload.
    placeholderData: keepPreviousData,
  });

export function byId<T extends { id: string }>(rows: T[] | undefined): Record<string, T> {
  return Object.fromEntries((rows ?? []).map((r) => [r.id, r]));
}

// ---------------------------------------------------------------- dates
// All-day events are stored as midnight UTC on that date, so read them back by their UTC date
// (otherwise Pacific time would shift them to the previous day).
export const allDayDate = (iso: string) => iso.slice(0, 10);
export const allDayIso = (date: string) => `${date}T00:00:00Z`;

export function fmtDate(value: string | null | undefined, opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" }) {
  if (!value) return "";
  const d = value.length === 10 ? new Date(`${value}T12:00:00`) : new Date(value);
  return d.toLocaleDateString(undefined, opts);
}

export function fmtEventWhen(ev: CalEvent) {
  if (ev.all_day) {
    const start = fmtDate(allDayDate(ev.starts_at), { weekday: "short", month: "short", day: "numeric" });
    if (!ev.ends_at) return start;
    const lastDay = new Date(new Date(ev.ends_at).getTime() - 864e5).toISOString().slice(0, 10);
    return lastDay === allDayDate(ev.starts_at)
      ? start
      : `${start} – ${fmtDate(lastDay, { weekday: "short", month: "short", day: "numeric" })}`;
  }
  const s = new Date(ev.starts_at);
  const day = s.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  const time = s.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  // An event that ends later the same day shows when it's over too: "Thu, Dec 24, 8:00 AM – 9:30 AM".
  const e = ev.ends_at ? new Date(ev.ends_at) : null;
  if (e && e > s && e.toDateString() === s.toDateString()) {
    return `${day}, ${time} – ${e.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
  }
  return `${day}, ${time}`;
}

/** Upcoming events (including ones in progress today), soonest first. */
export function upcoming(events: CalEvent[] | undefined, limit = 5) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = today.toLocaleDateString("en-CA"); // YYYY-MM-DD in local time
  return (events ?? [])
    .filter((e) => {
      if (!e.all_day) return new Date(e.ends_at ?? e.starts_at) >= today;
      // All-day end dates are exclusive, so the last day is the day before ends_at.
      const lastDay = e.ends_at ? new Date(new Date(e.ends_at).getTime() - 864e5).toISOString().slice(0, 10) : allDayDate(e.starts_at);
      return lastDay >= todayStr;
    })
    .slice(0, limit);
}

export function projectColor(ev: CalEvent, projects: Record<string, CalendarProject>) {
  const first = ev.event_projects[0];
  // The grey for "no project" is dark enough for white text to be read on it.
  return first ? projects[first.project_id]?.color ?? "#778899" : "#6b7280";
}

/** How bright a colour like "#d4a017" is, from 0 (black) to 1 (white), the way contrast rules measure it. */
function luminance(hex: string) {
  const h = hex.trim().replace(/^#/, "");
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
  if (!/^[0-9a-f]{6}$/i.test(full)) return 0; // not a colour we can read: treat as dark, so text stays white
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const DARK_TEXT = "#1c2026";

/** The text colour that's easier to read on a background colour: white, or near-black on light colours like gold. */
export function textOn(background: string) {
  const bg = luminance(background);
  const withWhite = 1.05 / (bg + 0.05);
  const withDark = (bg + 0.05) / (luminance(DARK_TEXT) + 0.05);
  return withDark > withWhite ? DARK_TEXT : "#ffffff";
}

export function formatBytes(n: number | null) {
  if (!n) return "";
  if (n < 1000 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Whether a date-only value (YYYY-MM-DD) is before today. */
export const isPast = (date: string | null | undefined) => !!date && date < new Date().toLocaleDateString("en-CA");

/** "today", "tomorrow", "in 5 days", "3 days ago": how far off a date-only value is. */
export function relativeDay(date: string) {
  const today = new Date(`${new Date().toLocaleDateString("en-CA")}T12:00:00`);
  const days = Math.round((new Date(`${date}T12:00:00`).getTime() - today.getTime()) / 864e5);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

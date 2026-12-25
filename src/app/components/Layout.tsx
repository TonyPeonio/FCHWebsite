import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { useAuth } from "../auth";
import { useAssistantReady, useQuotes, useSelections } from "../hooks";
import { isOver, useCurrentImport } from "../importRun";
import { WAKE_PHRASE } from "../assistant/wake";
import { assistantPanel, useAssistantSettings } from "../assistant/settings";
import { Assistant } from "./Assistant";
import { ConfirmProvider, Icon, ToastProvider, type IconName } from "./basics";

const clientNav = [
  { to: "/", label: "Overview", end: true },
  { to: "/schedule", label: "Schedule" },
  { to: "/selections", label: "Selections" },
  { to: "/files", label: "Photos & Files" },
];

const staffNav = [
  { to: "/admin", label: "Overview", end: true },
  { to: "/admin/calendar", label: "Calendar" },
  { to: "/admin/projects", label: "Projects" },
  { to: "/admin/selections", label: "Selections" },
  { to: "/admin/quotes", label: "Inquiries" },
  { to: "/admin/people", label: "People" },
  { to: "/admin/website", label: "Website" },
];

/**
 * On a phone the main pages sit along the bottom of the screen, one tap away, instead of behind a
 * menu button. Clients have few enough pages that they all fit; the owner gets the four used most,
 * and "More" for the rest.
 */
type TabLink = { to: string; label: string; icon: IconName; end?: boolean };
const clientTabs: TabLink[] = [
  { to: "/", label: "Overview", icon: "home", end: true },
  { to: "/schedule", label: "Schedule", icon: "calendar" },
  { to: "/selections", label: "Selections", icon: "choice" },
  { to: "/files", label: "Photos", icon: "photo" },
  { to: "/account", label: "Account", icon: "person" },
];
const ownerTabs: TabLink[] = [
  { to: "/admin", label: "Overview", icon: "home", end: true },
  { to: "/admin/calendar", label: "Calendar", icon: "calendar" },
  { to: "/admin/projects", label: "Projects", icon: "folder" },
  { to: "/admin/selections", label: "Selections", icon: "choice" },
];

/** Page names for the browser tab, by the start of the address (longest match wins). */
const TITLES: [string, string][] = [
  ["/admin/calendar", "Calendar"],
  ["/admin/projects", "Projects"],
  ["/admin/import", "Import photos"],
  ["/admin/selections", "Selections"],
  ["/admin/quotes", "Inquiries"],
  ["/admin/people", "People"],
  ["/admin/website", "Website"],
  ["/admin", "Overview"],
  ["/schedule", "Schedule"],
  ["/selections", "Selections"],
  ["/files", "Photos & Files"],
  ["/account", "Your account"],
  ["/", "Overview"],
];

/** How many things are waiting on the signed-in person, shown as a count beside the menu item. */
function useNavCounts(isOwner: boolean, isStaff: boolean): Record<string, number> {
  // Staff see only the calendar, so there's nothing to count (or allowed to load) for them.
  const selections = useSelections(undefined, isOwner || !isStaff);
  const quotes = useQuotes(isOwner);
  const rows = selections.data ?? [];
  if (isOwner) {
    return {
      "/admin/selections": rows.filter((s) => s.status === "submitted").length,
      "/admin/quotes": (quotes.data ?? []).filter((q) => q.status === "new").length,
    };
  }
  if (isStaff) return {};
  return { "/selections": rows.filter((s) => s.status === "requested" || s.status === "revision_requested").length };
}

export function Layout({ children }: { children: ReactNode }) {
  const { isStaff, isOwner, profile, signOut } = useAuth();
  const [open, setOpen] = useState(false);
  const { pathname } = useLocation();
  const importing = useCurrentImport();
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  // Staff (not owners) get only the master calendar.
  const nav = isOwner ? staffNav : isStaff ? staffNav.filter((n) => n.to === "/admin/calendar") : clientNav;
  const counts = useNavCounts(isOwner, isStaff);
  const waiting = Object.values(counts).reduce((sum, n) => sum + n, 0);
  // Office staff have one page (the calendar), so there's nothing to put in a tab bar.
  const tabs = isOwner ? ownerTabs : isStaff ? [] : clientTabs;
  const inTabs = (to: string) => tabs.some((t) => t.to === to);
  // Things waiting on pages that are only under "More".
  const waitingUnderMore = nav.reduce((sum, n) => sum + (inTabs(n.to) ? 0 : counts[n.to] ?? 0), 0);
  const moreButton = useRef<HTMLButtonElement>(null);
  // The voice assistant: there once it has been given a key (see the README) and the owner has
  // turned it on for this device, which she does from her home page.
  const assistantSettings = useAssistantSettings();
  const canAsk = useAssistantReady(isOwner).data === true && isOwner && assistantSettings.on;
  const live = assistantSettings.handsFree;
  const askTitle = live ? `Listening for “${WAKE_PHRASE}”. Or tap to ask now.` : "Say or type what you need done";
  const ask = () => {
    setOpen(false);
    assistantPanel.open();
  };

  // Esc closes the phone menu and hands focus back to its button.
  const menuButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      // Whichever button is on screen: "Menu" at the top, or "More" in the phone's tab bar.
      (menuButton.current?.offsetParent ? menuButton.current : moreButton.current)?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  // On each new page: name the browser tab, close the phone menu, and move keyboard and
  // screen-reader focus to the page so it's announced (not on first load, which would steal focus).
  useEffect(() => {
    const title = TITLES.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`) || prefix === "/")?.[1];
    document.title = `${title ?? "Client Portal"} | First Choice Homes`;
    setOpen(false);
    if (first.current) first.current = false;
    else {
      main.current?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }, [pathname]);

  return (
    <ToastProvider>
      <ConfirmProvider>
      <div className={`shell${tabs.length ? " has-tabbar" : ""}`}>
        <a href="#main" className="skip-link" onClick={(e) => (e.preventDefault(), main.current?.focus())}>
          Skip to content
        </a>
        <header className={`topbar${nav.length > 5 ? " many" : ""}`}>
          <a href={import.meta.env.BASE_URL} className="brand" title="Back to the website">
            <img src={`${import.meta.env.BASE_URL}images/logo-clear.png`} width={410} height={156} alt="First Choice Homes: back to the website" />
          </a>
          {canAsk && (
            <button type="button" className={`ask-btn${live ? " live" : ""}`} onClick={ask} title={askTitle}>
              {live && <span className="live-dot" aria-hidden="true" />}
              <Icon name="mic" size={18} />
              <span>Ask</span>
            </button>
          )}
          <button className="menu-btn" ref={menuButton} aria-expanded={open} aria-controls="portal-nav" onClick={() => setOpen(!open)}>
            <Icon name={open ? "close" : "menu"} size={22} />
            <span>Menu</span>
            {/* On a phone the menu is closed, so the count of things waiting shows on its button too. */}
            {waiting > 0 && !open && (
              <>
                <span className="nav-count" aria-hidden="true">
                  {waiting}
                </span>
                <span className="sr-only">, {waiting} waiting</span>
              </>
            )}
          </button>
          <nav id="portal-nav" className={open ? "open" : ""} aria-label="Portal">
            {nav.map((n) => (
              <NavLink key={n.to} to={n.to} end={n.end} className={({ isActive }) => `${isActive ? "active" : ""}${inTabs(n.to) ? " in-tabbar" : ""}`}>
                {n.label}
                {counts[n.to] > 0 && (
                  <>
                    <span className="nav-count" aria-hidden="true">
                      {counts[n.to]}
                    </span>
                    <span className="sr-only">, {counts[n.to]} waiting</span>
                  </>
                )}
              </NavLink>
            ))}
            <NavLink to="/account" className="nav-account" title="Your account">
              <span className="sr-only">Your account: </span>
              {profile?.full_name || "Account"}
            </NavLink>
            <button className="link-btn" onClick={signOut}>
              Sign out
            </button>
          </nav>
        </header>
        <main className="content" id="main" tabIndex={-1} ref={main}>
          {/* A photo import carries on while other pages are open; this is the way back to it. */}
          {importing && !isOver(importing.progress) && pathname !== "/admin/import" && (
            <Link to="/admin/import" className="import-pill">
              <Icon name="upload" size={15} /> Importing photos: {(importing.progress.done + importing.progress.sent + importing.progress.failed.length).toLocaleString()} of {importing.progress.total.toLocaleString()}
            </Link>
          )}
          {children}
        </main>
        {tabs.length > 0 && (
          <nav className="tabbar" aria-label="Main pages">
            {tabs.map((t, i) => (
              <NavLink key={t.to} to={t.to} end={t.end} style={{ order: i < 2 ? 0 : 2 }}>
                <Icon name={t.icon} size={22} />
                <span>{t.label}</span>
                {counts[t.to] > 0 && (
                  <>
                    <span className="nav-count" aria-hidden="true">
                      {counts[t.to]}
                    </span>
                    <span className="sr-only">, {counts[t.to]} waiting</span>
                  </>
                )}
              </NavLink>
            ))}
            {/* In the middle of the bar, under the thumb. */}
            {canAsk && (
              <button type="button" className={`ask-tab${live ? " live" : ""}`} style={{ order: 1 }} onClick={ask} title={askTitle}>
                <span className="ask-dot">
                  <Icon name="mic" size={22} />
                </span>
                <span>Ask</span>
              </button>
            )}
            {isOwner && (
              <button type="button" style={{ order: 3 }} ref={moreButton} aria-expanded={open} aria-controls="portal-nav" onClick={() => setOpen(!open)}>
                <Icon name={open ? "close" : "menu"} size={22} />
                <span>More</span>
                {waitingUnderMore > 0 && !open && (
                  <>
                    <span className="nav-count" aria-hidden="true">
                      {waitingUnderMore}
                    </span>
                    <span className="sr-only">, {waitingUnderMore} waiting</span>
                  </>
                )}
              </button>
            )}
          </nav>
        )}
        {canAsk && <Assistant />}
      </div>
      </ConfirmProvider>
    </ToastProvider>
  );
}

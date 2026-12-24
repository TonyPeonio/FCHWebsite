import "./styles.css";
import { call, configured, formReady, spamCheckKey, uploadFile } from "./backend.js";
import { fastJpeg } from "../lib/images";
import { DEFAULT_SITE_CONTENT, mapHref, telHref, withDefaults } from "../lib/siteContent";

// How visitors reach the office; updated from the portal's Website page once it loads.
const contact = { email: DEFAULT_SITE_CONTENT.email, phone: DEFAULT_SITE_CONTENT.phone };

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;


// Home-page content the owner edits in the portal (Website page). index.html already shows the
// defaults, so if this can't load, the page simply keeps them.
(async function siteContent() {
  if (!configured) return;
  let data;
  try {
    data = await call("site-content");
  } catch {
    return;
  }
  const c = withDefaults(data.content);
  document.querySelectorAll("[data-edit]").forEach((el) => {
    const value = c[el.dataset.edit];
    if (typeof value === "string") el.textContent = value;
  });
  showHours(c.hours);
  document.querySelectorAll("[data-edit-phone]").forEach((a) => {
    a.textContent = c.phone;
    a.href = telHref(c.phone);
  });
  // "Call (360) …" buttons: the link around the number, and the number inside it.
  document.querySelectorAll("[data-phone-link]").forEach((a) => (a.href = telHref(c.phone)));
  document.querySelectorAll("[data-phone-text]").forEach((el) => (el.textContent = c.phone));
  document.querySelectorAll("[data-edit-email]").forEach((a) => {
    a.textContent = c.email;
    a.href = `mailto:${c.email}`;
  });
  document.querySelectorAll("[data-edit-address]").forEach((a) => {
    // The map opens in a new tab; screen readers are told so, as in index.html.
    a.replaceChildren(c.address, el("span", "sr-only", " (opens in a new tab)"));
    a.href = mapHref(c.address);
  });
  renderReviews(c.reviews);
  renderFaq(c.faq);
  // Each spot crops photos to its own shape, so any replacement fits.
  document.querySelectorAll("[data-photo]").forEach((img) => {
    const url = data.photoUrls?.[img.dataset.photo];
    if (!url) return;
    // The smaller copies listed in srcset are of the original photo only.
    img.removeAttribute("srcset");
    img.removeAttribute("sizes");
    img.src = url;
    // The description written for the original photo would be wrong for this one.
    img.alt = "";
    // The framing tuned for the photo the site came with doesn't suit a replacement.
    img.classList.remove("is-original");
  });
  contact.email = c.email;
  contact.phone = c.phone;
})();

// Footer year
document.getElementById("year").textContent = new Date().getFullYear();

// The header: a shadow once the page has scrolled, and on phones a button that opens the menu.
(function header() {
  const header = document.querySelector(".site-header");
  const nav = document.getElementById("site-nav");
  const button = header.querySelector(".menu-btn");
  const onScroll = () => header.classList.toggle("scrolled", window.scrollY > 8);
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  const setOpen = (open) => {
    nav.classList.toggle("open", open);
    button.setAttribute("aria-expanded", String(open));
  };
  button.addEventListener("click", () => setOpen(!nav.classList.contains("open")));
  // Picking a link, pressing Esc, or tapping elsewhere closes it.
  nav.addEventListener("click", (e) => e.target.closest("a") && setOpen(false));
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !nav.classList.contains("open")) return;
    setOpen(false);
    button.focus();
  });
  document.addEventListener("click", (e) => header.contains(e.target) || setOpen(false));
  // Tabbing on past the last link closes it too, so it isn't left covering the page.
  header.addEventListener("focusout", (e) => e.relatedTarget && !header.contains(e.relatedTarget) && setOpen(false));
})();

// The section links: mark the one being read, and move keyboard focus with the jump so the next
// Tab press carries on from that section rather than from the top of the page.
(function sectionNav() {
  const links = [...document.querySelectorAll(".site-nav a[href^='#']")];
  const byId = new Map(links.map((a) => [a.hash.slice(1), a]));
  document.addEventListener("click", (e) => {
    const link = e.target.closest?.("a[href^='#']");
    const target = link && document.getElementById(link.hash.slice(1));
    if (!target) return;
    e.preventDefault();
    target.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
    history.replaceState(null, "", link.hash);
  });
  if (!("IntersectionObserver" in window)) return;
  const seen = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        links.forEach((a) => a.removeAttribute("aria-current"));
        byId.get(entry.target.id)?.setAttribute("aria-current", "true");
      }
    },
    { rootMargin: "-45% 0px -50% 0px" },
  );
  byId.forEach((_, id) => {
    const section = document.getElementById(id);
    if (section) seen.observe(section);
  });
})();

// Sections ease in as they scroll into view (skipped for people who've asked for less motion).
const reveal = (function () {
  if (reducedMotion || !("IntersectionObserver" in window)) return () => {};
  const seen = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("in");
        seen.unobserve(entry.target);
      }
    },
    { rootMargin: "0px 0px -8% 0px" },
  );
  return (nodes) =>
    nodes.forEach((node) => {
      // Anything already on screen stays put; only what's still below eases in.
      if (node.getBoundingClientRect().top < window.innerHeight) return;
      node.classList.add("reveal");
      seen.observe(node);
    });
})();
reveal(document.querySelectorAll(".split > *, .section-head, .review, .portal-card, .faq-list, .quote-form, .contact-info"));

// ---- Hours -------------------------------------------------------------------------------
// The office sees people by appointment, so the page says so in one line. That holds for as long
// as the saved hours have no set times in them: every day reads the same ("By Appointment Only"),
// give or take days marked "Closed". If the owner ever saves real hours for a day, the
// day-by-day table shows instead, with today in bold and an "Open now" badge.
const clockTimes = (() => {
  const time = "(\\d{1,2})(?::(\\d{2}))?\\s*([ap])\\.?m\\.?";
  return new RegExp(`^${time}\\s*(?:[–—-]|to)\\s*${time}$`, "i");
})();

// The office's day and time (Pacific), whatever the visitor's own clock says.
function officeNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  // Rows in the hours table run Monday to Sunday.
  return { row: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday), minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

function showHours(hours) {
  const note = document.querySelector(".hours-note");
  const table = document.querySelector("table.hours");
  const days = hours.map((h) => String(h).trim());
  const notClosed = days.filter((h) => !/^closed$/i.test(h));
  const oneLine = notClosed.length > 0 && !days.some((h) => /\d/.test(h)) && notClosed.every((h) => h.toLowerCase() === notClosed[0].toLowerCase());
  note.hidden = !oneLine;
  table.hidden = oneLine;
  if (oneLine) {
    note.textContent = notClosed[0];
    showOpenNow();
    return;
  }
  table.querySelectorAll("td").forEach((td, i) => (td.textContent = days[i] ?? ""));
  // Today's row in bold.
  table.querySelectorAll("tr").forEach((tr, i) => {
    const today = i === officeNow().row;
    tr.classList.toggle("today", today);
    tr.querySelector("th .sr-only")?.remove();
    if (today) tr.querySelector("th").append(el("span", "sr-only", " (today)"));
  });
  showOpenNow();
}

// "Open now" / "Closed now" beside the hours, when the table is showing and today's hours read
// like "09:00 am – 05:00 pm" (or "Closed"). Anything else shows no badge.
function showOpenNow() {
  const badge = document.querySelector(".open-now");
  const table = document.querySelector("table.hours");
  const { row, minutes } = officeNow();
  const today = table.hidden ? "" : (table.querySelectorAll("td")[row]?.textContent.trim() ?? "");
  const range = today.match(clockTimes);
  const at = (h, m, half) => ((Number(h) % 12) + (half.toLowerCase() === "p" ? 12 : 0)) * 60 + Number(m ?? 0);
  let open = null;
  if (/^closed$/i.test(today)) open = false;
  else if (range) {
    const [from, to] = [at(range[1], range[2], range[3]), at(range[4], range[5], range[6])];
    // Hours that run past midnight ("10 pm – 2 am") are too easy to get wrong, so they show no badge.
    if (to > from) open = minutes >= from && minutes < to;
  }
  badge.hidden = open === null;
  badge.textContent = open ? "Open now" : "Closed now";
  badge.classList.toggle("shut", open === false);
}
// Keep it right when the page is left open past opening or closing time.
setInterval(showOpenNow, 60_000);
document.addEventListener("visibilitychange", () => document.hidden || showOpenNow());

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** One of the line drawings defined at the top of index.html, e.g. icon("star"). */
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function renderReviews(reviews) {
  const section = document.querySelector(".reviews");
  section.hidden = reviews.length === 0;
  document.querySelectorAll("[data-nav='reviews']").forEach((a) => (a.hidden = reviews.length === 0));
  section.querySelector(".review-grid").replaceChildren(
    ...reviews.map((r) => {
      const card = el("figure", "review");
      const stars = el("div", "stars");
      stars.setAttribute("role", "img");
      stars.setAttribute("aria-label", `${r.stars} out of 5 stars`);
      stars.append(...Array.from({ length: r.stars }, () => icon("star")));
      card.append(stars);
      if (r.title) card.append(el("h3", "", r.title));
      const quote = el("blockquote");
      quote.append(el("p", "", r.text));
      const who = el("figcaption");
      const avatar = el("span", "avatar", r.name.charAt(0).toUpperCase());
      avatar.setAttribute("aria-hidden", "true");
      who.append(avatar, el("span", "review-name", r.name));
      if (r.date) who.append(el("span", "review-date", r.date));
      card.append(quote, who);
      return card;
    }),
  );
}

function renderFaq(faq) {
  document.querySelector(".faq-list").replaceChildren(
    ...faq.map((f) => {
      const item = el("details");
      item.append(el("summary", "", f.question), el("p", "", f.answer));
      return item;
    }),
  );
}

// Lightbox: openLightbox(photos, index) with photos = [{ full, caption }]. Arrow keys, the side
// buttons, or a swipe move between photos; Esc, the ×, or a click outside the photo closes it.
const openLightbox = (function lightbox() {
  const dialog = document.getElementById("lightbox");
  const img = dialog.querySelector("img");
  const caption = dialog.querySelector("figcaption");
  const count = dialog.querySelector(".lb-count");
  const arrows = dialog.querySelectorAll(".lb-prev, .lb-next");
  let photos = [];
  let current = 0;
  let opener = null;

  function show(i) {
    current = (i + photos.length) % photos.length;
    dialog.classList.add("loading");
    img.src = photos[current].full;
    img.alt = photos[current].caption || "Project photo";
    caption.textContent = photos[current].caption;
    count.textContent = `${current + 1} of ${photos.length}`;
    // Fetch the next one now so moving on feels instant.
    if (photos.length > 1) new Image().src = photos[(current + 1) % photos.length].full;
  }
  img.addEventListener("load", () => dialog.classList.remove("loading"));
  img.addEventListener("error", () => dialog.classList.remove("loading"));

  dialog.querySelector(".lb-close").addEventListener("click", () => dialog.close());
  dialog.querySelector(".lb-prev").addEventListener("click", () => show(current - 1));
  dialog.querySelector(".lb-next").addEventListener("click", () => show(current + 1));
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog || e.target.tagName === "FIGURE") dialog.close();
  });
  dialog.addEventListener("keydown", (e) => {
    if (photos.length < 2) return;
    if (e.key === "ArrowLeft") show(current - 1);
    if (e.key === "ArrowRight") show(current + 1);
  });
  let touchX = null;
  dialog.addEventListener("touchstart", (e) => (touchX = e.touches[0].clientX), { passive: true });
  dialog.addEventListener("touchend", (e) => {
    const dx = e.changedTouches[0].clientX - (touchX ?? e.changedTouches[0].clientX);
    if (Math.abs(dx) > 60 && photos.length > 1) show(current + (dx < 0 ? 1 : -1));
    touchX = null;
  });
  dialog.addEventListener("close", () => {
    document.documentElement.classList.remove("no-scroll");
    opener?.focus();
  });
  return (list, i) => {
    photos = list;
    opener = document.activeElement;
    arrows.forEach((b) => (b.hidden = list.length < 2));
    show(i);
    document.documentElement.classList.add("no-scroll");
    dialog.showModal();
  };
})();

// Our Work: pick a type of build, then a project (its city and when it was finished), then see its photos.
// Everything comes from the portal via the public-gallery function. The section, and the links to
// it in the header, top of the page, and footer, are on the page from the start so nothing shifts
// when the photos arrive; they are taken away only if there turns out to be nothing to show.
(async function ourWork() {
  const section = document.getElementById("our-work");
  const hide = () => {
    section.hidden = true;
    document.querySelectorAll("[data-nav='our-work']").forEach((a) => (a.hidden = true));
  };
  if (!configured) return hide();
  // Whether the visitor has started moving around the page themselves (see the end of this function).
  let moved = false;
  for (const type of ["wheel", "touchstart", "keydown", "pointerdown"]) window.addEventListener(type, () => (moved = true), { once: true, passive: true });
  let categories;
  try {
    ({ categories } = await call("public-gallery"));
  } catch {
    return hide();
  }
  if (!categories?.length) return hide();

  const typesEl = section.querySelector(".work-types");
  const projectsEl = section.querySelector(".work-projects");
  const title = section.querySelector(".work-title");
  const status = section.querySelector(".work-status");
  const retry = section.querySelector(".work-retry");
  const grid = section.querySelector(".gallery");
  const photoCache = new Map();
  let showing = null;

  function button(className, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = className;
    b.addEventListener("click", onClick);
    return b;
  }
  const mark = (container, active) =>
    container.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === active)));

  // Projects arrive labelled "Kalama-January-2025": the city, then the month and year it was finished.
  const named = (project) => {
    const [, city, month, year] = project.label.match(/^(.*)-([A-Za-z]+)-(\d{4})$/) ?? [];
    return city ? { city, when: `${month} ${year}`, full: `${city}, ${month} ${year}` } : { city: project.label, when: "", full: project.label };
  };

  async function showProject(project, btn, scroll = true) {
    showing = project.id;
    mark(projectsEl, btn);
    const name = named(project).full;
    title.hidden = false;
    title.textContent = name;
    retry.hidden = true;
    grid.classList.remove("lead", "few");
    grid.replaceChildren();
    if (!photoCache.has(project.id)) {
      status.textContent = "Loading photos…";
      // A few grey tiles hold the space so the page doesn't jump when the photos arrive.
      grid.replaceChildren(...Array.from({ length: 4 }, () => el("div", "gallery-ph")));
      try {
        photoCache.set(project.id, (await call(`public-gallery?project=${project.id}`)).photos);
      } catch {
        if (showing !== project.id) return;
        grid.replaceChildren();
        status.textContent = "Couldn't load these photos.";
        // A button to ask for them again: with only one project there is no other button to press.
        retry.hidden = false;
        retry.onclick = () => {
          // The button is about to disappear, so keyboard focus moves to the project's name first.
          title.focus({ preventScroll: true });
          showProject(project, btn, false);
        };
        return;
      }
    }
    // Someone quick may have picked another project while this one was loading.
    if (showing !== project.id) return;
    const photos = photoCache.get(project.id);
    status.textContent = photos.length === 1 ? "1 photo. Select it to see it larger." : `${photos.length} photos. Select one to see it larger.`;
    // With five or more, the first photo is shown large (so it gets the full-size picture).
    const lead = photos.length >= 5;
    // With three or fewer, each photo is shown larger (and so full-size too) rather than as a
    // small tile or two at one end of a row made for four.
    const few = photos.length > 0 && photos.length < 4;
    grid.classList.toggle("lead", lead);
    grid.classList.toggle("few", few);
    grid.style.setProperty("--few", String(photos.length));
    grid.replaceChildren(
      ...photos.map((photo, i) => {
        const b = button("", () => openLightbox(photos, i));
        const img = document.createElement("img");
        img.src = few || (lead && i === 0) ? photo.full : photo.thumb;
        img.alt = photo.caption || `${name}, photo ${i + 1}`;
        img.loading = "lazy";
        img.decoding = "async";
        b.append(img);
        return b;
      }),
    );
    if (scroll) {
      title.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
      // Keyboard focus follows, so Tab carries on into these photos.
      title.focus({ preventScroll: true });
    }
  }

  function showType(category, btn) {
    mark(typesEl, btn);
    const buttons = category.projects.map((project) => {
      const b = button("work-project", () => showProject(project, b));
      const img = document.createElement("img");
      img.src = project.cover;
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      const { city, when } = named(project);
      const label = el("span", "work-project-text");
      label.append(el("strong", "", city));
      if (when) label.append(el("span", "", `Completed ${when}`));
      b.append(img, label);
      return b;
    });
    projectsEl.replaceChildren(...buttons);
    // With one project there's nothing to choose between: its photos are already showing.
    projectsEl.hidden = buttons.length < 2;
    // Open the newest project straight away, so there are photos to look at without another click.
    showProject(category.projects[0], buttons[0], false);
  }

  typesEl.replaceChildren(
    ...categories.map((category) => {
      const b = button("pill", () => showType(category, b));
      b.textContent = category.label;
      return b;
    }),
  );
  // With one type of build there's nothing to choose between.
  typesEl.hidden = categories.length < 2;
  showType(categories[0], typesEl.firstElementChild);
  // Someone who followed a link straight to /#our-work was taken here before the page had its
  // saved text and these projects, which can leave the section a little off. Line it up again,
  // unless they have already started moving around the page themselves, or came by Reload or the
  // Back button (the browser then puts them back where they were, which may be somewhere else).
  const arrivedFresh = (performance.getEntriesByType?.("navigation")[0]?.type ?? "navigate") === "navigate";
  if (location.hash === "#our-work" && arrivedFresh && !moved) section.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
})();

// Website inquiry form (called quote requests in the code and database): saves the inquiry +
// uploads to Supabase, which emails the office.
(function quoteForm() {
  const form = document.getElementById("quote-form");
  const status = form.querySelector(".form-status");
  const progress = form.querySelector(".send-progress");
  const submitBtn = form.querySelector('button[type="submit"]');
  const fileInput = form.querySelector('input[type="file"]');
  const fileList = form.querySelector(".attach-list");
  const emailInput = form.elements.email;
  const emailError = form.querySelector("#email-error");
  const MAX_FILES = 10;
  const MAX_BYTES = 50 * 1024 * 1024;

  /** Shows a message under the form: "ok" (green), "error" (red), or plain while working. */
  function say(text, kind = "") {
    // Unchanged text is left alone so screen readers don't repeat it on every upload tick.
    if (status.textContent !== text) status.textContent = text;
    status.className = `form-status ${kind}`.trim();
  }
  // The same test the server makes (isEmail in supabase/functions/_shared/util.ts). The browser's
  // own check alone would pass "jane@gmail", only for the server to turn it down after the wait.
  const looksLikeEmail = (value) => emailInput.validity.valid && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  function checkEmail() {
    const value = emailInput.value.trim();
    const problem = !value ? "Please enter your email so we can reply." : looksLikeEmail(value) ? "" : "That email doesn't look right. Please check it.";
    emailError.textContent = problem;
    emailError.hidden = !problem;
    emailInput.setAttribute("aria-invalid", String(Boolean(problem)));
    return !problem;
  }
  emailInput.addEventListener("blur", () => emailInput.value && checkEmail());
  emailInput.addEventListener("input", () => emailError.hidden || checkEmail());

  // Always handle submit ourselves so the browser never does a default submit (which would send
  // the visitor's details off with the page's address). Without Supabase settings, point people to
  // email/phone. The Send button starts switched off in index.html, so the form can't be sent
  // before one of the handlers below is listening; each switches it on.
  if (!formReady) {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      say(`Online inquiries are almost ready. For now, please email us at ${contact.email} or call ${contact.phone}.`);
    });
    submitBtn.disabled = false;
    return;
  }
  let files = [];
  let turnstileToken = "";
  let widgetId = null;
  // Sends in progress that are waiting for the spam check to hand over its token.
  let tokenWaiters = [];
  const tokenArrived = (token) => {
    turnstileToken = token;
    tokenWaiters.splice(0).forEach((resolve) => resolve(token));
  };

  // Cloudflare Turnstile: invisible-ish spam check. Its script is only fetched once the visitor
  // comes near the form or starts using it, so people who only read the page never load it.
  let spamCheckStarted = false;
  function loadSpamCheck() {
    if (!spamCheckKey || spamCheckStarted) return;
    spamCheckStarted = true;
    const slot = document.getElementById("turnstile");
    window.onTurnstileLoad = () => {
      widgetId = window.turnstile.render(slot, {
        sitekey: spamCheckKey,
        // The full-size check is 300px wide, more than its place in the form has on a small phone.
        size: slot.clientWidth < 300 ? "compact" : "normal",
        callback: tokenArrived,
        "expired-callback": () => (turnstileToken = ""),
      });
    };
    const ts = document.createElement("script");
    ts.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoad";
    ts.async = true;
    // If it can't be fetched (offline, or blocked), anyone waiting is told now, and the next try starts afresh.
    ts.onerror = () => {
      ts.remove();
      spamCheckStarted = false;
      tokenArrived("");
    };
    document.head.appendChild(ts);
  }
  /** The spam check's token, waiting for it (up to 20 seconds) when someone sends very quickly. "" if it doesn't come. */
  function spamToken() {
    if (turnstileToken) return Promise.resolve(turnstileToken);
    loadSpamCheck();
    return new Promise((resolve) => {
      tokenWaiters.push(resolve);
      setTimeout(() => resolve(""), 20_000);
    });
  }
  form.addEventListener("focusin", loadSpamCheck, { once: true });
  if ("IntersectionObserver" in window) {
    // Well before the form scrolls into view, so the check is usually finished by the time it's needed.
    const near = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        near.disconnect();
        loadSpamCheck();
      },
      { rootMargin: "800px 0px" },
    );
    near.observe(form);
  } else loadSpamCheck();

  const sizeOf = (f) => (f.size < 1024 * 1024 ? `${Math.max(1, Math.round(f.size / 1024))} KB` : `${(f.size / 1024 / 1024).toFixed(1)} MB`);
  function renderFiles() {
    fileList.replaceChildren(
      ...files.map((f, i) => {
        const li = el("li", f.size > MAX_BYTES ? "too-big" : "");
        li.append(el("span", "attach-name", f.name), el("span", "attach-size", f.size > MAX_BYTES ? `${sizeOf(f)}: over 50 MB` : sizeOf(f)));
        const rm = el("button", "", "Remove");
        rm.type = "button";
        rm.setAttribute("aria-label", `Remove ${f.name}`);
        rm.addEventListener("click", () => {
          files.splice(i, 1);
          renderFiles();
          say(`${f.name} removed. ${files.length ? `${files.length} still attached.` : "Nothing attached now."}`);
          // The button just pressed is gone; carry on from the next file, or from "Choose files".
          (fileList.querySelectorAll("button")[Math.min(i, files.length - 1)] ?? fileInput).focus();
        });
        li.append(rm);
        return li;
      }),
    );
  }
  const addFiles = (list) => {
    const added = [...list].filter((a) => !files.some((f) => f.name === a.name && f.size === a.size && f.lastModified === a.lastModified));
    const room = MAX_FILES - files.length;
    files = [...files, ...added.slice(0, room)];
    renderFiles();
    if (added.length > room) say(`Only ${MAX_FILES} files can be attached, so ${added.length - room} ${added.length - room === 1 ? "was" : "were"} left out.`, "error");
    else if (status.classList.contains("error")) say("");
  };
  fileInput.addEventListener("change", () => {
    addFiles(fileInput.files);
    fileInput.value = "";
  });
  // Files can also be dragged onto the attachments area.
  const dropArea = form.querySelector(".attach");
  dropArea.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    dropArea.classList.add("over");
  });
  dropArea.addEventListener("dragleave", (e) => {
    if (!dropArea.contains(e.relatedTarget)) dropArea.classList.remove("over");
  });
  dropArea.addEventListener("drop", (e) => {
    e.preventDefault();
    dropArea.classList.remove("over");
    addFiles(e.dataTransfer.files);
  });

  /**
   * Phone photos of plans are often 5 MB or more each; shrinking them first makes sending far
   * quicker on mobile data while keeping the detail readable. On any trouble the original goes.
   */
  async function shrink(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 2_000_000) return file;
    if (file.type === "image/jpeg") {
      const quick = await fastJpeg(file, 3200, 0.85);
      if (quick && quick.size < file.size) return new File([quick], file.name, { type: "image/jpeg" });
    }
    try {
      const { default: compress } = await import("browser-image-compression");
      const out = await Promise.race([
        compress(file, { maxSizeMB: 2.5, maxWidthOrHeight: 3200, useWebWorker: false }),
        new Promise((resolve) => setTimeout(() => resolve(null), 20_000)),
      ]);
      return out && out.size < file.size ? new File([out], file.name, { type: out.type }) : file;
    } catch {
      return file;
    }
  }

  /** Sends the attachments three at a time, moving the progress bar by bytes sent. */
  async function sendFiles(uploads, toSend) {
    const sent = toSend.map(() => 0);
    const total = toSend.reduce((sum, f) => sum + f.size, 0) || 1;
    let done = 0;
    let next = 0;
    const update = () => {
      progress.value = Math.round((sent.reduce((sum, part, i) => sum + part * toSend[i].size, 0) / total) * 100);
      say(`Uploading ${Math.min(done + 1, toSend.length)} of ${toSend.length}…`);
    };
    update();
    async function worker() {
      while (next < toSend.length) {
        const i = next++;
        const ok = await uploadFile(uploads[i].url, toSend[i], (part) => {
          sent[i] = part;
          update();
        });
        // `plain` marks a message written for the visitor (see the end of the submit handler).
        if (!ok) throw Object.assign(new Error(`Couldn't upload ${toSend[i].name}.`), { plain: true });
        sent[i] = 1;
        done++;
        update();
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, toSend.length) }, worker));
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    if (data.get("fch_leave_blank")) return; // honeypot: people never see this field, so only a bot fills it
    if (!checkEmail()) return emailInput.focus();
    const tooBig = files.find((f) => f.size > MAX_BYTES);
    if (tooBig) return say(`"${tooBig.name}" is larger than 50 MB. Remove it, or email it to us instead.`, "error");

    submitBtn.disabled = true;
    form.setAttribute("aria-busy", "true");
    try {
      // Someone quick (or whose form was filled in for them) can press Send before the spam check
      // has finished, so wait for it here rather than turning them away.
      if (spamCheckKey && !turnstileToken) {
        say("One moment: running a quick spam check…");
        if (!(await spamToken())) {
          say(`The spam check hasn't finished. If it is showing a box to tick just above the Send button, tick it and send again. If it never finishes, email us at ${contact.email} or call ${contact.phone}.`, "error");
          return;
        }
      }
      say(files.length ? "Getting your files ready…" : "Sending…");
      const toSend = [];
      for (const f of files) toSend.push(await shrink(f));
      const { quoteId, uploads } = await call("quote-start", {
        name: data.get("name"),
        email: data.get("email"),
        phone: data.get("phone"),
        address: data.get("address"),
        message: data.get("message"),
        files: toSend.map((f) => ({ name: f.name, size: f.size })),
        turnstileToken,
      });
      if (toSend.length) {
        progress.hidden = false;
        await sendFiles(uploads, toSend);
      }
      say("Finishing up…");
      await call("quote-finalize", { quoteId });
      form.reset();
      files = [];
      renderFiles();
      say("Thanks! We received your inquiry and will be in touch soon.", "ok");
    } catch (err) {
      // Only messages written for people are shown (backend.js and the server mark or write
      // theirs that way); a browser's own wording, such as "Failed to fetch", never is.
      const why = err?.plain ? String(err.message).replace(/\.$/, "") : "Something went wrong on our end";
      // Some messages already ask for another try.
      const next = /again$/i.test(why) ? "if it keeps happening, email us" : "please try again, or email us";
      say(`${why}. Nothing was lost: ${next} at ${contact.email}.`, "error");
    } finally {
      submitBtn.disabled = false;
      form.removeAttribute("aria-busy");
      progress.hidden = true;
      progress.value = 0;
      // A spam-check token is good for one send only, so a used one is swapped for a fresh one
      // (which is what lets "try again" work). A check that is still running is left alone.
      if (turnstileToken) {
        turnstileToken = "";
        if (widgetId !== null) window.turnstile.reset(widgetId);
      }
    }
  });
  // Everything is listening now, so the form can be sent.
  submitBtn.disabled = false;
})();

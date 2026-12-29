# First Choice Homes LLC — Website & Client Portal

- **Website** (`/`): the public marketing page for [firstchoicehomesllc.org](https://firstchoicehomesllc.org).
- **Client portal** (`/app/`): clients log in to see their project schedule, make selections
  (tile, paint, fixtures…), and view photos and documents. Staff manage one master calendar,
  projects, selections, website inquiries, and invitations.

Hosted free on GitHub Pages. The backend is [Supabase](https://supabase.com) (database, logins,
server functions); files (photos, plans, inquiry uploads) are stored in
[Cloudflare R2](https://developers.cloudflare.com/r2/). Email goes through [Resend](https://resend.com).

## How it fits together

```
Browser ──> GitHub Pages (static files built by Vite)
   │
   └──> Supabase
          ├─ Postgres + Row Level Security   who can see what (enforced by the database)
          ├─ Auth                            emailed-code/link and password logins
          └─ Edge Functions                  sign-in emails, invites, inquiry emails, notifications,
                 │                           calendar feed, file access (`files`)
                 ├──> Resend (email)
                 └──> Cloudflare R2           plans, photos, selection and inquiry uploads (private
                                              bucket; browsers get short-lived signed links only
                                              after the database's permission check)
```

### Who sees what
| | Owner | Staff | Client |
|---|---|---|---|
| Master calendar, including staff-only events (project names and colors only) | ✓ | ✓ (view only) | – |
| Projects, photos and files, selections, inquiries, people, website settings | ✓ | – | – |
| Add/change calendar events, projects, selections, files | ✓ | – | – |
| Invite clients, add staff, change roles | ✓ | – | – |
| Their project's schedule, selections, files | ✓ | – | ✓ (own projects only) |
| Respond to selections, upload their own photos | – | – | ✓ |

Staff accounts see **only the master calendar** and can't change anything; the database enforces
both. Anyone who needs to edit (for example the secretary who keeps the calendar up to date) gets
an owner account.

### The master calendar
Whoever manages the schedule (an owner account) works in **one calendar** (Portal → Master Calendar). Staff can view it but not change it. Each event can be tagged to
one or more projects. A client sees an event only if it's tagged to one of their projects **and**
"Visible to clients" is checked. A shared event (e.g. one lumber truck for two sites) shows up for
both clients, and neither can tell the other project exists. Untick "Visible to clients" for
internal items like sub scheduling or pricing calls.

Anyone can subscribe to their calendar in Google, Apple, or Outlook from the portal's Account
page (read-only, auto-updating).

## Project layout
```
index.html                 Marketing page
src/site/                  Marketing page CSS + JS (inquiry form)
app/index.html             Portal entry point
src/app/                   Portal (React): pages/, pages/admin/, components/, photo import (import*.ts)
src/lib/                   Supabase client, data functions (api.ts), types
public/                    Images and CNAME, copied as-is
supabase/migrations/       Database schema + security rules
supabase/functions/        Edge functions (Deno / TypeScript)
supabase/tests/            Security tests (pgTAP)
tests/import-engine/       Tests for the photo import's sending code (npm run test:import)
tests/assistant/           Tests for the voice assistant's working parts (npm run test:assistant)
supabase/seed.sql          Local test data
.github/workflows/         Build + deploy to GitHub Pages
```

## Local development
Needs Node 20+ and Docker Desktop (running).

```bash
npm install
npx supabase start          # local database, auth, and email catcher
# Local stand-in for Cloudflare R2 (file storage), then create its bucket:
docker run -d --name fch-r2 --network supabase_network_FCHWebsite -p 9000:9000 -e RUSTFS_ACCESS_KEY=minioadmin -e RUSTFS_SECRET_KEY=minioadmin rustfs/rustfs
node scripts/local-r2-setup.mjs
cp .env.example .env.local  # then paste the "anon key" from `npx supabase status`
cp supabase/functions/.env.example supabase/functions/.env
npx supabase functions serve   # in a second terminal
npm run dev                    # http://localhost:5173 (portal at /app/)
```

- Emails (sign-in codes, invites, inquiry notifications) are caught by Mailpit at http://localhost:54324.
- Seeded logins are listed at the top of `supabase/seed.sql`.
- `npx supabase db reset` rebuilds the database from migrations + seed.
- `npx supabase test db` runs the security tests.

## Going live (one-time setup)
1. **Supabase:** create a project (region: West US). From *Project Settings → API*, copy the
   Project URL and the anon/publishable key.
2. **Link and deploy the backend:**
   ```bash
   npx supabase login
   npx supabase link --project-ref <your-project-ref>
   npx supabase db push
   npx supabase functions deploy
   npx supabase secrets set SITE_URL=https://firstchoicehomesllc.org OFFICE_EMAIL=firstchoicehomesllc@yahoo.com
   npx supabase secrets set RESEND_API_KEY=<from Resend> TURNSTILE_SECRET=<from Cloudflare>
   npx supabase secrets set R2_ACCOUNT_ID=<id> R2_ACCESS_KEY_ID=<key> R2_SECRET_ACCESS_KEY=<secret> R2_BUCKET=<bucket>
   ```
   For R2: in Cloudflare, *R2 → Create bucket* (private). Under the bucket's *Settings → CORS policy*,
   allow `GET` and `PUT` from `https://firstchoicehomesllc.org` with any header. Then *R2 → Manage API
   tokens → Create API token* with *Object Read & Write* on that bucket; it shows the access key and
   secret once. The account ID is on the R2 overview page.
3. **Resend:** add and verify the domain `firstchoicehomesllc.org` (Resend shows DNS records to add
   in GoDaddy; they don't affect existing email). Sign-in and invitation emails are sent by the
   `send-sign-in-email` and `invite-user` functions through Resend's API (`RESEND_API_KEY`), not by
   Supabase. For emails you send from the Supabase dashboard (step 7), also set up Resend under
   *Authentication → Emails → SMTP* and paste the files in `supabase/templates/` into
   *Authentication → Email Templates*.
4. **Cloudflare Turnstile:** create a free widget for `firstchoicehomesllc.org` to get a site key and secret.
5. **Supabase Auth settings:** turn off "Allow new users to sign up"; set Site URL to
   `https://firstchoicehomesllc.org/app/` and add it under Redirect URLs.
6. **GitHub:** *Settings → Pages → Source: GitHub Actions*. Under *Settings → Secrets and variables
   → Actions → Variables*, add `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_TURNSTILE_SITE_KEY`.
   Every push to `master` then deploys automatically.
7. **First owner account:** in Supabase *Authentication → Users → Invite user*, invite the owner,
   then run in the SQL editor:
   `update profiles set role = 'owner' where email = 'owner@example.com';`
   The owner can invite everyone else from the portal.
8. **Domain (GoDaddy DNS):** four `A` records for `@` → `185.199.108.153`, `185.199.109.153`,
   `185.199.110.153`, `185.199.111.153`; `www` CNAME → `tonypeonio.github.io`. Leave MX records
   alone. Enable "Enforce HTTPS" in Pages once it's live, then cancel the GoDaddy Website Builder plan
   (keep the domain).

**Cost:** GitHub Pages, Resend (3,000 emails/mo), and Turnstile are free. Supabase is free to start;
free projects pause after a week without activity, so move to Pro ($25/mo, includes daily backups)
once clients are using it.

**Photo storage:** photos go in Cloudflare R2, shrunk to 2000 px on the long side (usually a few
hundred KB) plus a small thumbnail. Re-saving them this way also leaves out the details a phone
tucks into each photo, such as where it was taken. R2 includes 10 GB free, then about $0.015
per GB per month, with no download fees. The overview's *Space used* card shows files and database
against limits you set.

**Uploading photos:** on a project's *Photos & files* tab, drop files anywhere on the page, paste a
copied photo, or press *Choose photos or files* (on a phone this opens the photo library, albums
included). Uploads go four at a time with a progress bar; any that fail stay selected to retry.
iPhone HEIC photos (e.g. dragged from iCloud on a PC) are turned into JPEGs first, so every browser
can show them. Photos are shrunk in the background (`src/lib/photoPrep.ts` and its worker,
`src/lib/photoWorker.ts`), so the page doesn't freeze while it happens; `src/lib/images.ts` and
`browser-image-compression` are the fallbacks for browsers and formats the worker can't handle. *Select several* changes many photos at once (show to
client, show on website, delete); clicking a photo opens it full screen, where its caption can be
edited.

**Importing folders of photos:** for a backlog (years of job photos) or a whole job at once, the
owner uses *Projects → Import photos*, or *Add a whole folder or iCloud album* on a project's
*Photos & files* tab. Best done at a computer.
- **Choose:** drag folders onto the page (folders inside folders are fine), or paste a shared iCloud
  album's link. Each folder becomes a group; a folder that only holds other folders gives one group
  for each folder inside.
- **Check:** each group shows its photo count, dates and a few thumbnails, and is matched to a
  project when the folder's name fits one. The owner picks the project (or makes a new one, or
  leaves the group out) and whether clients can see the photos (off unless ticked). A group taken in
  several places, such as a camera-roll dump, can be sorted by place: each spot with five or more
  photos becomes its own group, with a map link. Photos taken at the same spot as a group already
  headed for a project are matched to that project too, and the spot is remembered on that computer
  for next time (the stored photos themselves don't keep their location).
- **Run:** photos are shrunk and sent six at a time, with progress, time left, pause and stop. It
  keeps going while other portal pages are open (a pill at the top of the page leads back to it),
  waits out a dropped connection, and lists anything that failed so it can be tried again.
- **Safe to repeat:** every imported photo remembers its original name and size (or its id in the
  album), so choosing the same folder or album again only adds what's new. That's also how to carry
  on after an interruption, and how to pick up new photos from a job's album later.
- Imported photos keep the date they were taken and are sorted by it in the project.
- The code: `src/app/pages/admin/Import.tsx` (the page), `src/app/importPlan.ts` (grouping, places,
  matching), `src/app/importEngine.ts` (sending), `src/app/importRun.ts` (keeps a run alive between
  pages), `src/lib/photoMeta.ts` (reads the date and place from a photo).
- `npm run test:import` runs the sending code against stand-in server calls and checks how it copes
  with failed photos, rows that won't save, a dropped connection, pausing and stopping
  (`tests/import-engine/`).
- **Needs:** the `20261223000000_photo_import.sql` migration (`npx supabase db push`). Until it's
  applied the page says the database needs its update; everything else keeps working without it.
- **Album links** go through the `icloud-album` function (`npx supabase functions deploy
  icloud-album`), because Apple's album services can't be called from a web page. It reads both
  kinds of public link: older `icloud.com/sharedalbum/#…` albums with *Public Website* turned on
  (via Apple's sharedstreams service) and newer `photos.icloud.com/shared/album/…` links (via
  CloudKit shared collections). Links wrapped by Outlook SafeLinks are unwrapped without following
  a redirect. Neither Apple service is documented, so either could change; everything returned is
  checked before use. Ordinary (unshared) albums have no link at all, so export those to a folder
  instead. Videos are left out.

**Moving files from Supabase Storage (one time):** the `copy-files-to-r2` function copies every
stored file into R2 under the same paths, using the R2 secrets already in Supabase; the comment at
the top of `supabase/functions/copy-files-to-r2/index.ts` shows how to run it. It skips files
already copied, so it's safe to run again; it never deletes anything from Supabase.

## Editing the website
- **Hours, contact details, main text, reviews, FAQ, and the three section photos:** the owner edits these in the
  portal (*Website*); they're stored in `site_content` and served by the `site-content` function.
  The matching text in `index.html` (marked `data-edit`) is the fallback and must match the defaults
  in `src/lib/siteContent.ts`.
- **Other text:** edit `index.html`; each section has a comment.
- **Look and feel:** colours, typefaces (Cormorant Garamond for headings, Mulish for everything
  else) and spacing are set as variables at the top of `src/site/styles.css`; the portal uses the
  same ones at the top of `src/app/app.css`, so change both together. The small line icons on the
  website are defined once at the top of `index.html` (`<symbol id="i-…">`).
- **Logo and icons** (`public/images/`): `logo-clear.png` is the logo on a see-through background,
  used in the website header and the portal; `logo.png` is the original, still used in emails and
  search-engine data; `favicon.svg`, `icon-192.png` and `apple-touch-icon.png` are the browser-tab
  and home-screen icons.
- **The photos that come with the site** (`hero.jpg`, `welcome.jpg`) each have smaller WebP copies
  beside them (`hero-800.webp`, `hero-1600.webp`, `welcome-540.webp`, `welcome-1053.webp`) that
  phones and modern browsers load instead; the `srcset` on each `<img>` in `index.html` lists them.
  Replace one of those photos in the repo and its copies need remaking at the same widths. Photos
  the owner swaps in from the portal don't use these.
- **Search engines and shared links:** the page title, description and the `og:` tags at the top of
  `index.html` are what Google and link previews show; `share.jpg` (1200×630) is the preview
  picture. `public/robots.txt` and `public/sitemap.xml` point search engines at the home page, and
  `public/404.html` is the page GitHub Pages shows for an address that doesn't exist. The business
  details in the `application/ld+json` block (address, phone) are for search engines (hours are left out of it on purpose) and
  don't follow the portal's Website page, so update them by hand if those change.
- **Our Work photos** come from the portal, not from files in this repo:
  1. Upload photos on the project's *Photos & files* tab (works from a phone).
  2. Give the project a build type and city, then press *Mark completed*.
  3. On the project's *Photos & files* tab, press *Show on website* on the photos to show (or
     *Select several* to add many at once; new uploads can be ticked *Also show on the website*).
  The front page lists each build type that has such photos, then its projects by city and
  completion month (e.g. "Kalama, January 2025"), with the first photo shown large
  (served by the `public-gallery` function; changes appear within a minute).

## Accessibility
Both the website and the portal are built to be usable by keyboard and screen reader: a "Skip to
content" link, visible focus rings, labelled controls, announced status messages, text contrast of
at least 4.5:1, and no motion for people who ask their device to reduce it. When adding to either,
keep new text on the existing colour variables and give every control a label. In the portal, ask
"are you sure?" with `useConfirm()` (`src/app/components/basics.tsx`) rather than the browser's
`confirm()`, so the question matches the rest of the page and returns focus when answered.
A few more habits the portal keeps, all in that same file:
- When a list fails to load, show `<LoadError>` (with its *Try again* button) and keep the "nothing
  here yet" message for a load that worked, so a dropped connection never looks like an empty list.
- `Modal` starts the cursor in its first field, hands focus back to the button that opened it, and
  asks before Esc or the X throws away something typed.
- On touch screens small buttons and links grow to finger size (the `pointer: coarse` block at the
  end of `src/app/app.css`); new small controls should use the existing button classes to get this.
- The website's phone menu button sits before the links in `index.html` (and is drawn at the far
  right by CSS) so the Tab key moves from the button straight into the menu.

## Voice assistant ("Ask")

The owner can say or type what she needs ("put the framing inspection for Hartley on Friday at 9")
and the portal does it after one confirming tap. Clients and staff never see it.

Two things have to be true before it appears:

1. **An AI key has been set** for the `assistant` function (steps below). Until then nothing about
   it shows anywhere.
2. **She has turned it on**, with the "Turn on the assistant" button on her home page (or on her
   Account page, where it can be turned off again). That is remembered per device, so she does it
   once on her phone and once on her computer.

Once it's on:

- An **Ask** button sits in the top bar on a computer and in the middle of the bottom bar on a
  phone. It opens a panel that starts listening straight away; there is always a box to type in.
- Her home page has an **Assistant** card with the same button, the hands-free switch, and
  **things to try**: example requests written about her own projects. Tapping one is a practice
  run: it goes through the real assistant and shows the plan, but the plan can't be carried out.
  The examples fold away after she has used the assistant a few times.
- **Hands-free**: with "Turn on hands-free" the portal keeps listening and wakes when she says
  **"Hey First Choice"**, followed by the request. A tone plays, the panel opens with her words,
  and the plan appears; it still waits for her tap. It stays on until she stops it or reloads the
  portal, only works while the portal is the tab in front, and keeps the screen awake meanwhile.
  While it's on, the browser's speech service (Google's in Chrome, Apple's in Safari) hears
  everything said near the microphone; only what follows the keyword is sent to the AI, and
  nothing is kept. It works best in Chrome or Edge on a computer. Phones may refuse to keep the
  microphone open, in which case it turns itself off and says so. The keyword is `WAKE_PHRASE` in
  `src/app/assistant/wake.ts`.

How it works, end to end:

1. The browser turns speech into words (`src/app/assistant/speech.ts`): free, built into Chrome,
   Edge and Safari, not Firefox (there she types, or uses the keyboard's own microphone).
2. The words go to the `assistant` function (`supabase/functions/assistant`), owner only. It shows
   an AI model the names and dates it needs (projects, the next four months of the calendar, open
   selections) and gets back a list of proposed actions. **The function can't change anything**; it
   only reads and proposes. No emails, phone numbers, addresses, client notes or inquiry details
   are sent to the AI service.
3. The portal checks every proposed action against the real data (`src/app/assistant/actions.ts`):
   ids must exist, dates must be real, and anything that doesn't check out is shown as "can't do"
   with the reason. Each action becomes one plain sentence, with a flag when someone will be emailed.
4. Only when she taps **Do it** does the portal carry the plan out, through the same calls the
   screens use, so the database's own permission rules apply as always. Opening a page is the one
   thing that needs no confirming. The panel is `src/app/components/Assistant.tsx`.

What it can do: add to the calendar, move a calendar entry, ask clients to choose something,
approve a selection or send it back, change a project's status, invite a client, open a page, and
answer quick questions ("what's waiting on me?"). It cannot delete anything, by design.

To switch it on:

1. Get an API key. **A ChatGPT (or Claude) subscription doesn't include one**; a key comes from a
   separate developer account that bills by use: platform.openai.com for OpenAI, or
   platform.claude.com for Anthropic. Either works; the function uses whichever key it finds.
   Set a monthly spending limit there while you're at it.
2. `npx supabase secrets set OPENAI_API_KEY=...` (or `ANTHROPIC_API_KEY=...`), typed in your own
   terminal. The key lives only in Supabase's secrets; it is never in this repository or in the
   browser. If both are set, `ASSISTANT_PROVIDER=openai` or `anthropic` picks one.
3. `npx supabase functions deploy assistant`. The "Turn on the assistant" card appears the next
   time the owner opens the portal. To take it away from everyone again:
   `npx supabase secrets unset OPENAI_API_KEY`.

Cost: each request sends a few thousand words of context and gets a short answer back. With the
default OpenAI model (`gpt-6-luna`, $0.10 / $0.50 per million tokens in December 2026) that is
about a twentieth of a cent a request. `ASSISTANT_MODEL` picks another: `gpt-6.1-terra` costs ten
times as much (about half a cent), `gpt-6.3-astra` eighty times. In the comparison below, run in
December 2026, luna got 26 of 27 sample requests right and terra 27, so luna is the default; the
live site also has `ASSISTANT_MODEL=gpt-6-luna` set. The Anthropic default is `claude-opus-5-6`;
`claude-haiku-5-5` is the inexpensive one. The function also stops at 60 requests an hour.

To choose between models on evidence, `npm run compare:assistant` sends the same 27 sample
requests to two models (`gpt-6-luna` and `gpt-6.1-terra` unless `-- --models a,b` says otherwise),
exactly the way the live function does, and prints which got the right plan, how long each took
and what each cost. It asks for the OpenAI key without showing or saving it, sends only the
made-up portal in `tests/assistant/compare-cases.mjs`, changes nothing, and costs about 20 cents a
run. `-- --runs 3` repeats each request to show how steady a model is.

The demo has a stand-in (`askAssistant` in `src/demo/api.ts`) that recognises a few phrasings by
pattern matching, so the screen can be shown and tested without a key.

`npm run test:assistant` checks all of it except the AI services themselves and the screen: that
the server's tool list and the portal's checks match, that nothing is acted on unless it matches
real data, that a plan stops at the first failure, that the keyword is picked out of ordinary talk
and the request after it is collected, and that the requests to OpenAI and Anthropic have the right
shape. The screen and hands-free were tested by hand in the demo against a simulated microphone.
The models have been run against a real key (the comparison above); the microphone and hands-free
have **not** been tried on a real phone.

## Demo for prospective customers
A sample copy of the website and portal with made-up projects, clients, and illustrated photos, at
**https://firstchoicehomesllc.org/demo-k7m2q9/** (portal demo: `/demo-k7m2q9/app/`). It isn't linked
from anywhere and asks search engines not to list it; share the link directly.

- Visitors pick the owner's or a client's side, get a guided tour, and can switch sides from the bar
  at the top. A banner and a SAMPLE DATA tag are on every page, and every picture is stamped
  SAMPLE IMAGE.
- It runs entirely in the visitor's browser: the build swaps the code that talks to Supabase/R2 for
  in-browser stand-ins (`src/demo/`, wired up in `vite.demo.config.ts`), so it can't reach real data.
  Changes last until the tab is closed; "Reset demo" starts over.
- Sample data is in `src/demo/seed.ts`, the tour's steps in `src/demo/tour.tsx`, and the
  illustrations in `src/demo/art.ts`.
- `npm run build` builds it along with the real site; `npm run dev:demo` runs it locally at
  http://localhost:5174/demo-k7m2q9/.

## Ideas for later
Change orders with e-approval · allowance tracker for selections · per-project message thread ·
warranty/punch-list requests · subcontractor logins (see only their events) · draw schedule ·
SMS reminders · installable phone app (PWA).

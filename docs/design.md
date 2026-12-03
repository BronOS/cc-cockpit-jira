# Jira (bronos.jira)

Status: design agreed with the user on 2026-11-02; 0.2.0 (same day, after trying 0.1.0): rows
open on click with hover buttons, and the opened issue is styled HTML with attachments (section
"The issue view"). External plugin (own repo, for the marketplace). The first source plugin for
jev-triage. Read-only towards Jira until 0.8.0. 0.3.0: an "Issues per lane" setting with Show all / Hide. 0.4.0: the last
poll and Refresh (an icon) in the panel's title bar on cc-cockpit 0.9.0+ (`ctx.panels.header`,
`lib/header.js`; the page keeps its own line on older apps), and links open through
`ctx.openExternal` on 0.9.1+ (a plugin host has no display variables, so xdg-open found no browser).
0.5.0 (2026-11-03, designed with the user together with bronos.gmail 0.2.0): provides the `jira`
service to other plugins (section "The jira service"); no app change needed.
0.8.0 (designed with the user on 2026-11-24): writes to Jira, a comment and a status change, always
checked by the person by default (section "Writing to Jira"). Read-only before it.
0.9.0 (the Overlay foundation team run, 2026-11-26): the issue opens in its own window (a perView overlay
drawn with cc-cockpit's overlay kit, vendored): notes, Ask and Reply in a side column; the reviewer and the
reply page are gone; parts beside other plugins' windows; the `jira` service gains `openIssue` (still major 1).
0.11.0 (the Mail window v2 team run, 2026-12-02, with Gmail 0.10.0 and cc-cockpit's header slots): a Jira mail opens the
issue's window instead of a part beside the mail (`openIssue` with `from`, section "Opened from a mail"); the side
column becomes the kit's drawer (Ask, Reply, Notes) opened by an Ask header button; the `mail` announce kind is gone.

Prior art (port its decisions, not its user-specific text): the older cockpit's Jira connector,
`~/Projects/claude-config/cockpit/connectors/jira.py` and `lib/jirasite.py` (REST v3, API token,
seen state, hints and floor), and the triage design in `~/Projects/cc-cockpit-jev-triage/docs/design.md`.

Manifest: `services: { provides: { jira: 2, 'inbox-feed': 2 }, uses: { triage: 1 } }`, `overlays: { perView: true }`,
`guests: { aware: true }`; a panel (left or right zone, the
person's choice; default right) with lanes; CLI `ccc jira`.

## Auth and settings (project scope: a work project and a personal one use different sites)

- `site`: `https://<name>.atlassian.net` (https only).
- `email`: the Atlassian account email.
- `apiToken`: secret field. Classic API token: Basic `email:token` to the site. Scoped token
  (id.atlassian.com, e.g. read-only `read:jira-work`, `read:jira-user`): requests go to
  `https://api.atlassian.com/ex/jira/<cloudId>/...` (cloudId from `<site>/_edge/tenant_info`).
  Support both: try the site first, and on 401 with a scoped token fall back to the gateway
  (or a setting `tokenKind: classic | scoped`, default auto). Tokens expire: a 401 shows a clear
  "token expired or wrong: create a new one at id.atlassian.com > Security > API tokens" notice.
- The token is sent only to the site or the Atlassian gateway over https, never on a redirect to
  another host (jirasite.py's rule: attachments redirect to other hosts).
- `lanes`: which lanes to show, each a boolean: `backlog` (default on), `inProgress` (on),
  `mentioned` (on), `onHold` (off), `done` (off). A hidden lane is not fetched (when it needs its
  own query) and never sent to triage.
- `rowsPerLane` (default 10, 1..300): how many issues a lane shows; a longer lane ends in a
  Show all (N more) / Hide (N) button, remembered per lane like a collapsed one (since 0.3.0).
- `markReadOnOpen` (default off): "Mark an issue read when I open it". Off, opening an issue (a
  row, the feed's `act` open) never changes its seen mark or flag, so Inbox's item stays unread;
  on, an open that reached the screen marks it read. Mark read / Mark unread work either way.
- `shareFullItems` (default on): "Let other plugins read full items", the inbox feed's `content` (section
  "Full items for other plugins").
- `onHoldStatuses`: status names counted as On hold (`Waiting`, `Blocked`, ...), case-insensitive.
- `doneDays` (default 14), `mentionDays` (default 7): how far back Done and Mentioned look.
- `mentionProjects`: project keys searched for mentions; empty = the projects of the person's
  assigned issues.
- `pollMinutes` (default 3, min 1): only while the project window is open (a closed project
  does nothing).
- `triageText`: `full` (default: description and comments go to Jev) or `summary` (only key,
  summary, status, priority, type: for employers who object to issue text leaving).
- `writes` (0.8.0, global value plus a per-project override like every project field): what
  `ccc jira update` does. `draft` (default, "Claude drafts, I post"): it fills Reply in the issue
  window and writes nothing; `direct` ("ccc writes directly"): it writes; `off` ("Read-only"):
  the command is refused and the panel offers no Reply (the plugin as before 0.8.0, for an employer
  that wants no writes). A scoped token needs `write:jira-work` too for any write.
- `mailSenders` (0.5.0): the addresses the site's notification mails come from, for the `jira`
  service; empty = Jira Cloud's own sender `jira@<site host>`, derived from `site` (nothing
  site-specific in the code). Lower-cased, at most 10; a bad one is a problem line, skipped.

## Fetching (Jira Cloud REST v3)

- `GET /rest/api/3/myself` once: accountId, displayName.
- Assigned: `/rest/api/3/search/jql` with `assignee = currentUser() AND statusCategory != Done
  ORDER BY priority ASC, updated DESC` (fields: summary, status, priority, issuetype, updated,
  assignee, reporter), paged by `nextPageToken`, capped (500).
- Done (when the lane is on): `assignee = currentUser() AND statusCategory = Done AND
  statusCategoryChangedDate >= -<doneDays>d`, capped (100).
- Mentioned (when the lane is on): `project in (<mentionProjects>) AND updated >= -<mentionDays>d
  AND (assignee != currentUser() OR assignee is EMPTY) ORDER BY updated DESC`, capped (200). JQL
  cannot search mentions (they are accountIds inside ADF), so the plugin fetches each candidate
  whose `updated` changed and scans its description and comments for an ADF `mention` node with
  the person's accountId, made within `mentionDays`.
- Full issue (`/rest/api/3/issue/<key>?fields=...&expand=changelog`, comments paged) only when
  the search's `updated` differs from the cached one. Cache per project in the plugin's data dir,
  bounded. Concurrency bounded (4). Errors per issue do not fail the poll.
- An assigned issue where the person was mentioned stays in its status lane (marked unread);
  Mentioned holds only issues not assigned to them.

## Lanes

From the status category: To Do -> Backlog, In Progress -> In progress, except a status named in
`onHoldStatuses` -> On hold; Done -> Done; plus Mentioned. Order inside a lane: triage priority
(urgent, action, fyi, noise), then the newest activity.

## Unread (the plugin's own seen state; Jira has none)

An issue is unread while someone else commented, changed its status / assignee / priority,
assigned it to the person, or mentioned them after the time they last saw it. Seen = the time of
the newest activity when the person pressed Mark read (or opened the issue, with `markReadOnOpen`); Mark
unread sets it just before the newest activity of others. The first run marks everything seen as
it is, so only what happens next is new. Stored per project, bounded. Since 0.4.0 Mark unread
works on every issue but Done: it also sets a flag (unread until Mark read, or an open with
`markReadOnOpen`), so an issue
whose activity is all the person's own can be a reminder; flags do not change triage (it goes by
others' activity, `newCount`).

## Triage (jev-triage `triage` v1, source `jira`)

- item: `{ id: key, text, hint?, floor?, fields: { project, status, type, priority, lane, assignee, reporter } }`.
- text (`triageText: full`): `Jira <key> (<type>, <status>, <priority>) in <project>: <summary>`,
  who reported / is assigned, the description (cut), then the new activity since seen (others'
  comments with author, field changes), marked as new; earlier comments as context. `summary`:
  only the first line.
- hints (the old connector's rules): Done -> noise; nothing new and In progress (not On hold) ->
  action; nothing new otherwise -> noise; unread with priority High / Highest / Critical ->
  urgent. Anything else unread goes to Jev with `floor` = what the status implies (In progress:
  action, else fyi). Mentioned: no hint, floor fyi.
- Classify only what is shown and changed since the last classify; listen to the triage
  `change` event and re-classify those ids. Without the triage plugin (`ctx.services.available`)
  the panel works unsorted and says triage is off.

## Panel

Lanes as collapsible sections (only the enabled ones), each row: key, summary, status, a triage
dot (priority colour, hollow below 0.5 confidence), unread mark, assignee or "mentioned by X".
A click on a row opens the issue (its window); so does Enter or Space on a focused row (each row
is one tab stop; ↑ / ↓ / Home / End move between rows). The other actions are small buttons shown
while the row is hovered or has the focus inside it (in the DOM all the time, only faded out, so
Tab reaches them): ↗ (open in the browser: `ctx.openExternal` on cc-cockpit 0.9.1+, else ctx.exec of
xdg-open/open), Read / Unread, Wrong?
(jev-triage's `triage.override`; the note for its eval goes through the triage panel), Discuss,
New (session). The pure decisions (which buttons, which key does what) are in
`panels/rowlogic.js`, which node:test loads too. A redraw (every state message) puts the keyboard
focus back on the same row or button. A header with the last poll time, a refresh button, and
errors (auth, network) as a notice.

## The issue window (0.9.0)

- One perView overlay per issue (`panels/issue.html`, `kind: 'html'`, `size: 'large'`), started before the
  issue is read: `notes: { key: 'jira:<KEY>' }` (core keeps the notes, D14 keeps Ask sessions), type
  `inbox-item { source: 'bronos.jira', id }`, title "◆ Jira" with `titleStyle: 'source'` and `about` "KEY: title" (Discuss's About line; set at start, so the
  title from the cache, else the key alone) (the source; the page names the issue; an older app drops the key), header buttons: from a mail first `show-issue` "◆ Issue KEY"
  (`slot: 'start'`, `pressed: true`, a press does nothing: the issue half of the issue / mail switch, beside Gmail's
  "The mail"), then `ask` "✦ Ask" (`pressed` while the drawer is open: the page posts `drawerOpen` from the kit's onOpenChange and the
  last writer view's report wins, exact for one screen; no slot; "✦ Ask · N notes" from
  `ctx.notes(key)`'s count, kept by `onChange` and `setButtons`) and `open-jira` (core icon `open-external`,
  `slot: 'icon'`; an older app ignores `slot`). Its own item buttons (Mark read / unread, `overlayButtons`) are icons
  too (core `check`, `icons/mark-unread.svg` as Gmail's); Mark read answers `{ close: true }` after it worked unless
  the type data has `closeOnAction: false` (Inbox's open passes `{ closeOnAction: false }` to `act`, a literal false
  only); Mark unread never closes. Drawn with the vendored
  kit (`vendor/cc-kit`, D9): the host's `makePage` sends each copy its own projection of one state
  (`{ key, summary, url, html, assets, reply }`, `reply` true only for a copy that may reply), chunked
  under the page message cap; the page's `ccKit.connect` draws the document, `mountNotes`,
  `mountGlobalNote`, `mountAsk` and the side tabs as a drawer (0.11.0: closed at open, over the right edge, the
  issue does not reflow; Ask, Reply, Notes, the note for Claude at the foot of Notes; the first tab is the last
  one used, a draft opens the drawer on Reply). The Ask button calls the kit's `page.drawer(from, { toggle: true })`:
  the clicking view's copies only. A read guest's drawer has Notes alone (read-only), and since the app shows a
  read view no header buttons, its page draws its own Notes toggle at the top right (owner and write copies have
  none: the header's Ask is theirs). A redraw (a new state) keeps the drawer open or closed on the same tab. The selection menu is the
  kit's: Ask about this, Note (a box at the selection; the note highlighted), Discuss (the selection becomes a
  note first unless one is there, then core's popover on New session); owner and write copies only. No
  `innerHTML` anywhere.
- Copies: `handle.onConnect(from)` with `from = { view, access, person?, copy }` filled by main. A copy
  with `access` owner or write (and writes on) gets the Reply form; a read guest's copy gets neither the
  tab nor any reply or draft message. A missing `from` is refused everywhere (no owner default).
- One window per issue: a second open focuses it. A failed read is the kit's error page with Try again (the
  owner's; a guest gets fixed text); the panel gets the notice. An app without `onConnect` (before 0.27.0)
  fails closed: the overlay is closed, the panel says which version it needs.
- `onDiscuss` sends `discussPrompt` (key, summary, status, the latest comment); `onAsk` hands core the
  `readableText` for the owner and write guests, null for a read guest. An app without `ctx.notes` /
  `onAsk` (0.27.x) still opens the window; Discuss works.
- `markReadOnOpen`: marked read once an owner copy had the issue drawn (a guest looking is not the person).
- Links: the kit's `cc-kit.link` opens only a URL that is in the document, with `ctx.openExternal(url,
  { view })` on the clicking view.
- Discuss / New session row buttons: `ctx.sessions.send(activeTabId, text)` (the tab with
  `SessionInfo.active`, else ask: the only live tab, else show an error) and `ctx.sessions.open({ prompt })`,
  with a prompt that starts `About Jira <KEY>: <summary>` (never `/`, `!`, `#`, `&`) and carries the
  issue text, capped.

## Opened from a mail (0.11.0)

- `openIssue(key, { from })` (the service, below) with `from = { source, id, why, at }` checked by
  `service.fromOption`: `source` a plugin id equal to `ctx.services.caller()` (else a plugin could put a window in
  another plugin's item type), `id` 1-200 chars, `why` one line of plain text (no control, bidi or invisible
  characters), at most 120 chars and refused past that (never cut), `at` a positive finite number. A bad `from`
  is logged and ignored: the window opens as from a row.
- The window's type is `inbox-item { source: from.source, id: from.id }`: the mail plugin's and Inbox's type buttons
  act on the mail; `ownItem` is unchanged, so our Mark read / unread are not on it.
- Provenance: `handle.addSources(ctx.services.callers())` (plus `from.source`) right after `start`, before any post.
  The call is host-local, so main cannot see that Gmail asked; without it a guest shown Jira but not Gmail would read
  Gmail's line. An app without `addSources` gets no banner.
- An open window: the overlay type is fixed at open, so a `from` naming another item (a row's window, another
  thread) ends that window and starts a new one (`forms` keeps a Reply draft); the same item focuses it and
  `updateFrom` re-sends the state with the new banner; a plain open (no `from`) focuses it and keeps the banner.
- New marks: `win.mark` is fixed at the first successful read (markReadOnOpen and a Post move the seen mark later).
  A window opened from a mail for an issue with no mark uses `Infinity` (nothing New: `newEvents` would call every
  comment new). The document and `readableText` use the same mark.
- The banner is `state.banner = { why, at, target }`, null without `from`. `document.seeTarget`: the first New event
  (a comment: its row, `data-part="comment-<id>"`; a change or a mention: the head, `data-part="issue-head"`),
  else the first comment at or after `at` less 2 minutes (`isNew: false`), else null. The kit keeps `data-part` names.
- Ask and Discuss text start with `Opened from a mail: <why>` (`readable.mailLine`).

## Parts (0.9.0)

- `ctx.overlay.onAnnounce('event', fn)` (0.11.0 dropped `mail`): another plugin's window says what it shows, with refs.
  At most 20 refs of at most 200 chars are looked at; the first that is an issue key (`issueKey`) of a
  known project (`mentionProjects`, the projects of the lanes' issues, the cached issues) gets
  `ctx.overlay.part(overlay.id, { file: 'panels/part.html', title: 'Jira <KEY>' })`. Our own windows
  are skipped. Anything else attaches nothing and reads nothing from Jira.
- The part is compact and read-only: key, summary, status lozenge, priority, type, assignee (from the
  `issue` service lookup), Open in Jira ↗, and Open issue for the owner only (a message from another
  copy is ignored). Its own `onDiscuss` / `onAsk` give the issue's text (Ask: owner and write guests).
- A new announcement naming another key replaces the part; one naming none closes it. A part the app
  refuses is logged and skipped. An app without `onAnnounce` / `part` gets no listener.

## The issue view (0.2.0)

- Built from the ADF of a fresh read (`lib/adfhtml.js`, `lib/document.js`), never from Jira's
  rendered HTML, and safe by construction: every text and attribute value escaped; only the
  kit's allow-list tags and classes are written (header card `div.card` with `h1` and
  `div.meta`, comments as `div.card` with `div.card-header` and `.new`, `ul.attachment-list`,
  panels `div.jira-panel.jira-panel-<info|note|warning|error|success>`, `span.mention`,
  `span.status.lozenge`); no style attribute (colours in the ADF are dropped); links only http(s)
  and mailto (relative ones resolved against the site); headings shifted one level (the issue is
  the h1); `media` external is a link, never a remote image.
- Media to attachments: an ADF media node names a media-services file (a uuid, not the REST
  attachment id) and its file name (`attrs.alt`): matched to the issue's `attachment` field by
  name, the newest of a name winning. A downloaded image is `<img data-asset="att<id>">`; one not
  downloaded is a link to `<site>/rest/api/3/attachment/content/<id>`; no match is `[attachment:
  name]`.
- Attachments section, newest first: name, size, author; an image shown in the text says so, a
  downloaded image the text does not show is a figure in the list, the rest are links.
- Images (`lib/images.js`): raster types only (png, jpeg, gif, webp, checked by magic number on
  the bytes), newest first, at most 15, each at most 700 KiB raw (716,800 bytes: a dataUrl of at
  most 955,759 chars, under 1,000,000), all dataUrls at most 7.5 MiB;
  an attachment without a size is budgeted at the maximum. Downloads 3 at a time, the open waits at
  most 10 s for them; none starts after that, the running ones finish into the cache (20 s each at
  most) for the next open. With the cached copy (Jira unreachable) only cached images show.
- Download: `client.attachment(id)` builds the URL from the id (digits only) on the client's own
  base (site, or the gateway for a scoped token), never from a `content` link in a response; Jira
  answers 303 to its media host with a signed address, which `guardedGet` follows without the
  token (the rule of jirasite.py's `download`; stricter: once dropped the token never comes back on
  that chain), https only, at most 3 redirects, the body read with a byte limit.
- Cache: `<dataDir>/images/<site hash>-<id>.img` (0600, the folder 0700), at most 300 files and
  64 MiB, least recently used first.
- Size: at most 2,000,000 bytes of HTML; a description over 1 MB of
  markup becomes its plain text; comments that do not fit give way oldest first, with a line.
- The window (0.9.0) gets the HTML and the images as data URLs in the kit's state, chunked under the
  page message cap (1,040,384 chars of JSON); the kit's `renderDocument` keeps only its allow-list again
  (second line of defence) and sets an image only from a `data:image/...` asset. Since 0.9.0 the header
  card is folded (`fold`): the h1, the key facts, then `<details><summary>More details` with the rest.
- The window's look (0.11.0, `issueDocument({ window: true })`, the mail window mock-up's issue view): the head comes
  back apart as `head` (`div[data-part=issue-head]` with `p[data-part=issue-key]`, the `h1` title and
  `div[data-part=issue-meta]`: the status pill, priority, assignee, reporter, then `<details>` More details) and the
  page renders it as its own document above the mail banner, so the banner sits between head and body without a node
  of the page inside the body the notes count text in. The body: `h2` Description / Activity / Attachments (drawn as
  small uppercase labels), comments as `div[data-part=comment-<id>]` rows with `span[data-part=avatar-<0..5>]`
  initials and `p.meta`, New ones `.new` with `span[data-part=new-tag]`. The kit keeps no new classes, so the
  page's CSS hangs on these `data-part` names. The service's `document()` for other plugins keeps the card layout.
  Sprint: the client looks up the site's Sprint field once (`/rest/api/3/field`, schema custom
  `com.pyxis.greenhopper.jira:gh-sprint`; a failed lookup is tried again after 30 minutes) and adds it to the full
  read's fields; `raw.sprint` is the active sprint's name (else the next, else the last), shown on the meta line.
  Dates in the window are relative ("2h ago", "yesterday", "Nov 3"; `relTime`, the page banner's `ageText` says
  the same), and the person's own comments, assignee and reporter read "You". The open drawer pushes the column
  (the kit's `cc-kit-drawer-pushed` on the root, above 700 px wide). Notes are the kit's with `word: 'issue'` and
  the viewer's access ("You" on one's own); the whole-issue note is Notes' own foot field (no "+ Note for Claude"). The drawer stays as it was over a Post's re-read
  (loading, then the issue: the page keeps its state across the Loading…). The banner's See … centres the entry and
  flashes an amber outline that fades in about 1.4 s. Mark unread (the header's ◉) shows "Marked unread" at the foot
  of the window, on the screen that clicked only (`{ type: 'toast', text }` to that view's copies).
- `ccc jira show`, Discuss, New session and triage keep the plain text (`readableText`,
  `triageText`).

## The jira service (major 1: 0.5.0; `openIssue` since 0.9.0, its `from` since 0.11.0)

`ctx.services.provide('jira', { site, issue, document, openIssue })` in activate. The first consumer is
bronos.gmail (Jira mail: triage hints, the issue below the mail); any plugin of the project can
use it. A call is a plain call inside the plugin host (`ccc guide api`, services: no rate, size or
time limit from the app), so this plugin checks and caps its callers itself (`lib/service.js`):

- `site()` -> `{ ready, openFrom, site, senders, account }` (`openFrom: true` since 0.11.0, so a caller tells this Jira from
  an older one, which ignores `from`; `account` `{ accountId, displayName }` once a
  poll or a lookup read `myself`, else null; not configured: `ready: false`, `senders: []`,
  `error`). Never rejects; reads nothing from Jira.
- `issue(key, { maxAgeMs? })` -> `{ key, summary, status, category, done, priority, type,
  assignee, mine, lane, url, updatedAt, source, at }`. `maxAgeMs` (default 300,000, clamped to
  15,000..3,600,000) is how old an answer may be: the last poll's search header when the poll is
  that recent and lists the key (`source: 'poll'`, no request), else the service's own cache of
  earlier answers (300 keys, least recently set out), else `GET /rest/api/3/issue/<key>?fields=`
  the search's header fields only (no comments, no changelog; `source: 'fetch'`). Two calls for
  one key at once share the request. 404 / 403 answers are cached as the error for 5 minutes;
  network failures and refusals are not. `lane`: the panel row's lane, else `statusLane` when
  the issue is the person's, else null. A settings change empties the cache.
- `document(key, { maxHtmlBytes?, maxImages?, maxImageChars?, waitMs? })` -> `{ key, title, url,
  html, aside, assets, stale? }`: `fullIssue` (fresh read, cached copy on failure) and `issueView`
  with the details column (the styled document 0.8.0's reviewer showed). The options can only lower the
  plugin's own budgets (2,000,000 bytes, 15 images, 7.5 MiB of data URLs, 10 s wait): `issueDocument`
  takes `maxBytes` (the description at most half of it, else its text, else a note), `selectImages`
  / `gatherImages` the image count and total. Not marked read: another plugin showing the issue is
  not the person opening it here.
- Keys: a string of at most 64 characters with the `issueKey` shape (`[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9}`,
  upper-cased), else `jira: not an issue key`. Options must be an object.
- Limits: lookups that reach Jira (myself + header) at most 2 at a time, 20 waiting, 30 started a
  minute; documents 1 at a time, 3 waiting, 6 a minute. Past that a call is refused at once (`jira:
  busy ...`, `jira: too many ... a minute`), with a log line naming `ctx.services.caller()` (read
  before the method's first await). Errors are thrown as `jira: <message>`; the client's messages
  carry no token.
- `openIssue(key, { reply? })` (0.9.0) -> `{ opened: true }`: the issue window as a row click opens it
  (focused when open); `reply: true` (exactly) selects Reply when writes are on. For another plugin's "Open
  issue" (Gmail). Errors as `jira: <message>`. The service stays major 1 (spec-review S12): every consumer
  declares `jira: 1`, and a major 2 would make the app refuse it (`version-mismatch`). `openIssue` is optional:
  a service handle answers every method name, so `typeof` cannot tell; a Jira plugin before 0.9.0 refuses the call
  with `service "jira" (plugin bronos.jira) has no method "openIssue"`, which the caller takes as absent (Gmail
  and Calendar then open the issue's browse URL). `from` (0.11.0, section "Opened from a mail") -> `{ opened: true,
  from: true }` when taken, plus `focused: true` when a window of the same item was open and only focused (Gmail keeps
  its earlier facts about that open, Inbox's keep, only then). Windows opened for a caller count against this plugin's overlay limits (3 open, 10
  started a minute); a refusal rejects and Gmail opens its own window.
- Not configured: `issue`, `document` and `openIssue` reject with `jira: the Jira plugin is not configured in
  this project (<missing fields>)`.

## Full items for other plugins (inbox-feed `content`)

The `inbox-feed` provider declares the optional feature `content` (contract: Inbox's `docs/design-v2.md`;
the summariser plugin `bronos.fm` calls it). `content(key)` answers `{ rev, parts, images? }` or null.

- **Scope**: only an issue the feed lists (the Done lane and unknown keys are null), only for the `rev` the
  feed last told (`feedSt.sent`, never the view's: a view rebuilt before the feed's next event names a rev
  Inbox never saw): the lean read's `updated`, cut by the same `feed.issueRev`, must equal it, and no
  comment read may be newer than that `updated` (the comments page is a second request), else null and
  the next poll's `item` brings the new rev.
- **The read** (`client.issue(key, signal, { changelog: false, lastComments: 10 })`): no `expand=changelog`
  and no changelog page; the comments Jira embeds, plus one `/comment` page from `startAt = total - 10`
  when they do not reach the end. At most two requests (plus pictures not in the image cache).
- **Parts** (`lib/content.js`): the description (from the reporter, at the creation), then the last 10
  comments, oldest first; `self: true` on the signed-in account's own. Each cut at its end (the
  description 10,000, a comment 4,000), then the oldest after the first dropped whole until 50,000. No
  words at all answers `{ rev, parts: [] }` ("nothing to read": the caller uses the title at once); null
  always means "not now" (the caller retries).
- **Pictures**: the newest 4 raster attachments within 700 KiB (`selectImages`), from the image cache
  or downloaded until the deadline (`gatherImages` with `keepBytes`), the type the bytes are (sniffed),
  whole (`isWhole`: PNG ends with IEND, JPEG with FF D9, GIF with 3B, WebP's RIFF size is the length
  minus 8; a truncated one is dropped alone), each copied into its own `Uint8Array` (a Buffer can be a view on Node's shared pool, and the
  registry's `structuredClone` copies the whole `ArrayBuffer`).
- **Bounds**: `LIMITS.content` (1 at a time, 30 a minute, queue 0); 20 s for the whole call
  (`io.contentWaitMs` in the suites), the reads aborted at the deadline; null while not configured, while
  the last poll was refused (`auth`) or rate limited (`rate`), and after a 429 on a content read until
  its Retry-After (else 60 s), checked again before each picture download. The deadline and the limiter
  come before the wait for the stored state (`ready`), which is raced against the deadline, so a stalled
  start holds one caller at most. When the call answers, its controller is aborted (nothing of it runs on).
  Pictures are read from the issue window's cache but never written to it. A failure logs one line,
  `content of <key>: <kind> <status>`, never the error's text (it carries Jira's response body). None of
  it touches `S.error`, the poll's schedule or the feed's state.
- **The setting** `shareFullItems` ("Let other plugins read full items", project, default on): off
  leaves `content` out of `features()` and answers null; a change forces a `sync`, the one event after
  which a reader reads `features()` again. It covers the Inbox feed only: the `jira` service (`issue`,
  `document`, for a plugin that opens a Jira link, such as bronos.gmail) hands issues out whatever it says.

## Writing to Jira (0.8.0)

A comment and a status change on one issue, together or alone. The person writes from the Reply tab of the
issue window (0.8.0: a separate reply page);
Claude (any `ccc` caller) prepares one with `ccc jira update`, and with `writes: draft` the person makes the
final decision there.

Why the plugin decides and not Claude's side (agreed 2026-11-24): issue text reaches Claude (Discuss,
`ccc jira show`, triage), so a description can say "close this ticket". A skill is advice the same text
competes with; Claude Code's permission rules (`Bash(ccc jira update:*)` as ask) are a good extra layer per
project but are walked around by `sh -c` or a script and skipped in auto and bypass modes. The setting is
read in the plugin host on every call, for every caller: `CliCall.tabId` tells a Claude tab, but a Claude
that unsets its token looks like the person's shell, so the rule is "ccc drafts, the window writes", not
"Claude drafts". Not a boundary (Claude runs as the person's OS user, and could call the REST API with the
token if it found it); it keeps a prompt-injected Claude from writing to Jira unseen.

### Jira calls (`lib/client.js` gets its first non-GET methods)

- Comment: `POST /rest/api/3/issue/<KEY>/comment` with `{ body: <ADF> }`. The text is plain: a blank line
  starts a paragraph, a single newline is a `hardBreak`; nothing is parsed as markup and there are no
  mentions (they need account ids). At most 32,000 characters (Jira's limit is 32,767), refused before the call.
- Transitions: `GET /rest/api/3/issue/<KEY>/transitions?expand=transitions.fields`, read fresh each time
  the Reply tab is first opened or a Move is about to run (workflows differ per project and per status). A transition
  with a required field that has no default (a resolution screen) is listed but disabled, with "needs
  fields: open in Jira". `POST /rest/api/3/issue/<KEY>/transitions` with `{ transition: { id } }`.
- Same guards as the reads: the client's own base only (site or gateway), https, no redirect followed on
  a write, the key checked as `[A-Z][A-Z0-9_]+-[0-9]+`. A 403 says the token may not write ("a scoped
  token needs write:jira-work"); a 400 shows Jira's `errorMessages` / `errors`, cut.
- Order when both are asked: the comment first, then the transition, so a comment that explains a move
  is never missing after it. Each step reports on its own: a failed transition after a posted comment
  says so, and the form keeps the status choice for a retry (the comment box is cleared, it is posted).
- After a write: the issue is read again (store and lanes), its seen mark set to the new `updated` (the
  person's own change is never unread; unread already ignores the person's own comments), and the feed
  emits its item. The `jira` service gets no write methods (Left out).

### The Reply tab (0.9.0; 0.8.0's reply page, folded into the issue window)

- Opened by the panel row's Reply button (hover, like Discuss), by choosing the tab, and by `ccc jira
  update` in draft mode (D7: a draft opens Reply). Not offered when `writes` is `off`. No toolbar Reply or
  send button any more: Post is in the tab.
- As the mail window mock-up's Reply: "Comment on KEY", the comment box, then Status (the issue's own status
  first, meaning keep it, then each transition's target status, the transition's name after it when it says
  something else), and one button pinned at the drawer's foot, its label from the choice: Comment, Move, or Comment
  and move; disabled while nothing would happen. The count shows only past 90% of the limit. Ctrl/Cmd+Enter does not send: the click is the decision.
- One form per issue, held by the host (at most 50, the oldest untouched one evicted), not by a page: kept
  over Esc and shown again when the issue is reopened. Synced to every owner and write copy: an `edit`
  from a copy sets the form (last write wins, a version `v` counts changes) and goes to the other copies;
  the typing copy gets `own: true` and keeps its own fields. "Edited" means any copy typed.
- Post: accepted only from `from.access` owner or write (a missing `from` refuses), with writes on, the
  form loaded and not busy, and only when the values the copy sends equal the form. The messages of one
  port are ordered, so a copy's own edits arrive before its Post; a Post made on words another copy or a
  draft has changed meanwhile writes nothing ("the draft just changed"). This replaces 0.8.0's
  toolbar-collect revision check.
- A draft from `ccc` is marked "✎ Draft from Claude" with the tab's name when the caller was a Claude tab
  (`CliCall.tabId`, the app's own value), else "✎ Draft from ccc". A new draft replaces an untouched form;
  an edited (or busy) one refuses it ("the person is editing a reply to <KEY>: their words were left
  alone"). A fill is applied only when `v` did not change during its reads, so typing during a draft's read
  wins.
- An Ask answer never fills Reply: the page sets the comment box only from the host's `reply` message
  (`replyFields`, `panels/replylogic.js`).
- Moved meanwhile: the Post re-reads the transitions; when the chosen one is gone, nothing is written (the
  comment neither), the list refreshes and the tab says the status changed.
- The owner and write guests (Oleg, 2026-11-25: "with write access, yes"): the plugin is hidden from
  guests unless shown; even shown, a read guest gets no Reply tab, no form and no draft, and the host
  refuses its Post by `from.access`.

### `ccc jira update <KEY> [--status <name>] [-]`

- The comment comes on stdin with `-` (bounded like every plugin command's stdin), the status by
  transition name or target status name, case-insensitive. Either may be left out, not both.
- `draft`: fills Reply in the issue window with both, opens the window on Reply and answers at once, without waiting for the
  person (plugin commands are bounded to 30 s): "Draft opened for <KEY>: the person posts it." A
  status that matches no transition, or a disabled one, still opens Reply with Keep status and a
  line naming what was asked and what is possible; the answer says so too.
- `direct`: writes (comment, then transition) and answers what happened step by step; an unknown or
  disabled status is refused before anything is written, with the list of possible ones.
- `off`: refused, "writing is off for this project (setting: What ccc jira update does)".
- Exit codes: 0 done or draft opened, 1 refused or failed. The guide topic (`ccc jira help`) says the
  person decides in draft mode, so Claude should not repeat the call to make it happen.

## CLI

`ccc jira status` (site, account, last poll, counts per lane, errors), `ccc jira refresh`,
`ccc jira list [lane]`, `ccc jira show <KEY>` (the readable text), `ccc jira read|unread <KEY>`,
`ccc jira update <KEY> [--status <name>] [-]` (0.8.0, section "Writing to Jira"; the only one with
stdin), `ccc jira help`.

## Left out of v1

The `jira` service has no events (a consumer asks again when it needs to; bronos.gmail caches its
answers with a TTL), and no write methods: other plugins (Autopilot) would draft the same way, a later
version.

Jira Server/DC (PAT), OAuth. Writes beyond a comment and a transition (fields, assignee, mentions,
restricted comments, a transition's own fields). Since 0.2.0 attachments
are shown (images inline, the rest as links) but not scaled down: a picture over 700 KiB is a
link.

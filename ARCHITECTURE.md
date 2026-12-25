# Playmist — Living Architecture Document

> **How to use this doc:** read top-to-bottom once to build a mental model, then use it as a map when you need to trace a specific flow. **Keep it alive:** whenever a feature ships, update the relevant section (or ask Claude to — "update ARCHITECTURE.md for the change we just made"). A stale architecture doc is worse than none.
>
> Last full review: **2026-07-08**

Playmist is a mobile gaming platform: one Android app containing a catalog of web-technology games, glued together by a shared identity, a credits economy, daily engagement loops, and a developer portal that lets external studios submit games. Two codebases:

| Codebase | Path | GitHub | What it is |
|---|---|---|---|
| **Backend** (`play_mist`) | `gaming_backend/play_mist` | `starxweb610/play_mist` | Node/Express monolith: mobile API, public website, developer portal, admin panel, MySQL, R2 storage |
| **Mobile app** (`gaming_app`) | `gaming_app` | `starxweb610/playmist_app` | React 18 + Vite web app wrapped in Capacitor 6 for Android, with custom Kotlin plugins for game playback |
| **Developer Hub** (`playmist-developer-hub`) | `playmist-developer-hub` | — | The developer portal as an Android app, plus the Test Lab that runs a build exactly as the player app does (§5.8) |

---

## 1. System overview

```
                        ┌─────────────────────────────────────────────┐
                        │                PRODUCTION VPS               │
   Android app          │  (Ubuntu · ssh cgpixels-vps · 69.62.75.88)  │
  ┌────────────┐        │                                             │
  │ React UI   │ HTTPS  │  nginx (80/443, playmist.app)               │
  │ Capacitor  ├────────┼──► pm2 app "playmist" · Node/Express :3798  │
  │ Kotlin     │        │        │            │                       │
  │ plugins    │        │        ▼            ▼                       │
  └─────┬──────┘        │   MySQL 8        cron (deploy user)         │
        │               │  playmist_db      hourly smoke monitor      │
        │  game ZIPs,   └─────────┬───────────────────────────────────┘
        │  thumbnails             │ S3 API
        ▼                         ▼
  ┌──────────────────────────────────────────┐     External services:
  │ Cloudflare R2 bucket "playmist" (public) │     · Firebase FCM (push)
  │  games/ images/ developers/              │     · AdMob (interstitial + rewarded SSV)
  │  developer-submissions/ -previews/       │     · Google Play Games Services (identity)
  │  playmist_data_backup/ (DB dumps)        │     · Hostinger SMTP (support@playmist.app)
  └──────────────────────────────────────────┘
```

The backend is a **single Express process** serving four distinct surfaces (§3). The app is a **single-page React app** rendered inside an Android WebView; games themselves are separate WebGL builds downloaded from R2 and served locally on the device (§6.4).

---

## 2. Production topology & environments

- **Domain:** `https://playmist.app` → nginx → `localhost:3798`.
- **Process:** pm2 app **`playmist`** running as the **`deploy`** user in `/var/www/play_mist`, tracking `origin/main` of `github.com/starxweb610/play_mist`.
- **Database:** MySQL 8.0, prod DB name **`playmist_db`** (local dev DB is `playmist` — the name comes from `.env`).
- **Compression:** Express answers with brotli or gzip, whichever the client accepts (`compression` in `server.js`). Compressed Unity files (`.gz`, `.br`, `.unityweb`) are sent as they are with the matching `Content-Encoding`, here and on R2, so browsers unpack them natively (`utils/contentEncoding.js`). Builds uploaded to R2 before this keep their old headers until they are uploaded again.
- **Storage:** one Cloudflare R2 bucket `playmist`, publicly readable via `R2_PUBLIC_URL` (a `pub-….r2.dev` URL). All game builds, thumbnails, screenshots, and DB backups live here (backups use random URL suffixes since the bucket is public).
- **Local dev:** `npm run dev` (nodemon) on port `3002`; the app's Vite dev server points at it via `VITE_DEV_HOST`.

---

## 3. Backend: the four surfaces

Everything routes through `server.js`, which mounts four routers. Knowing which surface you're in tells you the auth model and where to find the code.

| Surface | Mount | Router | Controllers | Auth | Consumers |
|---|---|---|---|---|---|
| **Mobile API** | `/api` (+`/api/v1`) | `routes/api.js` | `controllers/api/*` | JWT Bearer (`middleware/auth.js`) | Android app |
| **Public website** | `/` | `routes/index.js` | `controllers/publicController.js` | none | visitors, SEO |
| **Developer portal** | `/developer` | `routes/developer.js` | `controllers/developer/*` | session (`middleware/developerAuth.js`) | external game studios |
| **Studio app API** | `/api/dev/v1` | `routes/devapi.js` | `controllers/devapi/*` + the portal's own | developer JWT (`middleware/devApiAuth.js`) | Playmist Developer Hub |
| **Admin panel** | `/sitehandler` | `routes/sitehandler.js` | `controllers/sitehandler/*` | session (admins table) | you |

**Boot sequence** (`server.js`): load `.env` → register crash handlers (append to `crash.log`, process keeps running) → helmet/CORS/sessions/flash/static → mount the four routers → `runMigrations()` from `utils/migrate.js` (all idempotent `CREATE TABLE IF NOT EXISTS` / add-column-if-missing — **restarting the app IS the migration step**) → `listen(3798)` → start the daily DB backup scheduler (`utils/backupScheduler.js`).

**Directory map:**

```
server.js               boot + middleware + router mounts
routes/                 api.js · index.js · developer.js · sitehandler.js
controllers/
  api/                  mobile API: authApi, gamesApi, streakApi, challengeApi,
                        dailyPickApi, achievementsApi, adsApi, analyticsApi,
                        notificationsApi, ticketsApi
  developer/            portal: auth, dashboard, projects, submissions, knowledge,
                        builder (in-browser IDE, §5.7)…
  sitehandler/          admin: games, users, developers, submissions, tickets,
                        analytics, notifications, genres/tags, settings…
  publicController.js   website pages
middleware/             auth.js (JWT verify) · developerAuth.js (session gate)
config/                 database.js (mysql2 pool) · r2.js (S3 client + helpers)
                        · upload.js (multer) · schema.sql
utils/                  achievements.js (XP/levels/grants) · gpgs.js (Google verify)
                        · fcm.js (push) · gameLive.js (publish announcements)
                        · mailer.js + emailTemplates.js · migrate.js · dates.js
                        · images.js · format.js · backupScheduler.js
                        · builderFs.js (Game Builder path trust boundary)
                        · builderZip.js (template ZIP validate/extract/pack)
scripts/                deploy.sh · smoke-test.js · smoke-monitor.js · backup-db.js
                        · sync-db.js · create-admin.js · check-db.js
views/                  EJS: site pages, developer portal, sitehandler admin
db/playmist.sql         ⚠ historical snapshot — the live schema is defined by
                        utils/migrate.js + /api/health migrations, not this file
```

---

## 4. Identity, auth & the database

### 4.1 Player identity (mobile app users)

- **Registration is username-only** (`POST /api/v1/auth/register`) — no password, no email. The app auto-generates/asks for a handle on first run. Response includes a 1h **access token** and 7d **refresh token** (JWT, secrets in `.env`).
- **Durable identity via Google Play Games** (`POST /api/v1/auth/gpgs`): the app exchanges a PGS server auth code; `utils/gpgs.js` verifies it with Google and anchors the account to `gpgs_player_id`, so users survive reinstalls/device changes. (Built June 2026; needs Play Console OAuth config to be fully live.)
- **Account deletion** (`DELETE /api/v1/user/account`, `authApi.deleteAccount`): the app's Profile Settings → Delete account. Deletes the `users` row in a transaction; per-user tables cascade, analytics/tickets/feedback are unlinked (`user_id = NULL`), a custom R2 avatar is removed. `/auth/refresh` rejects tokens of deleted users (403). The smoke test exercises it on its throwaway user.
- **Web QR pairing** was removed 2026-12-11 (endpoints and app code). The `web_link_sessions` table is left in place, unused.
- A dead refresh token (4xx) means "re-register"; network/5xx means "keep session, retry" — the app distinguishes these deliberately.
- **Voluntary email linking** (`controllers/api/profileApi.js`): users may link an email from Profile Settings — 6-digit OTP (SHA-256 stored, 10-min expiry, 60s resend cooldown, 5 attempts) mailed via the shared mailer, verified emails unique across accounts (blocks reward farming). First verification grants the **"The Activist"** achievement (500 XP + 300 credits, once per account). Registration stubs (`<username>@playmist.local`) are never exposed to clients. Same controller: display name/bio updates and custom avatar upload (jpeg/png/webp ≤5 MB → R2 `avatars/`, replaces previous custom upload). **Avatar precedence:** a custom-uploaded picture (R2 `avatars/` prefix) always wins — the PGS portrait syncs in `gpgsAuth` and `gpgsSyncAvatar` (the latter runs silently on every app open) skip accounts with a custom avatar.

### 4.2 Developer & admin identity

Classic email+password with bcrypt, stored server-side in express-session — persisted in the MySQL `sessions` table (`utils/sessionStore.js`), so restarts and deploys don't log anyone out. Login regenerates the session id and honours a same-site `?next=` path. Developers verify email via a code (`utils/mailer.js` → Hostinger SMTP). Admins are created via `scripts/create-admin.js`. Developers can be banned by admins.

### 4.3 Database tables (grouped by purpose)

| Group | Tables | Notes |
|---|---|---|
| Players | `users`, `user_email_otps` | username (immutable), `display_name`, `bio`, email (+`email_verified`), `credits` (default 1000), `xp`, `level`, `current_streak`, `longest_streak`, `last_streak_date`, avatar, `gpgs_player_id`; OTP table holds one pending email code per user |
| Economy | `credit_transactions`, `iap_purchases` | every credit movement; `source` ∈ game/ad/streak/achievement/challenge/welcome/other/shop/purchase/refund; negative `credits_used` = credits granted. `iap_purchases`: one row per Google Play purchase token (UNIQUE `token_hash`), with what it granted and any refund; plus `users.ads_free_until` (§5.10) |
| Catalog | `games`, `genres`, `tags`, `game_tags`, `game_screenshots`, `game_ratings` | `games.type` ∈ webgl (mini) / premium; `credits_cost`, `zip_url`, `size_bytes` auto-computed from the uploaded ZIP |
| Coming Soon | `games.release_stage` + `expected_release` / `coming_soon_rank` / `demo_*`, `demo_feedback` | `release_stage` ∈ live / in_development (§5.5); demo build columns are separate from the real build's |
| Engagement | `daily_picks`, `daily_challenges`, `user_challenge_completions`, `achievements`, `user_achievements` | challenge auto-generated per weekday; achievements seeded in `/api/health` |
| Developers | `developers`, developer games/submissions, knowledge notes | submission lifecycle in §5.3 |
| Comms | notifications, push tokens, `tickets`, `ticket_replies`, `feedbacks`, `newsletter_signups` | |
| Game Builder | `builder_template_categories`, `builder_templates`, `developer_builder_workspaces` | admin template catalogue (ZIPs in R2) + one extracted workspace per project on local disk (§5.7) |
| Analytics | `analytics_app` (app opens), `analytics_games` (game plays) | play counts and DAU derive from these |
| Player social | `user_follows`, `user_follow_requests`, `user_follow_notifications`, `user_game_activity` | accepted follows between players, and follows waiting for approval; one row per (player, game) with `last_played_at` / `play_count`, feeding Recent Players and play history (§5.9). Separate from `developer_follows` (§5.6) |

---

## 5. Backend: core flows

### 5.1 The daily engagement loop (why users come back)

1. **App open** → `POST /api/analytics/app-open` (DAU) and `POST /api/v1/user/daily-checkin` (idempotent per day).
2. **Check-in** (`streakApi.js`) pays **50 credits + 30 XP**, multiplied at streak milestones: ×1.5 at 3 days, ×2 at 7, ×4 at 30. Grants streak achievements. Missing a day resets `current_streak`.
3. **Daily challenge** (`challengeApi.js`): auto-created per weekday from 7 templates ("play 2 mini games", "play 1 premium + 1 mini"…). Progress is computed from `credit_transactions` with `source='game'` — i.e. real game launches. Claim pays 100–250 credits + XP. *Deliberately cross-game: it routes players between titles.*
4. **Daily pick** (`dailyPickApi.js`): admin-curated free game of the day; `deductCredits` consults `isTodaysDailyPick()` server-side and charges 0.

### 5.2 Game launch & the credits economy

`POST /api/v1/user/deduct-credits { gameId }` (`authApi.deductCredits`) is the heart of the platform:

1. Look up the game's cost (`credits_cost`, defaulting to 25 for premium / 5 otherwise); override to 0 if it's today's daily pick.
2. **Atomic conditional UPDATE** (`WHERE credits >= cost`) prevents double-spend; failure returns 400 "Insufficient credits" with the balance.
3. Insert a `credit_transactions` row (`source='game'`).
4. Grant play-count achievements (first_game, games_5, games_25, first_premium, daily_pick) — each pays XP + credits *in the same response* (`newAchievements[]`, camelCase fields like `creditsReward`).
5. Return `{ success, balance, cost, freeToday, xp, level, newAchievements }`.

**Faucets & sinks:** credits enter via welcome bonus (1000), streaks, challenges, achievements, rewarded ads and Energy packs bought in the app (§5.10); they exit only via game launches. XP has no sink — every 500 XP = 1 level (`utils/achievements.js`).

**Rewarded ads** (`adsApi.js`): AdMob **server-side verification** — Google's servers call `GET /api/v1/ads/ssv-callback` with a signature; `ad_transaction_id` is UNIQUE for idempotency. The client never grants itself credits. The 20-a-day cap counts the day's Energy gains excluding `source='purchase'`, so buying Energy never uses up the ad allowance.

### 5.3 Developer submission pipeline (the supply side)

```
signup + email verification → create project → upload game ZIP
   → ZIP stored in R2 developer-submissions/ → status: pending review
   → admin reviews in /sitehandler (preview build in developer-previews/)
   → approve: ZIP extracted/published to games/ in R2, games row created/updated,
     size/version auto-computed → status emails to the developer at every step
   → game goes live → push notification + email announce (utils/gameLive.js)
```

Rejections carry a reason (emailed). Admins can ban developers. Knowledge-sphere notes written by developers also go through admin approval. Real stats flow back: plays from `analytics_games`, rating from `game_ratings`, size from the ZIP.

### 5.4 Ratings, notifications, support

- **Ratings:** the app prompts every 6th launch of a game; `POST /api/v1/games/:id/rate` (1–5, one per user per game); averages surface in the catalog and to developers.
- **Push:** app registers its FCM token (`POST /api/v1/push-token`); `utils/fcm.js` + `firebase-service-account.json` send pushes (e.g. new game live); `GET /api/v1/notifications` is the in-app inbox.
- **Support:** `POST /api/tickets` from the app; admins reply in `/sitehandler`; `GET /api/v1/user/tickets` shows the thread.

---

### 5.5 Coming Soon & playtest demos (in-development titles)

A game's lifecycle is a **separate dimension from visibility**: `games.release_stage` ∈ `live` | `in_development`. Everything about this feature follows from one containment rule.

**Server side.** In-development games are forced `is_active = 0` by `gamesController.postUpdate` — which keeps them out of `/all-games`, `/latest-games`, `/popular-games`, the public website, the sitemap and the daily pick, all of which already filter `is_active = 1`. They are served *only* by `GET /api/v1/coming-soon-games` (`ORDER BY coming_soon_rank`, hard `LIMIT 5`). That list payload carries **no build URLs and no price**; `GET /api/v1/coming-soon-games/:id` is the only endpoint that ever returns `demoZipUrl`, and only when a demo is published.

**App side.** The mirror rule: coming-soon games are held in their own `comingSoonGames` state and never passed to `setAllGames()`/`setGames()`. Since every other surface — search, Premium/Mini tabs, My Games, see-all lists, "more like this", the featured carousel — renders from `games`/`ALL_GAMES`, that single boundary confines them to the Dashboard rail with no per-screen filtering. Guarded by `src/data/comingSoonContainment.test.js`, which fails CI if a future edit merges the lists or references `comingSoonGames` outside its four allowed files.

**Demos.** Uploaded separately (`/sitehandler/games/:id/upload-demo` → R2 `games/demo/<slug>/`, own `demo_*` columns), so publishing a playtest build never touches the real `zip_url`/`version`/`size_bytes`. `deductCredits` gates the launch: a non-`live` game requires `demo_enabled` + `demo_zip_url`, else 403 — the single server-side chokepoint no client can bypass. Demos always cost **0**, and their sessions are logged with `source='other'` rather than `'game'`, because daily-challenge progress and the play-count achievements both count `source='game'` rows and a free unlimited demo would otherwise farm them. On device the build extracts under `demo-<id>` with its own `pm_demo_version_<id>` key, so it can't collide with the finished game once that ships under the same id.

**Feedback.** After a demo session ≥90s, the native `resume` listener opens `DemoFeedbackModal` (alongside, and mutually exclusive with, the rating prompt). One `demo_feedback` row per (game, user, `demo_version`) — upsert, so a new build asks again and a re-submit edits; +200 credits / +100 XP granted once per version. Read at `/sitehandler/games/:id/demo-feedback`, grouped by version, with CSV export.

---

### 5.6 Developer profiles & community (the social layer)

The developer portal doubles as a small social network for indie developers. Every developer has a public profile at **`https://playmist.app/@handle`** listing their published games and public projects — one link to share for developers without their own website. Developers can follow each other and comment on games.

- **Handles** (`utils/handles.js`): `^[a-z][a-z0-9_]{2,29}$`, stored lowercase; reserved route/brand words and a token-aware profanity check. The UNIQUE index `uniq_developer_handle` is the real uniqueness guarantee (the availability check is advisory). Auto-generated from name/studio at signup (and backfilled by the migration); editable on `/developer/profile`, then locked for 14 days. Old handles move to `developer_handle_history`: old links 301 to the new handle and nobody else can claim them.
- **Public pages** (`routes/profiles.js` → `controllers/profilesController.js`, no login): `/@:handle`, `/@:handle/followers|following`, `/@:handle/projects/:id`, `/@:handle/projects/:id/docs/:docId`. Banned developers 404. Profiles with a live game or public project go into the sitemap; empty profiles are `noindex`.
- **Games on a profile** come from `games.developer_id` — set when a submission is approved, re-assignable by admins ("Developer Profile" on the game detail page), backfilled once from `developer_submissions`. Only `is_active = 1` games are listed. Public game pages show a "Made by" credit.
- **Project sharing**: `developer_projects.is_public`, toggled under Overview → Sharing (`PUT /developer/projects/:id/visibility`). Anyone can then read the storyboards, tasks and documents; task comments stay private. Every public query filters on `is_public = 1` *and* the owner's id — no code path loads a private project and checks afterwards.
- **Doc HTML is sandboxed**: doc bodies are developer-authored HTML, so `/docs/:docId/content` serves them under `Content-Security-Policy: sandbox …` (opaque origin, no scripts) and the page embeds that URL in `<iframe sandbox>`. ⚠ Never render doc HTML inline on a public page — that would be stored XSS against every visitor.
- **Social**: `developer_follows`; `game_comments` (plain text ≤1000 chars, control/bidi characters stripped, rendered escaped; deletable by the author or the game's developer; comments by banned developers are hidden). JSON API under `/developer` (`controllers/developer/socialController.js`), rate-limited per account. `/developer/community` = feed (new games + public projects from people you follow, comments on your games), discover, followers/following.
- **Profile layout**: sections render only when non-empty, in the order *Play Mist Games → Projects → External Portfolio*; with none, visitors see "This developer has not published any game/project/portfolio yet…".
- **External Portfolio** (`developer_portfolio_items`, `utils/portfolio.js`, `controllers/developer/portfolioController.js`, portal page `/developer/portfolio`, public page `/@:handle/portfolio/:id`): games shipped *outside* Play Mist. Image required (WebP, R2 `developers/portfolio/<devId>/<random>-<hash>.webp`), name, description ≥200 chars, optional trailer and store links; max 24 per developer, drag to reorder. The trailer field accepts a YouTube/Vimeo URL **or pasted embed code**, but only the provider + validated id are stored and the player URL (`youtube-nocookie.com` / `player.vimeo.com`) is generated server-side — pasted markup is never rendered. Store links must be https on that store's own domain (play.google.com, apps.apple.com, store.steampowered.com, *.itch.io, drive.google.com).
- **Cover image**: `developers.header_url` via `POST /developer/profile/header` → `toWebp(…, 'header')` → R2 `developers/headers/`. Profile also has `headline` and `website_url` (http(s) only).
- **Hardening that shipped with this**: `SameSite=Lax` session cookie; `blockCrossSite` rejects `Sec-Fetch-Site: cross-site` mutations on `/developer`; unauthenticated `fetch` calls get `401 { sessionExpired }` + `X-Session-Expired` instead of a 302 to the login page (that redirect, after a restart wiped the in-memory sessions, caused the storyboard "Cannot read properties of undefined (reading 'cover_url')" crash), and the portal shows a "log in in a new tab" banner rather than discarding unsaved work; `app.set('trust proxy', 'loopback')` so rate limits key on the real client IP behind nginx.

### 5.9 Player social (search, follow requests, recent players, "now playing" pushes)

Players of the mobile app can see who else plays a game, find each other by name, @username or email, open each other's profiles, ask to follow (the other player accepts), and get a push when someone they follow starts a game. Code: `controllers/api/socialApi.js`; tables created at startup by `utils/socialSchema.js` (and in `config/schema.sql`).

- **Plays**: `POST /api/v1/games/:id/played` (JWT) is sent by the app once a session has started. It upserts `user_game_activity` (`last_played_at = NOW()`, `play_count + 1`). It is separate from `/api/analytics/game-play`, which takes `user_id` from the body without auth and dedupes to one row a day, so it can't be trusted to send pushes in someone's name. On first creation the table is backfilled from `analytics_games`.
- **Which plays count**: only catalogue games (`is_active = 1 AND release_stage = 'live' AND is_sandbox = 0`). Demos and Test Lab builds are accepted and ignored. Test Lab accounts (`is_test_account`) and deactivated users never appear in lists, counts or profiles, and never trigger pushes.
- **Push**: after responding, `/played` sends `fcm.sendToUsers(followerIds, …)`: title `🎮 <name> is playing <game>`, body `Hey, <name> is now playing <game>. Click to join the game!`, the game's `secondary_thumbnail` (else `thumbnail_url`) as the image, data `{ type: 'friend_playing', game_id, user_id }`. The app opens that game's detail page on tap. A relaunch of the same game within 30 minutes (`NOTIFY_COOLDOWN_MINUTES`) does not notify again. These pushes are not written to `notifications`, which is the shared broadcast feed every player sees.
- **Reads**: `GET /games/:id/recent-players` (last 20 by `last_played_at`), `GET /users/:id/profile` (name, `username`, `bio`, avatar, level, follower/following counts, `followStatus`, `requestedYou`, last 30 games played; never the email), `GET /users/:id/followers|following` (up to 200). `/user/profile` also returns `followersCount` / `followingCount` / `followRequestsCount`.
- **Search**: `GET /users/search?q=` (max 20). A `q` shaped like an email matches only `email = q AND email_verified = 1`, so a part of an address finds nobody and search can't harvest emails; no email is ever returned. Otherwise `display_name` or `username` contains `q` (leading `@` dropped, `%`/`_`/`\` escaped), ordered exact → prefix → contains, then level. Under 2 characters returns nothing; more than 60 searches a minute per player is a 429 (in memory, per process). Test Lab and deactivated accounts never appear.
- **Follows are requests**: `POST /users/:id/follow` adds a `user_follow_requests` row (already following → no-op); only `user_follows` holds accepted follows, so counts, lists and "now playing" pushes need no status filter. `DELETE /users/:id/follow` removes both the follow and any waiting request. `GET /follow-requests` lists requests waiting for the caller; `POST /follow-requests/:id/accept` moves the row into `user_follows` in one transaction (404 when it's gone); `/decline` drops it silently. Follows made before requests existed stayed as accepted. Self-follow is 400. Rows cascade away with either user on account deletion.
- **Request pushes** (same `notify_new_follower` switch, "Followers" in the app): a new request sends `👋 Follow request` / `<name> wants to follow you. Tap to accept or decline.` with the asker's avatar, data `{ type: 'follow_request', user_id }`; the app opens the requests page. Accepting sends `🤝 Follow request accepted` back, data `{ type: 'follow_accepted', user_id }`. `user_follow_notifications` remembers the last request announcement per pair, so withdraw-and-ask-again within 24 h (`FOLLOW_NOTIFY_COOLDOWN_HOURS`) stays silent. Test Lab and deactivated askers never trigger it. The cooldown check is a read then an upsert, because mysql2's FOUND_ROWS flag makes a conditional upsert report 1 affected row whether or not it changed anything.
- **Public identity**: `display_name` when set, else `username`, the same rule as the leaderboard.
- Tests: `test/social.test.js` (push wording and image, cooldown, demo/test-account filtering; DB and FCM stubbed).

### 5.9b Player safety (report, block, text filter)

Required by App Store guideline 1.2 and Play's user-generated content policy. Code: `controllers/api/moderationApi.js`, `utils/moderation.js`, `controllers/sitehandler/reportsController.js`; tables `user_blocks` and `user_reports` (`utils/socialSchema.js`).

- **Report**: `POST /api/v1/users/:id/report { reason, details? }`; reasons in `REPORT_REASONS`. Stores a snapshot of the profile. A second report by the same player while the first is open updates it. More than 20 new reports in 24 h is a 429. Each new report emails `REPORTS_EMAIL` (default support@playmist.app) so it can be handled within 24 hours.
- **Block**: `POST|DELETE /api/v1/users/:id/block`, `GET /api/v1/blocked-players`. Blocking removes follows and requests both ways, and `NOT_BLOCKED` hides each player from the other in profiles, search, recent players, follow lists and leaderboards. The blocked player isn't told. Unblocking doesn't restore follows.
- **Admin**: `/sitehandler/reports` removes a picture, About text or display name, bans the player (`is_active = 0`: hidden everywhere, leaderboards included), or dismisses the report.
- **Text filter**: `containsBlockedWord` checks About texts and new usernames against the offensive words of `config/display-name-blocklist.csv`; display names keep their own stricter check.
- Tests: `test/moderation.test.js`.

### 5.10 In-app purchases (Google Play Energy packs)

Players buy Energy packs in the Android app through Google Play Billing. The app never grants anything itself: it sends the purchase token, and the backend asks Google before granting. There is no "Remove ads" purchase; ad-free time comes only with the bigger packs. Code: `controllers/api/iapApi.js`, `utils/iapRefunds.js`, `utils/googlePlay.js` (androidpublisher v3, service-account JWT signed with `jsonwebtoken`), catalogue in `utils/iapProducts.js`.

- **Catalogue**: `GET /api/v1/iap/products` (JWT) lists `productId`, `title`, `energy` and `adFreeDays`. `utils/iapProducts.js` is the only place Energy amounts are set; prices are set in Play Console (one-time products, same IDs). Packs `energy_pack_1`…`energy_pack_5` give 500 / 2,750 / 6,000 / 16,000 / 35,000 Energy (₹10 / 50 / 99 / 249 / 499, $0.99 / 1.50 / 2 / 5 / 7): each larger pack is better value in both currencies. The IDs carry no amount, so a pack can be retuned without a new Play product.
- **Ad-free time**: packs 3–5 (₹99 and above) also turn ads off for 30 days. `users.ads_free_until` becomes 30 days from now, or 30 days past its current date if ad-free time is still running. `/user/profile` and verify return `adFree` (time still running, compared in SQL with the DB clock) and `adsFreeUntil` (only while running). The app skips the forced pre-game ad when `adFree`; rewarded ads stay, as players choose them.
- **Verify**: `POST /api/v1/iap/verify { productId, purchaseToken }` (JWT). 1. A token already in `iap_purchases` is never granted again: `already_credited` (it retries the Google consume if that failed before); a token credited to another account → 409. 2. `purchases.products.get`: pending → 202 `pending`; cancelled → 400; a different `obfuscatedExternalAccountId` (the app sets it to our user ID) → 403; already consumed elsewhere → 409. 3. One DB transaction: insert `iap_purchases` (UNIQUE `token_hash` = sha256 of the token, so a race grants once, with the `energy` and `ad_free_days` granted), add to `users.credits` with a `credit_transactions` row (`source='purchase'`), and extend `ads_free_until` for packs 3–5. 4. After commit, consume with Google (so the pack can be bought again) and set `finished_at`. Responses carry `{ status, productId, energyAdded, credits, adsFreeUntil, adFree }`.
- **Unfinished purchases**: Play refunds a purchase not acknowledged within 3 days. Since the grant commits before the consume, a failed consume leaves `finished_at` NULL and the app's next verify call finishes it.
- **Refunds** (`utils/iapRefunds.js`): hourly, and a minute after boot, the server reads two sources. (1) Google's voided purchases (refunds, chargebacks, cancellations) for the last 30 days, the most Google keeps, following every page. (2) The current state (`orders.batchGet`, up to 1000 a call) of every purchase of ours from the last 90 days not yet refunded; `REFUNDED` and `CANCELED` are reversed. Source 2 exists because on 2026-12-19 a refunded test order (Play state `REFUNDED`) never appeared in the voided list. Each purchase matching an `iap_purchases` token is reversed once in a transaction. It takes back the pack's Energy, or what the player still has if they spent some, never going below 0, logged as `credit_transactions` `source='refund'` (positive `credits_used`). It takes the pack's ad-free days off `ads_free_until`; if no future time is left, ads are on again at once. It sets `refunded_at` and `refund_energy_taken`. Re-reading the whole window needs no cursor and catches up after downtime; `refunded_at` makes repeats no-ops. Purchases of deleted accounts are just marked. The sweep is off without `GOOGLE_PLAY_SERVICE_ACCOUNT_PATH` and skips a run when Google is unreachable.
- **Errors**: Play does not know the token → 400 `invalid_purchase`; service account missing or not allowed → 503 `billing_unavailable`; Google unreachable → 502. Nothing is granted on any error.
- **Not built yet**: iOS (the `platform` column is ready).
- Tests: `test/iap.test.js` (DB and Google stubbed): verify, ad-free time, refunds from both sources.

### 5.7 Game Builder — developing a game in the browser

Developers can build a playable HTML5 game inside the portal: **Tools → Game Builder** (`/developer/builder`). The flow is *project → category → template → IDE*.

- **Catalogue (admin)** — `/sitehandler/builder-templates` (`controllers/sitehandler/builderTemplatesController.js`). Admins create **categories** (2D, 3D…) and upload one **template ZIP** per starter game. The ZIP is validated *before* it reaches R2 (`utils/builderZip.js`) — an admin sees "must contain index.html at its root" immediately instead of a developer meeting an empty workspace. Archives live in R2 under `builder-templates/<categoryId>/`, so a rebuilt VPS keeps the catalogue. Deleting a template or category never touches a developer already building on it: `template_id` is `ON DELETE SET NULL` and `template_name` is a snapshot.
- **Workspace** — picking a template extracts it to **`uploads/builder/<developerId>/<projectId>/`** (gitignored) and writes one `developer_builder_workspaces` row. One template per project; swapping is a separate, name-confirmed action that deletes the tree. A row whose directory has vanished is treated as "no template yet" rather than opening an IDE onto nothing. Developers can pull a zip of their own workspace at any time (`/builder/:project/export`).
- **IDE** — `views/developer/builder-ide.ejs` + `public/js/developer-builder.js` + `public/css/builder.css`, editor is CodeMirror 5 from cdnjs (`inputStyle: 'textarea'`, which is what makes phone keyboards work). File tree with create/rename/delete/upload, tabs, autosave on a 1.6s debounce plus Ctrl/Cmd+S, image preview for non-text files. Below 900px the three columns become one pane at a time, switched by a bottom bar; long-press replaces right-click.
- **Allowed files**: `html htm css js mjs json txt md` + `png jpg jpeg gif webp svg ico`. **`index.html` at the root cannot be renamed or deleted** — it is what Run opens. Caps: 2 MB per text file, 5 MB per image, 500 files and 100 MB per project, 12 folders deep.
- **`utils/builderFs.js` is the trust boundary.** A workspace holds attacker-controlled file *names* as well as *content*, so every path from a browser goes through `resolve()` before anything touches the disk. It rejects `../` traversal, absolute paths and drive letters — judged on the **raw** input, because `normalizeRel` strips a leading slash and would turn `/etc/passwd` into a silently-accepted `etc/passwd` — and re-checks `realpath()` of the nearest existing ancestor so a symlink cannot point out of the tree.
- **⚠ The preview runs the developer's own JavaScript.** It is served from `/developer/builder-preview/<token>/*`, which sits **outside** the session gate on purpose, and rendered in an `<iframe sandbox>` **without `allow-same-origin`** — the game gets an opaque origin and cannot read the portal's cookies, storage or DOM. A short-lived in-memory token (4h, minted by an authenticated call) is the authorisation, precisely *because* a sandboxed frame cannot be relied on to send the session cookie. Never add `allow-same-origin` to that frame, and never serve a workspace file from a route that trusts the session instead of the token.
- **Trailing slash matters**: Express runs with strict routing off, so `/builder-preview/:token` also matches the trailing-slash URL. A redirect *route* for the bare form therefore redirects to itself forever (it did). `servePreview` decides from `req.originalUrl` instead, and the slash is required so relative URLs inside the game (`game.js`, `img/a.png`) resolve against the workspace rather than a level above it.
- **Console panel**: the preview HTML has a bridge injected at the top of `<head>` (or the top of the document when there is no head — hand-written game pages often have none) that wraps `console.*`, `window.onerror` and `unhandledrejection` and `postMessage`s them out. The IDE matches messages by `event.source`, **not** by origin, because an opaque origin arrives as `"null"`.

---

### 5.8 Playmist Developer Hub — the portal as an app, and the Test Lab

A developer could test a game in the browser IDE and still be wrong on the
first device it reached: the preview has no native WebView, no orientation
lock, no immersive fullscreen, no back-button dialog, and no `window.Playmist`
at all (the SDK is injected by the player app's own Activity, §6.4). The
**Playmist Developer Hub** (`playmist-developer-hub`, `com.playmist.studio`) is
a second Android app — React 18 + Capacitor 6, same stack as the player app —
that closes that gap.

**Fidelity comes from reuse, not simulation.** The Hub copies five Kotlin files
from the player app *byte for byte* — `WebGLPlayerPlugin`, `SimpleHttpServer`,
`GameViewerActivity`, `GameViewerPlugin`, `PlaymistBridge` — via
`scripts/sync-runtime.sh`, whose `--check` mode fails when they drift. They keep
their `com.playmist.app` package (the app's namespace is `com.playmist.studio`)
precisely so the copies can be identical. A test run is therefore the real path:
zip download → extract → localhost:8765 → fullscreen WebView → the same SDK shim
→ the live `/api/v1` endpoints.

**What makes the last step safe is provisioning, not branching.** A test session
mints two real rows:

- a **sandbox game** — `games.is_sandbox = 1`, `is_active = 0`,
  `release_stage = 'in_development'`, owned by the developer. Because it is a
  real `games.id`, `game_saves`, `game_xp_events`, `game_shop_items` and
  `game_funnel_events` all work untouched: **no player controller has a sandbox
  branch**.
- a **test player** — `users.is_test_account = 1`, `owner_developer_id` set.
  Its credits are topped up from the app rather than earned, but they are spent
  through the real economy, so a purchase succeeds and fails for the real
  reasons.

⚠ **Containment.** `is_active = 0` already hides a sandbox game from every
catalogue query, the public site, the sitemap and the daily pick — with one
exception that matters: **`/api/v1/coming-soon-games` filters on
`release_stage`, not `is_active`**, and a sandbox game matches that shape
exactly. Both coming-soon queries (and the admin games list) therefore filter
`is_sandbox = 0` explicitly. Remove that filter and the first developer to open
the Test Lab puts a "[TEST]" card on every player's Coming Soon rail.

**The API** is `/api/dev/v1` (`routes/devapi.js`), mounted in `server.js`
**before the session middleware**. It authenticates with a developer bearer
token — a Capacitor app is cross-origin to `playmist.app`, so the `SameSite=Lax`
session cookie would never be sent and `blockCrossSite` would reject what did
arrive. `middleware/devApiAuth.js` verifies the token and then presents the
account as `req.session.developer`, the shape every portal controller already
reads, which is why the tasks, docs, storyboards and Game Builder file APIs are
**mounted verbatim** rather than reimplemented — one implementation, two front
ends. (That shim is also why the router must sit ahead of express-session:
assigning to a real session would write a row per request.)

⚠ Developer tokens are signed with `DEV_JWT_SECRET`, never `JWT_SECRET`. The
player API's `verifyJwt` only checks the signature and then trusts `decoded.id`
as a `users.id`; a developer token signed with the player secret would let
developer #7 act as player #7. Different secret plus a `typ` claim, checked on
both sides.

The build the device downloads is packed from the Game Builder workspace on
demand and served from `/api/dev/v1/sandbox-build/:token.zip`, **outside** the
auth gate — `WebGLPlayerPlugin.downloadFile()` is a plain `HttpURLConnection`
that sends no `Authorization` header, and it stays that way because it is a
shared file. The short-lived, single-project token in the URL is the
authorisation, the same reasoning as the Game Builder's preview route (§5.7).
Submissions from the app reuse `submissionsController.storeSubmission`, so a
build packed from a workspace is indistinguishable to a reviewer from one
uploaded on the website.

**SDK activity log.** A test run exercises the real SDK, which made it opaque:
a purchase leaves a `credit_transactions` row, an XP event bumps a total, and a
call with a mistyped key is a 404 that leaves no trace anywhere.
`middleware/sandboxSdkLog.js` sits on the seven SDK routes in `routes/api.js`
and writes `sandbox_sdk_calls` — method, key, ok/failed, a one-line summary —
**only** for sandbox games and test players. ⚠ It is on the player hot path, so
the "is this a Test Lab call?" check is an in-memory Set lookup
(`utils/sandboxRegistry.js`), never a query; real players pay nothing. Account
calls with no game id (`getCredits`, `getMultiplayerToken`) are attributed via
`users.last_sandbox_game_id`, set when a session starts. `getUserProfile` and
`haptic` are answered on the device and never reach the server, so they cannot
appear. The app reads it as a per-session log (Test Lab) and per-key usage plus
"keys your game used that aren't configured" (SDK setup).

**Dev backends and the WebView scheme.** Against an `http://` LAN backend, an
`https://localhost` app origin makes every request mixed content, and the
WebView refused plain-HTTP *images* in the editor preview outright — no
request, no log line. The Hub's `scripts/cap-config.mjs` (run by `npm run
sync`) derives `server.androidScheme` from `VITE_API_BASE_NATIVE`: http backend
→ http origin, https backend → https, so a release cannot inherit the dev
setting. The preview route's `frame-ancestors` already allows both.

**Test:** `node scripts/test-devapi.js` (server + DB running) walks login →
project → test session → build download → real XP award → cloud save, asserts
the containment rule, and cleans up after itself.

---

## 6. Mobile app (`gaming_app`)

### 6.1 Stack

React 18 + Vite, **no router library and no state library** — navigation is plain conditional rendering driven by one context. Capacitor 6 wraps the build (`dist/`) into an Android app (`com.playmist.app`), with three **custom Kotlin plugins** in `android/app/src/main/java/com/playmist/app/`:

| Plugin | Purpose |
|---|---|
| `WebGLPlayerPlugin` | manages downloaded game files; starts a **local HTTP server on :8765** serving an extracted game build |
| `GameViewerPlugin` (+ `GameViewerActivity`) | opens a fullscreen native WebView pointed at the local server, with orientation lock |
| `GamesSignInPlugin` | Google Play Games sign-in → server auth code for §4.1; also `submitScore`/`showLeaderboard` for the global XP leaderboard (native PGS overlay, opened from Profile & Settings → Compete; lifetime XP auto-submitted whenever `xp` changes in AppContext — with a brief auth-settle poll, since PGS v2 auto-auth finishes *after* boot; opening the board re-submits current XP as a self-heal; needs `VITE_GPGS_LEADERBOARD_ID`) |

### 6.2 Screen & state model

`src/context/AppContext.jsx` (~1200 lines) is the single source of truth: session/tokens, user profile + credits, games catalog, downloads, modals, toasts. `App.jsx` renders by precedence:

```
SplashScreen → SetupUserScreen (auto-registration) → OnboardingScreen
  → GamePlayerScreen (if a game is active, fullscreen)
  → active tab: Dashboard | PremiumTab | MiniTab | MyGamesTab   (BottomNav)
      + overlay: GameDetailScreen
      + modals: profile, profile-settings (name/bio/avatar/email-OTP form),
        wallet, search, support, launch-confirm,
        rate-game, download, out-of-credits, no-internet, welcome-bonus,
        transactions-history ("See all" on the Dashboard switches to the center tab, which lists every game),
        coming-soon (in-development detail), demo-feedback (§5.5)
      + achievement-unlock banner, Toast
```

First run: auto-register a username → welcome-bonus modal (unless the account was *recovered* via PGS) → app-open analytics + daily check-in fire on every open thereafter.

### 6.3 Services (`src/services/`)

| File | Role |
|---|---|
| `api.js` | every backend call; `API_BASE` from `VITE_API_BASE_NATIVE`/`_WEB` (prod: `https://playmist.app`); catalog cached in localStorage for 24h; images in a CacheStorage bucket |
| `storage.js` | Capacitor Preferences on device / localStorage on web (tokens, flags) |
| `ads.js` | AdMob: interstitial every **2nd** free-game launch; rewarded ads for credits |
| `gpgs.js` | Play Games sign-in wrapper |
| `pushNotifications.js` | FCM token registration + permission (asked only after the in-app "why notifications" pre-prompt; "Never ask again" stops it) |

### 6.4 Game launch flow (the critical path, `components/LaunchModal.jsx`)

```
tap Play → confirm modal (skippable after first success)
  → deductCredits() server-side  ── insufficient → out-of-credits paywall
  │                              └─ network fail → no-internet screen
  → free game? maybe show interstitial ad (every 2nd launch)
  → downloaded already?
      no  → download ZIP from R2 (g.zipurl) with progress screen, store version
      yes → if online, compare version; re-download if stale
  → native: WebGLPlayer serves the extracted build at localhost:8765,
    orientation locked, GameViewer opens fullscreen WebView
    (web dev fallback: built-in canvas Snake in GamePlayerScreen)
  → the WebView loads the app's shared loader page, which starts the Unity or
    Godot build from the downloaded files
  → log analytics game-play · add to library · every 6th launch queues
    the rating prompt for app resume
```

**Leaving the download screen** gives up the launch, not the download: the build finishes in the background and a toast says it is ready. Launching the same game again joins the running download, and a launch that was paid for but never opened is not charged again until the app restarts (`services/gameLaunch.js`, in memory).

**Shared loader** (`public/game-loader/` in the app repo): every Unity and Godot build starts from this one page, on Android and iOS, instead of its own `index.html`. Change the loading screen there and all games get it with the next app release. The build's own `index.html` must still be in the zip: its engine settings (Unity product name, `GODOT_CONFIG`) are read from it. A build's own page is used instead when it isn't a Unity or Godot build, loads scripts the loader doesn't know, or opts out with `<meta name="playmist-loader" content="off">`.

**Website player** (`/play/:slug`): the same loading screen for every WebGL game. Uploading or approving a build writes `playmist.html` beside it on R2 (`utils/webLoader.js`, URL in `games.loader_url`); the page loads `public/game-loader/` from the website and starts the Unity or Godot build itself, on the R2 origin so saves stay where they were. Anything else runs its own `index.html` in a frame under the loading screen. `scripts/publish-web-loaders.js` backfills builds uploaded earlier. Older games in `public/games/webgl/` get the same page from a route instead. `unity.js`, `godot.js`, `loading.json` and `vendor/` are copies of the app's. R2 sends no CORS headers, which is why the page lives on R2, and `/game-loader` sends `Cross-Origin-Resource-Policy: cross-origin`.

Key invariant: **there is no offline entitlement** — a launch always requires a live server-side deduction.

---

## 7. Operations (how this stays alive)

### 7.1 Deploy — one command, always the same steps

```
ssh cgpixels-vps 'bash /var/www/play_mist/scripts/deploy.sh'
```

`scripts/deploy.sh`: lock → show incoming commits → **DB backup to R2 (abort if it fails)** → tag current commit `deploy-YYYYMMDD-HHMMSS` (rollback target, last 15 kept) → `git reset --hard origin/main` → `npm install` only if the lockfile changed → `pm2 restart playmist` → wait for `/api/health` → **run the full smoke test** → on any failure, **auto-rollback** to the tag and re-verify. Log: `/var/www/play_mist/deploy.log`. Rollback path was rehearsed live 2026-07-08 (≈64s outage worst-case).

⚠ deploy.sh runs from a self-copy, so **changes to deploy.sh itself take effect on the *next* deploy**.

### 7.2 Verification & monitoring

- **Smoke test** (`scripts/smoke-test.js`, `npm run smoke-test`): 15 checks across every critical path — health (parses `body.status`; note `/api/health` returns HTTP 200 even on DB errors), site pages, register → refresh → catalog → profile → check-in → daily pick/challenge → **credit deduction with exact balance math** → thumbnail from R2 → notifications. Uses a throwaway `smoketest_*` user, deleted afterwards. On the VPS it targets `https://playmist.app` (full nginx/TLS path).
- **Hourly monitor** (`scripts/smoke-monitor.js`, cron `17 * * * *` in the deploy user's crontab): runs the smoke test; a failure is confirmed by a 30s-later retry, then emailed to `ALERT_EMAIL` (default i.motionveda@gmail.com) with one recovery email when it passes again. Log: `smoke-monitor.log`.
- **App CI** (gaming_app repo, `.github/workflows/ci.yml`): every push runs `npm ci && npm run lint && npm test && npm run build` on GitHub Actions. Lint errors fail the run (warnings don't); a CI failure email means a real problem. Run the same three commands locally before pushing.

### 7.3 Backups & restore

- **Automatic:** daily 03:30 server time + catch-up on every restart if the newest backup is >20h old (`utils/backupScheduler.js` → `scripts/backup-db.js`). Gzipped `mysqldump` → R2 `playmist_data_backup/`, 30-day retention. Every deploy also snapshots (step 3 above).
- **Restore:** download the dump from R2 (Cloudflare dashboard → R2 → playmist → playmist_data_backup), then on the VPS: `gunzip < file.sql.gz | mysql -u root -p playmist_db`.

### 7.4 Logs & artifacts on the VPS (`/var/www/play_mist`)

| File | What |
|---|---|
| `deploy.log` | every deploy, timestamped, incl. smoke results |
| `smoke-monitor.log` | hourly monitor history |
| `crash.log` | uncaught exceptions/rejections from the app process |
| `play_log.txt` | app runtime log (tracked in git but treated as disposable) |
| `pm2 logs playmist` | live stdout/stderr |

### 7.5 Environment variables (names only — values live in `.env` on each machine)

- **Server:** `PORT`, `NODE_ENV`, `APP_NAME`, `BASE_URL` (prod: `https://playmist.app`; used by the smoke test)
- **DB:** `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`
- **Auth:** `JWT_SECRET`, `JWT_REFRESH_SECRET`, `SESSION_SECRET`
- **Studio app auth:** `DEV_JWT_SECRET`, `DEV_JWT_REFRESH_SECRET` (must differ from the player secrets — see §5.8)
- **R2:** `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PUBLIC_URL`
- **Email:** `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
- **Ops:** `ALERT_EMAIL`, `DB_BACKUP_ENABLED`, `DB_BACKUP_RETENTION_DAYS`, `MYSQLDUMP_PATH`
- **Push:** `firebase-service-account.json` (file, never committed)
- **Google Play purchases:** `GOOGLE_PLAY_SERVICE_ACCOUNT_PATH` (service-account JSON key, never committed), `GOOGLE_PLAY_PACKAGE_NAME` (optional, default `com.playmist.app`)
- **App (Vite, build-time):** `VITE_DEV_HOST`, `VITE_API_BASE_NATIVE`, `VITE_API_BASE_WEB`, `VITE_ADMOB_INTERSTITIAL_ID`, `VITE_ADMOB_REWARDED_ID`, `VITE_GPGS_SERVER_CLIENT_ID`, `VITE_GPGS_LEADERBOARD_ID`

---

## 8. Reading guide: "I want to understand / change X"

| I want to… | Start here |
|---|---|
| change what a game costs / launch behavior | `controllers/api/authApi.js` (`deductCredits`) + app `components/LaunchModal.jsx` |
| put a game in Coming Soon / publish a demo / read playtest feedback | §5.5 — admin game detail page (Release Stage + demo upload cards), `controllers/api/gamesApi.js` (`getComingSoonGames`), app `context/AppContext.jsx` (`launchDemo`) + `screens/ComingSoonScreen.jsx` |
| tune streak / challenge / achievement rewards | `controllers/api/streakApi.js`, `challengeApi.js`, `utils/achievements.js` (+ seeds in `routes/api.js` health) |
| add/modify a mobile API endpoint | `routes/api.js` → controller in `controllers/api/` → client call in app `src/services/api.js` |
| change profile settings / email linking / avatar rules | `controllers/api/profileApi.js` + app `src/screens/ProfileSettingsScreen.jsx` |
| change the app's screens/flow | `src/App.jsx` (render precedence) + `src/context/AppContext.jsx` (state) |
| touch the developer portal or admin panel | `routes/developer.js` / `routes/sitehandler.js` + matching controllers + `views/` |
| change public developer profiles, handles, follows, game comments or project sharing | §5.6 — `routes/profiles.js`, `controllers/profilesController.js`, `controllers/developer/socialController.js`, `utils/handles.js`, `views/profile/` |
| change the Developer Hub app, its API, or how a test session runs a build | §5.8 — `routes/devapi.js`, `controllers/devapi/sandboxApi.js`, `middleware/devApiAuth.js`, and in the app `src/services/testlab.js` + `scripts/sync-runtime.sh` |
| add builder templates, or change the in-browser IDE / its sandboxed preview | §5.7 — `controllers/sitehandler/builderTemplatesController.js`, `controllers/developer/builderController.js`, `utils/builderFs.js` (path trust boundary), `utils/builderZip.js`, `public/js/developer-builder.js` |
| change the DB schema | add an idempotent step in `utils/migrate.js`; restart applies it (never edit `db/playmist.sql` and expect effect) |
| change deploys / monitoring / backups | `scripts/deploy.sh`, `scripts/smoke-test.js`, `scripts/smoke-monitor.js`, `scripts/backup-db.js` — see §7 gotchas first |

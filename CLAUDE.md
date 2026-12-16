# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

UMA Helper Bot — a Discord bot for the UMA server with two responsibilities:

1. **ER Threads monitor**: watches the dispute-threads channel; if a user posts twice in the same dispute thread or replies to another message, alerts verifiers-alerts and posts a public warning in voting-discussion.
2. **Proposal Requests system**: lets non-whitelisted users formally request that a whitelisted proposer propose a Polymarket market (`/request`). The bot tracks each request through the market's UMA resolution lifecycle and builds a per-user accuracy record that mirrors the official proposer-whitelist criteria (5+ settled, ≥95% accuracy, 6 months — see https://docs.uma.xyz/using-uma/default-proposer-whitelist).

The bot previously automated ticket recording into Google Sheets for the verification team; that was removed in July 2026 (see git history).

## Commands

```bash
npm install                  # Install dependencies
node index.js                # Run the bot
node deploy_commands.js      # Register slash commands (run after any command change)
```

No build step, test suite, or linter is configured. Node >= 18 required (native `fetch`).

## Architecture

```
index.js                 — client setup, event wiring, startup
src/webServer.js         — Express API + serves dashboard/dist (admin web dashboard)
dashboard/               — Vite + React + Tailwind v4 admin dashboard (own package.json)
src/config.js            — env vars, channel IDs, default settings, thresholds
src/db.js                — pg pool, schema init, settings key/value store
src/polymarket.js        — Polymarket URL parsing + Gamma API + outcome matching
src/proposalRequests.js  — validation pipeline, request CRUD, stats, leaderboard
src/embeds.js            — request card + live board embeds
src/interactions.js      — slash commands + /request modal handlers
src/watcher.js           — polling loop: expiry, proposal/settlement detection, live board
src/disputeMonitor.js    — ER Threads monitor (real-time + startup scan + cache cleanup)
src/scamGuard.js         — scam-message guard (score-based detection, delete + 1h timeout)
src/ticketKeeper.js      — daily sweep that un-archives still-open Tickety ticket threads
src/oracleApi.js         — client for the Oracle Dapp API (explorer.uma.xyz backend)
src/alertTracker.js      — proposer-alerts tracker (#proposal-alerts → oracle lifecycle)
```

### Proposal request lifecycle

```
/request → validation → pending → proposed → settled_correct | settled_incorrect
                ↘ rejected             ↘ (reset on-chain → back to pending)
           pending → expired (no proposal within the credit window)
           any active → invalidated (admin)
```

Validation gates (src/proposalRequests.js `createRequest`): user not already qualified, active/daily limits, market resolves via Gamma, not closed/resolved, **no existing on-chain proposal**, outcome matches the market's outcomes, no active request for the same `conditionId` (first-come-first-served, enforced by a partial unique index).

Key anti-abuse mechanic: the **credit window** (default 24h, `/pr-admin set_credit_window`). A request only counts if a proposal lands within the window; too-early (P4) or junk requests simply expire with no credit. Early claims (market end time still in the future) are allowed but flagged `early_claim`. **Disputes don't expire an earned shot**: once a proposal lands in-window, `proposed_at` survives the knock-out back to `pending` (shown as "⚖️ disputed — awaiting UMA resolution") and the expiry skips rows with `proposed_at` set, so the request rides the dispute/DVM vote to settlement and is judged on the final outcome.

### Market data sources

Market STATE comes from **3PO** (`https://api.3po.dev`, `src/threepo.js`, optional `THREEPO_API_TOKEN` Bearer): `/search` by exact `market_slugs`/`event_slugs` (filters are ANDed — query them separately, event first when a slug is shared) and `/market/{question_id}` whose `resolution.request_lifecycle` exposes the **proposed outcome per cycle** (p1=No, p2=Yes, p3=50-50). Statuses: `live`/`disputed`/`extended_review` are requestable, `proposed` blocks, `settled` resolves. Covers Polymarket AND Predict.fun (`creation_source`, stored per request, shown as "Integration" in the dashboard). Gamma remains only for outcome NAMES on Polymarket markets (team names, brackets' `groupItemTitle`) and as the settled-winner fallback for non-binary markets; p-value labels are never trusted for named-outcome markets (kept as raw `p1`/`p2` instead).

### Gamma API notes (verified against the live API)

- `umaResolutionStatus`: `""` → no proposal, `"proposed"`/`"challenged"`/`"reproposed"`/`"disputed"` → proposal exists, `"resolved"` → settled.
- On resolution, `outcomePrices` snap to `"1"`/`"0"` (winner) or `"0.5"`/`"0.5"` (50-50).
- **Slug lookups exclude closed markets by default** — `fetchMarketBySlug` retries with `closed=true`; without this the watcher would never see settlements.
- `outcomes`/`outcomePrices` are JSON-encoded strings, not arrays.

### Data storage

Postgres via `DATABASE_URL` (Railway plugin). Two tables: `settings` (key/value runtime config, editable via `/pr-admin`) and `proposal_requests`. If `DATABASE_URL` is missing, the bot still runs the ER monitor and replies to PR commands with a "not configured" notice.

### Configuration

- **`.env`**: `DISCORD_TOKEN` (required), `DATABASE_URL` (required for proposal requests), `BOT_ID`/`GUILD_ID` (deploy_commands only). Channel IDs have hardcoded defaults in src/config.js, overridable via env.
- **Runtime settings** (DB, via `/pr-admin`): credit window, max active per user, daily limit, poll interval, dashboard channel.

### Slash commands

`/request link:<url>` defers immediately and ALWAYS continues in the ephemeral picker (single markets become a 1-bracket event) — the old direct-modal fast path required answering within Discord's 3s window, which slow resolutions kept blowing past. The picker shows every requestable line×outcome pair as its own option (up to 4 multi-selects / 100 options; option VALUES are opaque session-local indexes because some market slugs alone exceed Discord's 100-char value cap), then a Continue button (blocks if multiple outcomes are selected for the same market) opens the evidence modal. Uses discord.js modal Label components (`ModalBuilder.addLabelComponents` + `LabelBuilder.setStringSelectMenuComponent`, read via `fields.getStringSelectValues`) — requires discord.js >= 14.22. Form/session context is stashed in an in-memory `pendingForms` map keyed by the command interaction id (15 min TTL); a bot restart between open and submit invalidates the form gracefully. No wallet is collected (deliberately — no promises about whitelist inclusion); the `wallet_address` DB column remains but is always null.

`/mystats`, `/mywallet` (view/save the user's EVM wallet into `user_flags.wallet`; also the 💳 welcome button → stateless modal `prww:modal`), `/leaderboard`, `/pr-admin` (admin: Administrator permission, Risk Labs role, or an ID in `ADMIN_USER_IDS`; hidden from non-admins via default member permissions).

### Whitelist workflow (src/whitelist.js)

Monthly routine: cut on the 3rd, on-chain whitelist updated ~the 10th. The watcher cycle drives three settings-deduped tasks: (1) **daily on-chain sync** — reads `getWhitelist()` (selector `0xd01f63f5`) from the `WHITELIST_CONTRACT_ADDRESS` AddressWhitelist on Polygon and flips `user_flags.whitelisted` to true for stored wallets found on-chain (never unsets — dashboard toggles stay authoritative for removals); (2) **monthly reminder** on the 1st in #proposal-requests pinging ONLY the qualified (5+/95%, 6m), not-yet-whitelisted users who have NOT saved a wallet yet (users with a wallet on file are never pinged); (3) one-time **wallet seed** from the `WALLET_SEED` env var ("username=0xWallet" pairs, comma/newline separated — identity↔wallet data is deliberately kept out of git; the var can be deleted once the seed reports done, `wallet_seed_done`). Dashboard: the Leaderboard page shows a "Monthly whitelist batch" panel (`GET /api/whitelist/batch`) with sheet-ready copy text (`username - request bot<TAB>wallet`) and a manual `POST /api/whitelist/sync` button. Ready-to-add rows are editable in place (wallet edit + remove, via the same `PUT /api/users/:id/flags`): "remove" sets `user_flags.batch_excluded`, which drops the user from the ready list, the missing-wallet list AND the reminder ping (nothing else changes — stays qualified, keeps wallet); excluded users are listed under the batch with a restore link.

**Bot channel button flow**: a read-only channel (`PROPOSAL_BOT_CHANNEL_ID`, src/config.js) hosts a welcome embed with New request / My stats / Leaderboard buttons (`prw:*` custom ids). The welcome is kept as the channel's last message (`keepWelcomeLast` on messageCreate deletes+reposts; `ensureWelcomeMessage` on ready edits copy in place; message id persisted in settings `bot_channel_welcome_id`). New request opens a link modal (`prwl:`) and — since a modal can't chain another modal — ALWAYS continues in the ephemeral picker (`respondWithPicker`), even for single markets. All flow replies are ephemeral; cards still publish to #proposal-requests.

### Proposer-alerts tracker (src/alertTracker.js)

The RL team pings @Proposooors in `PROPOSAL_ALERTS_CHANNEL_ID` with explorer.uma.xyz/requests links (a QUERY: `?q=<slug or title>` or tag/date filters). Sent alerts label each section with what it is (`buildAlert`: 1 round → its market title, several rounds sharing one event → the event slug with dashes as spaces, 80-char cap) so proposers see the subject without clicking. The tracker answers "do alerts get acted on, how fast, and does the reward matter": messageCreate records each alert (idempotent by message id, 📊 reaction confirms capture), replays its links against the **Oracle Dapp API** (`ORACLE_API_BASE`, https://oracle.api.otb.uma.xyz — the explorer's backend; `src/oracleApi.js`) and stores every request ROUND open for proposal at alert time (`request_time <= sent_at`, not yet proposed/settled at `sent_at`; always queried with `status=all` + `include_polymarket_v2=true`, so live capture and backfill share one code path). Key API facts: rows are per round (same `question_id`, new `request_timestamp` after a dispute re-request); `reward`/`bond` come structured (`display_amount`+symbol); new-adapter (pm2) rows 404 on `/requests/{qid}/{ts}` and refresh via `/requests/by-request-id/{requester}/{pm2_id}/{ts}`; the API covers the new Polymarket adapter that 3PO doesn't index. Watcher-cycle tasks: one-time history backfill since `ALERTS_BACKFILL_SINCE` (settings-deduped `alerts_backfill_done`, reports to violation-alerts) and a per-cycle refresher (40 unsettled rows/cycle, oldest-checked first) that fills `proposal_time`/`dispute_time`/`settlement_time`. Dashboard "Alerts" page (`/api/alerts`, `/api/alerts/stats`): outcome tiles, weekly stacked bars, time-to-proposal histogram, proposal-rate-by-reward-bucket chart, expandable alert log with completion filters (author usernames mapped to display names in the frontend `NAME_MAP`). A "Send alert" button (`POST /api/alerts/send` → `sendAlert`) posts a team-format ping (@Proposooors, `PROPOSOOORS_ROLE_ID`) with auto-resolved per-link open-request counts, refuses to ping when zero requests are open, and records the sent message like any team alert (author "dashboard"; `handleMessage` skips the bot's own messages so there's no double capture). A "Send reminder" button (`POST /api/alerts/remind` → `sendReminder`, preview via `GET /api/alerts/reminder`) re-pings about every tracked round still open, grouped by each round's ORIGINAL alert link (`alert_requests.source_link`, filled at resolve time + one-time backfill `alerts_sourcelink_done`); counts are re-resolved live at send time and the reminder is deliberately NOT recorded as a new alert (would double-count rounds in stats). **Past-events-only guard**: recurring fixtures reuse the same title/slug, so an old alert's query can now match a NEW round whose game hasn't been played (proposing it would be P4/too-early — e.g. "CSD Municipal vs. CSD Mixco" Sept alert vs the Dec 13 rematch's 88 open rounds). `withPastOnlyGuard` appends `date_field=end_date&date_end=<today>` to the sent link (verified: the oracle API accepts one-sided `date_end`), the preview/counts also require `end_date <= now()`. Alerts can be deleted from tracking via the row's Delete button (`DELETE /api/alerts/:id`, request rows cascade) or by deleting the Discord message itself (`messageDelete` listener; needs `Partials.Message`). Log filter chips count ALERTS, not requests (the outcome donut counts requests).

**Slack entry point (src/slackAlerts.js)**: the PM team (external org, Slack Connect) sends alerts from Slack. A Slack app (slash command `/proposer-alert` + Interactivity, both pointing at the bot's Express server: `POST /slack/commands`, `POST /slack/interactions`) opens a modal (one input labeled "Enter markets and/or entire events that are proposable. One event or market per line." + a "Clarified by Polymarket" checkbox — the ONLY context an alert can carry, as a standardized ⚠️ note; there is deliberately NO free-text field, per Lee: PM flags markets, nothing else, and any input line that isn't a market reference blocks the submit with a per-line error) → ack with a loading view (Slack's 3s window vs oracle resolution) → `views.update` to a preview showing per-link open counts (clickable, labeled with the `q=` identifier) and the EXACT Discord message. Input is normalized by `normalizeLinksInput` (STRICT: each line must BE one market reference — an explorer `/requests?` link kept verbatim, a Polymarket URL whose last path segment → slug, or a bare slug/market-ID token; other sites' URLs, sentences, or a link with words around it are rejected per line) — accepted non-explorer identifiers become `explorer.uma.xyz/requests?q=<id>&status=all` (status=all so the link still shows the request after it's proposed/settled — the explorer's default tab would hide it), so the unchanged pipeline resolves it and a wrong identifier simply previews as 0 open (`buildAlert`, shared with `sendAlert` so preview ≡ sent) → "Send to Discord" → `sendAlert` with `authorName` = Slack username (shows in the dashboard instead of "dashboard"). Zero open requests or >2000 chars disable the submit. CRITICAL Slack Connect fact: **slash commands only work for the installing workspace's members** — external members can't use them but CAN click buttons on app messages, so `/proposer-alert button` posts a persistent "🚨 New proposer alert" button (`block_actions` → same modal), the entry point for the PM team; reposting deletes the previous button message (last ts kept in settings `slack_button_ts:<channel>` — Slack lets NOBODY, not even channel admins, delete app messages, only the bot can delete its own), and `/proposer-alert delete <message link>` deletes any of the bot's own Slack messages by link (restricted to the Slack user IDs in `SLACK_ADMIN_USER_IDS`; unset → nobody). All Slack posts send `unfurl_links/unfurl_media: false` (no link-preview embeds). Requests are verified with the v0 signing-secret HMAC (routes use their own urlencoded parser to capture the raw body; the global `express.json()` doesn't touch Slack's urlencoded posts). Env: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` (both required or routes don't mount), optional `SLACK_ALERT_CHANNEL_ID` restricts to one channel, optional `SLACK_ADMIN_USER_IDS` gates admin subcommands. The app manifest lives in `slack-app-manifest.yml`. **Lifecycle loop-closing**: a Slack-sent alert stores its origin (`proposer_alerts.slack_channel_id` + `slack_thread_ts` = the confirmation message, used as thread root); the confirmation message gets the alert's text as its first thread reply (headed "📨 Sent to Discord #proposal-alerts:", Slack-formatted via `slackifyAlert`, clickable explorer links); each watcher cycle `slackAlerts.notifyLifecycle()` posts threaded updates — ⚖️ per disputed round (`alert_requests.slack_dispute_notified_at`), ✅ when every round is proposed/closed (`slack_notified_proposed_at`, with time-to-full-coverage), 🏁 when all settled (`slack_notified_settled_at`, noting disputes) — and ADDS the same emoji as a reaction on the thread root (needs the `reactions:write` scope — manifest change requires reinstalling the Slack app), so status shows without opening the thread. `notifyLifecycle(client)` also reacts ⚖️/✅/🏁 on the DISCORD alert message for EVERY tracked alert (Slack, dashboard or team-posted) from the last 14 days — the window keeps the backfilled history from triggering a reaction avalanche; one marker set drives both sides. Dedupe markers are set BEFORE posting (a Slack failure loses one update rather than retry-spamming the channel); batch cap 10/kind/cycle. Dashboard/Discord alerts have `slack_channel_id` NULL and are never notified.

### Scam guard (src/scamGuard.js)

Deletes raid/phishing messages on sight in a configurable channel set (Mee6 misses many). Detection is a **score** (threshold 5), never one signal alone: discord invite +3, `x.com|twitter.com/i/…` link +3 (the `/i/` form hides the account — real users paste `x.com/<user>/status`), t.me +2, split/obfuscated versions of those +4/+3 (raiders split links across quoted lines with dot homoglyphs like `rdapp。com/invite\…` — link regexes also run against a collapsed form, and obfuscation itself is a tell), support-bait phrases ("share your questions", "talk to uma", "open a ticket"…) +2 each cap 4, raid decoration (`– ◆ –`) +2, arrow-emoji-at-link +1, starts-with-ping+link +1. User-context bonuses apply only when the message carries a URL and already scored ≥2 (so a link-less newcomer question can never reach the threshold): account <30d +1, joined <14d +1, little/no message history +2/+1 — the history comes from `user_activity` (one row per user, counted on EVERY guild message, buffered in memory, flushed to Postgres every 60s; scammers post 1-2 scam messages and nothing else). **Burst rule**: the same ≥30-char message with a link from 2+ different users within 15 min is a raid — the current AND the earlier copies are removed. **Repeat-offender rule**: an account flagged in the last 10 min gets +3 on its next suspicious (score ≥2) message — scammers post in pairs (link message, then a link-less "open a ticket" ping seconds later, sometimes before the timeout lands). Exempt: bots, `ADMIN_USER_IDS`, Risk Labs role, anyone with Manage Messages. Enforcement: delete + 1h timeout + embed in `SCAM_LOG_CHANNEL_ID` (#scam-log) + a `scam_log` row + a public "🚨 SCAM ALERT" warning in the channel itself (team never DMs first, don't click; one per channel per 10 min, auto-deleted after 30 min). Managed via `/scam-admin` (view / mode off|monitor|enforce / add_channel / remove_channel / test); settings keys `scam_mode` (default enforce) and `scam_channels` (default: General, Market chat, Voting discussion, Report bugs, Dev questions; threads under a monitored channel are covered). Needs Manage Messages (delete) + Moderate Members (timeout) on those channels.

### Support-tickets keeper

Tickety (threads mode) tickets in `SUPPORT_TICKETS_CHANNEL_ID` disappear after 7 days of inactivity even while still open — Discord clients HIDE active threads past their auto-archive duration (true archiving is lazy), so un-archiving alone fixes nothing; only fresh activity re-shows a thread. `src/ticketKeeper.js` runs daily at `TICKET_SWEEP_UTC_TIME` (UTC "HH:MM", default 13:00): un-archives open archived tickets, then posts a keep-alive message in every open ticket idle ≥ `TICKET_KEEPALIVE_DAYS` (default 6), and reports to `VERIFIERS_ALERTS_CHANNEL_ID`. Closed = `locked` (Tickety closes by lock+archive, verified live) or name starting with "closed"/"cerrado". Gotchas: the REST guild active-threads listing EXCLUDES private threads the bot isn't a member of, but the gateway syncs them all into `channel.threads.cache` (ManageThreads) — the cache is the source of truth for open tickets. View Channel + Manage Threads suffice (verified live, including keep-alive sends; `sendKeepAlive` joins the thread as fallback).

## Web dashboard

Single-service architecture: the bot process also runs an Express server (`src/webServer.js`) on `PORT`, exposing a JSON API (`/api/*`) and serving the built SPA from `dashboard/dist`. Auth is a single admin password (`DASHBOARD_PASSWORD` env) exchanged for a 12h JWT in an httpOnly cookie (`DASHBOARD_SESSION_SECRET` keeps sessions across restarts); login is rate-limited per IP. Admin actions (invalidate, add/clear community warnings, edit settings) reuse the same `proposalRequests.js` functions as the slash commands and sync the Discord card + live board via the watcher. The root `npm run build` builds the dashboard (Railway's Nixpacks runs it automatically); `npm run dev` inside dashboard/ proxies `/api` to :3000. Design system: dark OLED, Fira Sans/Fira Code, status palette validated for dark surfaces (amber/blue/green/red + neutral gray).

## Deployment

Railway. Restarts are expected: the ER monitor rebuilds its cache on startup, and all proposal-request state lives in Postgres. Required env vars: `DISCORD_TOKEN`, `DATABASE_URL`, `DASHBOARD_PASSWORD` (+ `DASHBOARD_SESSION_SECRET` recommended). The dashboard needs a public domain generated in Railway → service → Settings → Networking.

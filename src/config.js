require("dotenv").config();

module.exports = {
  DISCORD_TOKEN: process.env.DISCORD_TOKEN,
  DATABASE_URL: process.env.DATABASE_URL,

  // ER Threads (dispute threads) monitor
  DISPUTE_THREADS_CHANNEL_ID:
    process.env.DISPUTE_THREADS_CHANNEL_ID || "964000735073284127",
  VERIFIERS_ALERTS_CHANNEL_ID:
    process.env.VERIFIERS_ALERTS_CHANNEL_ID || "1485660555879383211",
  VOTING_DISCUSSION_CHANNEL_ID:
    process.env.VOTING_DISCUSSION_CHANNEL_ID || "719352532354465833",
  FOUR_DAYS_IN_MS: 4 * 24 * 60 * 60 * 1000,

  // Proposal requests system
  PROPOSAL_REQUESTS_CHANNEL_ID:
    process.env.PROPOSAL_REQUESTS_CHANNEL_ID || "1423039184184279282",
  // Read-only channel where the bot keeps its welcome message + start button
  PROPOSAL_BOT_CHANNEL_ID:
    process.env.PROPOSAL_BOT_CHANNEL_ID || "1536450279992721528",

  // Support-tickets keeper: un-archives still-open Tickety ticket threads
  // daily and reports to #violation-alerts (VERIFIERS_ALERTS_CHANNEL_ID)
  SUPPORT_TICKETS_CHANNEL_ID:
    process.env.SUPPORT_TICKETS_CHANNEL_ID || "1557905896494071808",
  // Daily sweep time in UTC, "HH:MM" (13:00 UTC = 9:00 AM ET)
  TICKET_SWEEP_UTC_TIME: process.env.TICKET_SWEEP_UTC_TIME || "13:00",

  // Admin access: Administrator permission, this role, or an explicit user ID
  RISK_LABS_ROLE_ID: process.env.RISK_LABS_ROLE_ID || "1123485195694256158",
  ADMIN_USER_IDS: (process.env.ADMIN_USER_IDS || "907390293316337724")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean),

  // Runtime settings stored in the DB `settings` table. These are the
  // defaults applied when a key has not been configured via /pr-admin.
  DEFAULT_SETTINGS: {
    credit_window_hours: "24",
    max_active_per_user: "5",
    daily_request_limit: "10",
    poll_interval_minutes: "5",
    dashboard_channel_id: "",
    dashboard_message_id: "",
    // Scam guard (managed via /scam-admin): off | monitor | enforce, and the
    // monitored channels (General, Market chat, Voting discussion, Report
    // bugs, Dev questions by default)
    scam_mode: "enforce",
    scam_channels:
      "718590743937024035,1251904683606282270,719352532354465833,954362723267915776,718591751543062548",
  },

  // Scam guard: channel where detections are reported (#scam-log)
  SCAM_LOG_CHANNEL_ID: process.env.SCAM_LOG_CHANNEL_ID || "1582385504869949591",

  // MEE6's #audit-log, where EVERY deleted message server-wide is logged
  // (self-deletes, mod deletes, other bots). The scam guard re-scores those
  // deletions to catch scams it never saw (unmonitored channel, bot offline,
  // someone deleted first) — forensic net behind the real-time guard.
  AUDIT_LOG_CHANNEL_ID: process.env.AUDIT_LOG_CHANNEL_ID || "899628347162759219",

  // Proposer-alerts tracker: #proposal-alerts messages with explorer.uma.xyz
  // links are recorded and followed through proposal/settlement via the
  // oracle API (explorer.uma.xyz's backend)
  PROPOSAL_ALERTS_CHANNEL_ID:
    process.env.PROPOSAL_ALERTS_CHANNEL_ID || "1408117431611691078",
  ORACLE_API_BASE: process.env.ORACLE_API_BASE || "https://oracle.api.otb.uma.xyz",
  // One-time history backfill window start (ISO date, UTC)
  ALERTS_BACKFILL_SINCE: process.env.ALERTS_BACKFILL_SINCE || "2026-09-01",
  // Role the team pings in #proposal-alerts (@Proposooors)
  PROPOSOOORS_ROLE_ID: process.env.PROPOSOOORS_ROLE_ID || "1331340773643260047",

  // Whitelist qualification thresholds (mirror of the official rules)
  QUALIFY_MIN_SETTLED: 5,
  QUALIFY_MIN_ACCURACY: 0.95,

  // UMA proposer whitelist contract on Polygon (AddressWhitelist) — the
  // dashboard/watcher read getWhitelist() from it to confirm whitelistings
  WHITELIST_CONTRACT_ADDRESS:
    process.env.WHITELIST_CONTRACT_ADDRESS ||
    "0x9F35885CE8f67a942D7B2f4Fbf937987DA08c463",
};

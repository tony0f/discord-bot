const express = require("express");
const path = require("path");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const cookieParser = require("cookie-parser");
const db = require("./db");
const pr = require("./proposalRequests");
const wl = require("./whitelist");
const alertTracker = require("./alertTracker");
const slackAlerts = require("./slackAlerts");
const { registerDiscordProxy } = require("./discordProxy");


const PASSWORD = process.env.DASHBOARD_PASSWORD;
const SESSION_SECRET =
  process.env.DASHBOARD_SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const COOKIE_NAME = "pr_session";
const SESSION_TTL = "12h";

// Simple in-memory login rate limit: 5 failures per IP per 15 minutes
const loginAttempts = new Map();
function tooManyAttempts(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.first > 15 * 60 * 1000) {
    loginAttempts.delete(ip);
    return false;
  }
  return entry.count >= 5;
}
function recordFailure(ip) {
  const entry = loginAttempts.get(ip) || { count: 0, first: Date.now() };
  entry.count++;
  loginAttempts.set(ip, entry);
}

function requireAuth(req, res, next) {
  try {
    const token = req.cookies[COOKIE_NAME];
    jwt.verify(token, SESSION_SECRET);
    return next();
  } catch {
    return res.status(401).json({ error: "unauthorized" });
  }
}

function start(client) {
  if (!db.isEnabled()) {
    console.warn("[Web] Database disabled — dashboard not started.");
    return;
  }
  if (!PASSWORD) {
    console.warn("[Web] DASHBOARD_PASSWORD not set — dashboard not started.");
    return;
  }
  if (!process.env.DASHBOARD_SESSION_SECRET) {
    console.warn("[Web] DASHBOARD_SESSION_SECRET not set — sessions will not survive restarts.");
  }

  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use(cookieParser());

  // Slack entry point for proposer alerts (no-op unless SLACK_* env vars set).
  slackAlerts.registerRoutes(app, client);

  // ---- Auth ----
  app.post("/api/login", (req, res) => {
    const ip = req.ip;
    if (tooManyAttempts(ip)) {
      return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
    }
    const supplied = String(req.body?.password || "");
    const ok =
      supplied.length === PASSWORD.length &&
      crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(PASSWORD));
    if (!ok) {
      recordFailure(ip);
      return res.status(401).json({ error: "Wrong password." });
    }
    loginAttempts.delete(ip);
    const token = jwt.sign({ role: "admin" }, SESSION_SECRET, { expiresIn: SESSION_TTL });
    res.cookie(COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV !== "development",
      maxAge: 12 * 60 * 60 * 1000,
    });
    return res.json({ ok: true });
  });

  app.post("/api/logout", (req, res) => {
    res.clearCookie(COOKIE_NAME);
    res.json({ ok: true });
  });

  app.get("/api/me", requireAuth, (req, res) => res.json({ role: "admin" }));

  // ---- Data ----
  app.get("/api/overview", requireAuth, async (req, res, next) => {
    try {
      const [statusCounts, daily, topUsers, globals] = await Promise.all([
        db.query(
          `SELECT status, COUNT(*)::int AS count FROM proposal_requests GROUP BY status`,
        ),
        db.query(
          `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
                  COUNT(*)::int AS created,
                  COUNT(*) FILTER (WHERE status = 'settled_correct')::int AS correct,
                  COUNT(*) FILTER (WHERE status IN ('settled_incorrect','credit_denied'))::int AS incorrect,
                  COUNT(*) FILTER (WHERE status = 'expired')::int AS expired
           FROM proposal_requests
           WHERE created_at > now() - interval '30 days'
           GROUP BY 1 ORDER BY 1`,
        ),
        db.query(
          `SELECT discord_username AS username, COUNT(*)::int AS requests
           FROM proposal_requests
           WHERE status <> 'invalidated'
           GROUP BY 1 ORDER BY 2 DESC LIMIT 8`,
        ),
        db.query(
          `SELECT COUNT(DISTINCT discord_user_id)::int AS users,
                  COUNT(*)::int AS total,
                  COUNT(*) FILTER (WHERE status = 'settled_correct'
                    AND settled_at > now() - interval '6 months')::int AS correct_6m,
                  COUNT(*) FILTER (WHERE status IN ('settled_incorrect','credit_denied')
                    AND settled_at > now() - interval '6 months')::int AS incorrect_6m
           FROM proposal_requests`,
        ),
      ]);
      const g = globals.rows[0];
      const settled = g.correct_6m + g.incorrect_6m;
      res.json({
        statusCounts: statusCounts.rows,
        daily: daily.rows,
        topUsers: topUsers.rows,
        totals: {
          users: g.users,
          requests: g.total,
          settled6m: settled,
          accuracy6m: settled > 0 ? g.correct_6m / settled : null,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/requests", requireAuth, async (req, res, next) => {
    try {
      const { status, search } = req.query;
      const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      const where = [];
      const params = [];
      if (status && status !== "all") {
        params.push(status);
        where.push(`status = $${params.length}`);
      }
      if (search) {
        params.push(`%${search}%`);
        where.push(
          `(market_question ILIKE $${params.length} OR discord_username ILIKE $${params.length} OR id::text = '${parseInt(search, 10) || 0}')`,
        );
      }
      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const [rows, count] = await Promise.all([
        db.query(
          `SELECT * FROM proposal_requests ${whereSql}
           ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`,
          params,
        ),
        db.query(`SELECT COUNT(*)::int AS n FROM proposal_requests ${whereSql}`, params),
      ]);
      const reportsMap = await pr.getReportsMap(rows.rows.map((r) => r.id));
      res.json({
        total: count.rows[0].n,
        requests: rows.rows.map((r) => ({ ...r, reports: reportsMap[r.id] || [] })),
      });
    } catch (err) {
      next(err);
    }
  });

  // Actions also sync the Discord card + live board
  async function syncDiscord(requestId) {
    try {
      const { editRequestMessage, refreshDashboard } = require("./watcher");
      const request = await pr.getRequestById(requestId);
      if (request) await editRequestMessage(client, request);
      await refreshDashboard(client);
    } catch (err) {
      console.warn("[Web] Discord sync failed:", err.message);
    }
  }

  app.post("/api/requests/:id/invalidate", requireAuth, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      const reason = String(req.body?.reason || "").trim();
      const deleteMessages = !!req.body?.deleteMessages;
      if (!reason) return res.status(400).json({ error: "Reason is required." });
      const request = await pr.getRequestById(id);
      if (!request) return res.status(404).json({ error: "Request not found." });
      if (["settled_correct", "settled_incorrect", "credit_denied"].includes(request.status)) {
        return res.status(409).json({ error: "Settled requests cannot be invalidated." });
      }
      // Denying an under-review credit counts as a loss, not a neutral removal
      const updated =
        request.status === "under_review"
          ? await pr.denyCredit(id, reason)
          : await pr.invalidateRequest(id, reason);
      if (deleteMessages) {
        try {
          const { purgeRequestMessages, refreshDashboard } = require("./watcher");
          await purgeRequestMessages(client, updated);
          await refreshDashboard(client);
        } catch (err) {
          console.warn("[Web] Purge failed:", err.message);
        }
      } else {
        syncDiscord(id);
      }
      res.json({ ok: true, request: updated });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/requests/:id/approve-credit", requireAuth, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      const request = await pr.getRequestById(id);
      if (!request) return res.status(404).json({ error: "Request not found." });
      // under_review → first-time approval; credit_denied → admin reversal
      if (!["under_review", "credit_denied"].includes(request.status)) {
        return res.status(409).json({ error: "Only under-review or credit-denied requests can have credit approved." });
      }
      const updated = await pr.updateRequestStatus(id, {
        status: "settled_correct",
        invalidated_reason: null,
      });
      try {
        const { notifyResult } = require("./watcher");
        await notifyResult(client, updated);
      } catch (err) {
        console.warn("[Web] Credit notification failed:", err.message);
      }
      syncDiscord(id);
      res.json({ ok: true, request: updated });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/requests/:id/warnings", requireAuth, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      const reason = String(req.body?.reason || "").trim();
      if (!reason) return res.status(400).json({ error: "Reason is required." });
      const request = await pr.getRequestById(id);
      if (!request) return res.status(404).json({ error: "Request not found." });
      try {
        await db.query(
          `INSERT INTO request_reports (request_id, reporter_id, reporter_username, reason)
           VALUES ($1, 'dashboard-admin', 'Admin (dashboard)', $2)`,
          [id, reason],
        );
      } catch (err) {
        if (err.code === "23505") {
          return res.status(409).json({ error: "The dashboard already added a warning to this request." });
        }
        throw err;
      }
      syncDiscord(id);
      res.json({ ok: true, reports: await pr.getReports(id) });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/api/requests/:id/warnings", requireAuth, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      const request = await pr.getRequestById(id);
      if (!request) return res.status(404).json({ error: "Request not found." });
      await pr.clearReports(id);
      syncDiscord(id);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Bulk deny: every under-review request that carries community warnings.
  // Pending/proposed requests are deliberately NOT touched — a pre-proposal
  // warning is what routes a correct settlement to under_review in the first
  // place; clearing it early would silently auto-credit the request.
  const WARNED_UNDER_REVIEW_SQL = `
    SELECT r.id FROM proposal_requests r
    WHERE r.status = 'under_review'
      AND EXISTS (SELECT 1 FROM request_reports rr WHERE rr.request_id = r.id)
    ORDER BY r.id`;

  app.get("/api/requests/warned", requireAuth, async (req, res, next) => {
    try {
      const rows = await db.query(WARNED_UNDER_REVIEW_SQL);
      res.json({ ids: rows.rows.map((r) => r.id) });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/requests/deny-warned", requireAuth, async (req, res, next) => {
    try {
      const reason = String(req.body?.reason || "").trim();
      if (!reason) return res.status(400).json({ error: "Reason is required." });
      const rows = await db.query(WARNED_UNDER_REVIEW_SQL);
      const denied = [];
      for (const { id } of rows.rows) {
        await pr.denyCredit(id, reason);
        // clearReports returns the fresh row (credit_denied, no warnings)
        const updated = await pr.clearReports(id);
        denied.push(id);
        try {
          const { editRequestMessage } = require("./watcher");
          await editRequestMessage(client, updated);
        } catch (err) {
          console.warn(`[Web] Card sync failed for #${id}:`, err.message);
        }
      }
      if (denied.length) {
        try {
          const { refreshDashboard } = require("./watcher");
          await refreshDashboard(client);
        } catch (err) {
          console.warn("[Web] Board refresh failed:", err.message);
        }
      }
      res.json({ ok: true, denied: denied.length, ids: denied });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/leaderboard", requireAuth, async (req, res, next) => {
    try {
      const leaderboard = await pr.getLeaderboard(500);
      const ids = leaderboard.map((r) => r.userId);
      const flags = ids.length
        ? await db.query(`SELECT * FROM user_flags WHERE discord_user_id = ANY($1)`, [ids])
        : { rows: [] };
      const flagsById = Object.fromEntries(flags.rows.map((f) => [f.discord_user_id, f]));
      res.json({
        leaderboard: leaderboard.map((r) => ({
          ...r,
          flags: flagsById[r.userId] || {
            contacted: false,
            whitelisted: false,
            wallet: null,
            note: null,
          },
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  // Whitelist workflow tracking (dashboard-only). Upserts the user's flags.
  app.put("/api/users/:userId/flags", requireAuth, async (req, res, next) => {
    try {
      const userId = String(req.params.userId);
      if (!/^\d{5,25}$/.test(userId)) {
        return res.status(400).json({ error: "Invalid user id." });
      }
      const { contacted, whitelisted, batchExcluded, wallet, note, username } = req.body || {};
      if (wallet && !/^0x[a-fA-F0-9]{40}$/.test(String(wallet).trim())) {
        return res.status(400).json({ error: "Wallet must be a valid EVM address (0x + 40 hex chars)." });
      }
      const result = await db.query(
        `INSERT INTO user_flags (discord_user_id, username, contacted, whitelisted, batch_excluded, wallet, note, updated_at)
         VALUES ($1, $2, COALESCE($3, FALSE), COALESCE($4, FALSE), COALESCE($9, FALSE), $5, $6, now())
         ON CONFLICT (discord_user_id) DO UPDATE SET
           username = COALESCE(EXCLUDED.username, user_flags.username),
           contacted = COALESCE($3, user_flags.contacted),
           whitelisted = COALESCE($4, user_flags.whitelisted),
           batch_excluded = COALESCE($9, user_flags.batch_excluded),
           wallet = CASE WHEN $7 THEN $5 ELSE user_flags.wallet END,
           note = CASE WHEN $8 THEN $6 ELSE user_flags.note END,
           updated_at = now()
         RETURNING *`,
        [
          userId,
          username || null,
          typeof contacted === "boolean" ? contacted : null,
          typeof whitelisted === "boolean" ? whitelisted : null,
          wallet ? String(wallet).trim() : null,
          note != null ? String(note).slice(0, 500) : null,
          wallet !== undefined,
          note !== undefined,
          typeof batchExcluded === "boolean" ? batchExcluded : null,
        ],
      );
      res.json({ flags: result.rows[0] });
    } catch (err) {
      next(err);
    }
  });

  // Monthly whitelist batch: qualified users not yet whitelisted, split into
  // ready (wallet on file, sheet-ready copyText) and missing-wallet.
  app.get("/api/whitelist/batch", requireAuth, async (req, res, next) => {
    try {
      res.json(await wl.getWhitelistBatch());
    } catch (err) {
      next(err);
    }
  });

  // On-demand on-chain sync: marks stored wallets found in the AddressWhitelist
  // contract as whitelisted (never unsets).
  app.post("/api/whitelist/sync", requireAuth, async (req, res, next) => {
    try {
      const result = await wl.syncWhitelistFlags();
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Manually send the wallet-collection reminder to #proposal-requests (the
  // same message the bot posts automatically on the 1st).
  app.post("/api/whitelist/remind", requireAuth, async (req, res, next) => {
    try {
      res.json(await wl.sendWalletReminder(client));
    } catch (err) {
      next(err);
    }
  });

  // Proposer-alerts tracker: alert list (with per-request lifecycle) + stats.
  app.get("/api/alerts", requireAuth, async (req, res, next) => {
    try {
      res.json({ alerts: await alertTracker.listAlerts({}) });
    } catch (err) {
      next(err);
    }
  });
  app.get("/api/alerts/stats", requireAuth, async (req, res, next) => {
    try {
      res.json(await alertTracker.getStats());
    } catch (err) {
      next(err);
    }
  });

  // Reminder for everything still open: preview (links + tracked counts)…
  app.get("/api/alerts/reminder", requireAuth, async (req, res, next) => {
    try {
      res.json({ links: await alertTracker.getReminderPreview() });
    } catch (err) {
      next(err);
    }
  });
  // …and send (re-resolves each link live, posts team-format reminder).
  app.post("/api/alerts/remind", requireAuth, async (req, res, next) => {
    try {
      res.json(await alertTracker.sendReminder(client));
    } catch (err) {
      if (/No tracked requests|Nothing is open/.test(err.message || "")) {
        return res.status(400).json({ error: err.message });
      }
      next(err);
    }
  });

  // Remove a tracked alert (e.g. a deleted test message); request rows cascade.
  app.delete("/api/alerts/:id", requireAuth, async (req, res, next) => {
    try {
      const deleted = await alertTracker.deleteAlert({ id: Number(req.params.id) });
      res.json({ deleted });
    } catch (err) {
      next(err);
    }
  });

  // Send a proposer alert to #proposal-alerts from the dashboard, in the
  // team's usual format (@Proposooors ping + per-link open-request counts).
  app.post("/api/alerts/send", requireAuth, async (req, res, next) => {
    try {
      const { links, note } = req.body || {};
      const list = Array.isArray(links)
        ? links
        : String(links || "")
            .split(/\s+/)
            .filter(Boolean);
      const result = await alertTracker.sendAlert(client, { links: list, note });
      res.json(result);
    } catch (err) {
      if (/No valid|No requests|2000-character/.test(err.message || "")) {
        return res.status(400).json({ error: err.message });
      }
      next(err);
    }
  });

  app.get("/api/settings", requireAuth, async (req, res, next) => {
    try {
      res.json({ settings: await db.getSettings() });
    } catch (err) {
      next(err);
    }
  });

  const EDITABLE_SETTINGS = new Set([
    "credit_window_hours",
    "max_active_per_user",
    "daily_request_limit",
    "poll_interval_minutes",
  ]);
  app.put("/api/settings", requireAuth, async (req, res, next) => {
    try {
      const updates = req.body || {};
      for (const [key, value] of Object.entries(updates)) {
        if (!EDITABLE_SETTINGS.has(key)) {
          return res.status(400).json({ error: `Setting "${key}" is not editable.` });
        }
        const n = parseInt(value, 10);
        if (Number.isNaN(n) || n < 1 || n > 10000) {
          return res.status(400).json({ error: `Invalid value for ${key}.` });
        }
        await db.setSetting(key, n);
      }
      res.json({ settings: await db.getSettings() });
    } catch (err) {
      next(err);
    }
  });

  registerDiscordProxy(app, client);

  // ---- Static dashboard ----
  const distDir = path.join(__dirname, "..", "dashboard", "dist");
  app.use(express.static(distDir));
  app.get(/^\/(?!api\/).*/, (req, res) => {
    res.sendFile(path.join(distDir, "index.html"), (err) => {
      if (err) res.status(404).send("Dashboard build not found. Run: npm run build");
    });
  });

  app.use((err, req, res, _next) => {
    console.error("[Web] API error:", err);
    res.status(500).json({ error: "Internal error." });
  });

  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`[Web] Dashboard listening on :${port}`));
}

module.exports = { start };

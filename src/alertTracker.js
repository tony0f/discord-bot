// Proposer-alerts tracker. The RL team posts alerts in #proposal-alerts with
// explorer.uma.xyz/requests links (a query: ?q=<slug or title>, or tag/date
// filters). This module records each alert, resolves its links against the
// oracle API (the explorer's backend) into the concrete request ROUNDS that
// were open for proposal at alert time, and follows each round until it is
// proposed/settled — so the dashboard can show whether alerts get acted on,
// how fast, and how the reward relates to that.
//
// Alert→request semantics: a round counts for an alert when, at the moment
// the alert was sent, the round existed (request_time <= sent_at) and was not
// yet proposed or settled. Rounds already proposed when the alert went out
// did not need the alert and are excluded. Because resolution replays the
// link's query with status=all plus those time filters, live capture and the
// one-time history backfill share one code path.
const db = require("./db");
const oracle = require("./oracleApi");
const {
  PROPOSAL_ALERTS_CHANNEL_ID,
  VERIFIERS_ALERTS_CHANNEL_ID,
  ALERTS_BACKFILL_SINCE,
  PROPOSOOORS_ROLE_ID,
} = require("./config");

const logPrefix = "[Alerts]";
const LINK_RE = /https?:\/\/explorer\.uma\.xyz\/requests\?[^\s)>\]]+/g;

// Explorer query params forwarded verbatim to the oracle API (same names).
// status is NOT forwarded: we always query status=all and reconstruct
// "open at alert time" ourselves, which also works months later.
const SCALAR_PARAMS = [
  "q",
  "proposer",
  "disputer",
  "tags_any",
  "integrations",
  "integration_mode",
  "creation_sources",
  "oracle_types",
  "sports_market_types",
  "date_field",
  "date_start",
  "date_end",
  "end_date_start",
  "end_date_end",
  "bond_min",
  "bond_max",
  "reward_min",
  "reward_max",
  "liveness_min",
  "liveness_max",
];
const ARRAY_PARAMS = ["tags_any_exact", "tags_exclude_exact"];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseAlertLinks(content) {
  const links = [];
  const seen = new Set();
  for (const match of (content || "").matchAll(LINK_RE)) {
    const url = match[0].replace(/[),.\]]+$/, "");
    if (seen.has(url)) continue;
    seen.add(url);
    let params;
    try {
      params = new URL(url).searchParams;
    } catch {
      continue;
    }
    const query = {};
    for (const key of SCALAR_PARAMS) {
      const value = params.get(key);
      if (value) query[key] = value;
    }
    for (const key of ARRAY_PARAMS) {
      const values = params.getAll(key);
      if (values.length > 0) query[key] = values;
    }
    links.push({ url, query, status: params.get("status") || "" });
  }
  return links;
}

// Replays a link's query and returns the rounds open for proposal at sentAt.
async function resolveLink(link, sentAt) {
  const { rows, truncated } = await oracle.listAllRequests({
    ...link.query,
    status: "all",
    include_polymarket_v2: "true",
  });
  const t = sentAt.getTime();
  const matched = rows.filter((row) => {
    const requested = row.request_time ? Date.parse(row.request_time) : NaN;
    if (!(requested <= t)) return false; // round didn't exist yet
    if (row.proposal_time && Date.parse(row.proposal_time) < t) return false; // already proposed
    if (row.settlement_time && Date.parse(row.settlement_time) < t) return false; // already done
    return true;
  });
  return { matched, truncated, scanned: rows.length };
}

async function upsertAlertRequest(alertId, row, sourceLink) {
  await db.query(
    `INSERT INTO alert_requests (
       alert_id, question_id, request_timestamp, pm2_request_id, requester,
       title, market_slug, event_slug, tags, oracle_type, creation_source,
       reward_amount, reward_symbol, bond_amount, end_date,
       request_time, proposal_time, dispute_time, settlement_time,
       oracle_status, proposed_price, settled_price, source_link, last_checked
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23, now())
     ON CONFLICT (alert_id, question_id, request_timestamp) DO UPDATE SET
       proposal_time = EXCLUDED.proposal_time,
       dispute_time = EXCLUDED.dispute_time,
       settlement_time = EXCLUDED.settlement_time,
       oracle_status = EXCLUDED.oracle_status,
       proposed_price = EXCLUDED.proposed_price,
       settled_price = EXCLUDED.settled_price,
       source_link = COALESCE(alert_requests.source_link, EXCLUDED.source_link),
       last_checked = now()`,
    [
      alertId,
      row.question_id || row.polymarket_v2_request_id,
      row.request_timestamp,
      row.polymarket_v2_request_id || null,
      row.requester || null,
      row.title || null,
      row.market_slug || null,
      row.event_slug || null,
      JSON.stringify(row.tags || []),
      row.oracle_type || null,
      row.creation_source || null,
      row.reward?.display_amount ?? null,
      row.reward?.symbol ?? null,
      row.bond?.display_amount ?? null,
      row.end_date || null,
      row.request_time || null,
      row.proposal_time || null,
      row.dispute_time || null,
      row.settlement_time || null,
      row.status || null,
      row.proposed_price ?? null,
      row.settled_price ?? null,
      sourceLink || null,
    ],
  );
}

// Records one alert message and resolves its links. Idempotent by message id
// (re-processing an already-recorded message is a no-op), so the backfill can
// be re-run safely and the live listener can't double-insert.
async function recordAlert({ messageId, channelId, authorId, authorName, content, sentAt }) {
  const links = parseAlertLinks(content);
  if (links.length === 0) return null;

  const inserted = await db.query(
    `INSERT INTO proposer_alerts (message_id, channel_id, author_id, author_name, content, sent_at, links)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (message_id) DO NOTHING
     RETURNING id`,
    [
      messageId,
      channelId,
      authorId || null,
      authorName || null,
      (content || "").slice(0, 2000),
      sentAt,
      JSON.stringify(links.map((l) => ({ url: l.url, status: l.status }))),
    ],
  );
  if (inserted.rows.length === 0) return null; // already recorded
  const alertId = inserted.rows[0].id;

  let requestCount = 0;
  const errors = [];
  for (const link of links) {
    try {
      const { matched, truncated } = await resolveLink(link, sentAt);
      if (truncated) errors.push(`query too broad (truncated): ${link.url}`);
      for (const row of matched) {
        await upsertAlertRequest(alertId, row, link.url);
        requestCount++;
      }
    } catch (err) {
      errors.push(`${err.message}: ${link.url}`);
    }
    await sleep(150);
  }
  if (errors.length > 0) {
    await db.query(`UPDATE proposer_alerts SET resolve_error = $2 WHERE id = $1`, [
      alertId,
      errors.join(" | ").slice(0, 1000),
    ]);
  }
  console.log(
    `${logPrefix} Recorded alert ${messageId} by ${authorName}: ${links.length} link(s) → ${requestCount} open request(s)` +
      (errors.length ? ` (${errors.length} error(s))` : ""),
  );
  return { alertId, requestCount, errors };
}

// Live listener wired to messageCreate: capture alerts the moment they land.
async function handleMessage(client, message) {
  if (!db.isEnabled()) return;
  if (message.channelId !== PROPOSAL_ALERTS_CHANNEL_ID) return;
  if (message.author?.id === client.user?.id) return;
  const result = await recordAlert({
    messageId: message.id,
    channelId: message.channelId,
    authorId: message.author?.id,
    authorName: message.author?.username,
    content: message.content,
    sentAt: new Date(message.createdTimestamp),
  });
  if (result && result.requestCount > 0) {
    // Subtle confirmation that the alert was captured; ignore if the bot
    // lacks Add Reactions in the channel.
    await message.react("📊").catch(() => {});
  }
}

// Resolves the given links live (rounds currently open for proposal) and
// formats the team-style alert message. Shared by the dashboard send and the
// Slack preview, so a preview always shows exactly what would be posted.
// Does NOT refuse zero open requests — callers decide (the preview wants to
// show "nothing open" instead of erroring).
async function buildAlert({ links, note } = {}) {
  const parsed = parseAlertLinks((links || []).join("\n"));
  if (parsed.length === 0) {
    throw new Error("No valid explorer.uma.xyz/requests?... links provided");
  }

  const now = new Date();
  const sections = [];
  for (const link of parsed) {
    const { matched } = await resolveLink(link, now);
    // Human label so proposers see WHAT it is without clicking: one round →
    // its market title; several rounds sharing an event → the event slug.
    let label = null;
    if (matched.length === 1) {
      label = matched[0].title || null;
    } else if (matched.length > 1) {
      const slugs = new Set(matched.map((r) => r.event_slug).filter(Boolean));
      if (slugs.size === 1) label = [...slugs][0].replace(/-/g, " ");
    }
    if (label) {
      label = label.trim();
      if (label.length > 80) label = label.slice(0, 79) + "…";
    }
    sections.push({ url: link.url, count: matched.length, label: label || null });
    await sleep(150);
  }
  const totalOpen = sections.reduce((n, s) => n + s.count, 0);

  const body = sections
    .map(
      (s) =>
        `${s.count} request${s.count === 1 ? "" : "s"} in this event${
          s.label ? ` — **${s.label}**` : ""
        }:\n${s.url}`,
    )
    .join("\n\n");
  const content =
    `<@&${PROPOSOOORS_ROLE_ID}>\n\n` +
    (note && note.trim() ? `${note.trim().slice(0, 400)}\n\n` : "") +
    `${body}\n\n**DYOR**`;
  return { sections, totalOpen, content };
}

// Sends an alert to #proposal-alerts from the dashboard or Slack, in the
// team's own format: @Proposooors ping, "N requests in this event:" + link
// per link, optional note, **DYOR**. Counts come from resolving each link
// right now; a send with zero open requests is refused so the role never
// gets pinged for nothing. The sent message is recorded like any team alert
// (author defaults to "dashboard"; Slack passes the Slack username).
async function sendAlert(client, { links, note, authorName, authorId } = {}) {
  if (!db.isEnabled()) throw new Error("Database not configured");
  const { sections, totalOpen, content } = await buildAlert({ links, note });
  if (totalOpen === 0) {
    throw new Error(
      "No requests are currently open for proposal under these links — alert not sent",
    );
  }
  if (content.length > 2000) {
    throw new Error("Alert is longer than Discord's 2000-character limit — use fewer links");
  }

  const channel = await client.channels.fetch(PROPOSAL_ALERTS_CHANNEL_ID);
  const message = await channel.send({
    content,
    allowedMentions: { roles: [PROPOSOOORS_ROLE_ID] },
  });
  const result = await recordAlert({
    messageId: message.id,
    channelId: message.channelId,
    authorId: authorId || client.user?.id,
    authorName: authorName || "dashboard",
    content,
    sentAt: new Date(message.createdTimestamp),
  });
  if (result && result.requestCount > 0) await message.react("📊").catch(() => {});
  return {
    alertId: result?.alertId ?? null,
    messageId: message.id,
    url: message.url,
    requestCount: result?.requestCount ?? 0,
    sections,
    content,
  };
}

// Removes a tracked alert (its request rows cascade). Used by the dashboard
// delete button and by the Discord messageDelete listener, so deleting a test
// alert in either place keeps the stats clean.
async function deleteAlert({ id, messageId }) {
  if (!db.isEnabled()) return 0;
  const result = id
    ? await db.query(`DELETE FROM proposer_alerts WHERE id = $1`, [id])
    : await db.query(`DELETE FROM proposer_alerts WHERE message_id = $1`, [messageId]);
  if (result.rowCount > 0) {
    console.log(`${logPrefix} Deleted alert ${id ? `#${id}` : messageId} from tracking`);
  }
  return result.rowCount;
}

// If a tracked alert message is deleted in Discord, drop it from tracking too.
async function handleMessageDelete(message) {
  if (!db.isEnabled()) return;
  if (message.channelId !== PROPOSAL_ALERTS_CHANNEL_ID) return;
  await deleteAlert({ messageId: message.id });
}

// Links that still have tracked rounds open for proposal (nothing proposed or
// settled yet), grouped by the original alert link — the reminder's shape.
async function getReminderPreview() {
  const { rows } = await db.query(
    `SELECT COALESCE(ar.source_link, pa.links->0->>'url') AS url,
            COUNT(*)::int AS tracked_open,
            MIN(pa.sent_at) AS first_alerted
     FROM alert_requests ar
     JOIN proposer_alerts pa ON pa.id = ar.alert_id
     WHERE ar.proposal_time IS NULL
       AND ar.settlement_time IS NULL
       AND COALESCE(ar.oracle_status, '') NOT IN ('expired', 'deleted', 'not_found')
       AND (ar.end_date IS NULL OR ar.end_date <= now())
     GROUP BY 1
     ORDER BY 3`,
  );
  return rows.filter((r) => r.url).map((r) => ({
    url: r.url,
    trackedOpen: r.tracked_open,
    firstAlerted: r.first_alerted,
  }));
}

// Adds a past-events-only guard to an explorer link: date_field=end_date (if
// none set) + date_end=<today>. Recurring fixtures reuse the same title/slug
// query, so a September alert's link can now match a NEW round for a game that
// hasn't been played yet — proposing on that would be P4 (too early). The
// guard keeps both the reminder's counts and the page the link opens limited
// to events that already happened.
function withPastOnlyGuard(url, today) {
  try {
    const u = new URL(url);
    if (!u.searchParams.get("date_field")) u.searchParams.set("date_field", "end_date");
    const existing = u.searchParams.get("date_end");
    if (!existing || existing > today) u.searchParams.set("date_end", today);
    return u.toString();
  } catch {
    return url;
  }
}

// Posts a reminder in #proposal-alerts for everything still open: re-resolves
// each original alert link live (so counts are current and anything proposed
// in the meantime drops out) and sends the team-format message. Links and
// counts are guarded to past events only (see withPastOnlyGuard). NOT recorded
// as a new alert — the rounds are already tracked under their original alerts,
// and recording the reminder would double-count them in the stats.
async function sendReminder(client) {
  if (!db.isEnabled()) throw new Error("Database not configured");
  const candidates = await getReminderPreview();
  if (candidates.length === 0) {
    throw new Error("No tracked requests are still open — nothing to remind about");
  }

  const today = new Date().toISOString().slice(0, 10);
  const sections = [];
  for (const c of candidates) {
    const guardedUrl = withPastOnlyGuard(c.url, today);
    const [link] = parseAlertLinks(guardedUrl);
    if (!link) continue;
    try {
      const { matched } = await resolveLink(link, new Date());
      // Belt and suspenders: the API filter is day-granular, so also drop
      // anything whose end time is still in the future.
      const actionable = matched.filter(
        (row) => !row.end_date || Date.parse(row.end_date) <= Date.now(),
      );
      if (actionable.length > 0) sections.push({ url: guardedUrl, count: actionable.length });
    } catch {
      sections.push({ url: guardedUrl, count: c.trackedOpen }); // API hiccup: use tracked count
    }
    await sleep(150);
  }
  if (sections.length === 0) {
    throw new Error("Nothing is open for proposal right now under the tracked links");
  }

  // Chunk into <=2000-char messages; only the first pings the role.
  const header = `<@&${PROPOSOOORS_ROLE_ID}>\n\n⏰ Reminder — still open for proposal:\n\n`;
  const footer = "\n**DYOR**";
  const chunks = [];
  let current = header;
  for (const s of sections) {
    const block = `${s.count} request${s.count === 1 ? "" : "s"} in this event:\n${s.url}\n\n`;
    if (current.length + block.length + footer.length > 2000) {
      chunks.push(current);
      current = "";
    }
    current += block;
  }
  chunks.push(current);

  const channel = await client.channels.fetch(PROPOSAL_ALERTS_CHANNEL_ID);
  const messageIds = [];
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const message = await channel.send({
      content: chunks[i].trimEnd() + (isLast ? `\n${footer}` : ""),
      allowedMentions: { roles: i === 0 ? [PROPOSOOORS_ROLE_ID] : [] },
    });
    messageIds.push(message.id);
  }
  const total = sections.reduce((n, s) => n + s.count, 0);
  console.log(
    `${logPrefix} Reminder sent: ${total} open request(s) across ${sections.length} link(s), ${messageIds.length} message(s)`,
  );
  return { sections, total, messageIds };
}

// One-time: fill source_link on rows recorded before the column existed.
// Single-link alerts are a direct UPDATE; multi-link alerts replay each link's
// query (same as recordAlert) and tag the rows it matches.
async function backfillSourceLinks() {
  await db.query(
    `UPDATE alert_requests ar
     SET source_link = pa.links->0->>'url'
     FROM proposer_alerts pa
     WHERE pa.id = ar.alert_id
       AND ar.source_link IS NULL
       AND jsonb_array_length(pa.links) = 1`,
  );
  const { rows: multi } = await db.query(
    `SELECT DISTINCT pa.id, pa.sent_at, pa.links
     FROM proposer_alerts pa
     JOIN alert_requests ar ON ar.alert_id = pa.id
     WHERE ar.source_link IS NULL
       AND jsonb_array_length(pa.links) > 1`,
  );
  for (const alert of multi) {
    for (const stored of alert.links || []) {
      const [link] = parseAlertLinks(stored.url || "");
      if (!link) continue;
      try {
        const { matched } = await resolveLink(link, new Date(alert.sent_at));
        for (const row of matched) {
          await db.query(
            `UPDATE alert_requests SET source_link = $4
             WHERE alert_id = $1 AND question_id = $2 AND request_timestamp = $3
               AND source_link IS NULL`,
            [alert.id, row.question_id || row.polymarket_v2_request_id, row.request_timestamp, link.url],
          );
        }
      } catch (err) {
        console.warn(`${logPrefix} Source-link backfill failed for ${link.url}:`, err.message);
      }
      await sleep(150);
    }
  }
  console.log(`${logPrefix} Source-link backfill done (${multi.length} multi-link alert(s) replayed)`);
}

// Refreshes unsettled tracked rounds (proposal/dispute/settlement times,
// status, prices) via the per-round detail endpoint. Called once per watcher
// cycle; works through the backlog oldest-checked first.
async function refreshPending({ limit = 40 } = {}) {
  if (!db.isEnabled()) return 0;
  const { rows } = await db.query(
    `SELECT id, question_id, request_timestamp, pm2_request_id, requester
     FROM alert_requests
     WHERE settlement_time IS NULL
       AND oracle_status IS DISTINCT FROM 'not_found'
     ORDER BY last_checked ASC NULLS FIRST
     LIMIT $1`,
    [limit],
  );
  let updated = 0;
  for (const row of rows) {
    try {
      const detail = await oracle.getRequestDetail({
        questionId: row.question_id,
        requestTimestamp: row.request_timestamp,
        requester: row.requester,
        pm2RequestId: row.pm2_request_id,
      });
      await db.query(
        `UPDATE alert_requests SET
           proposal_time = $2, dispute_time = $3, settlement_time = $4,
           oracle_status = $5, proposed_price = $6, settled_price = $7,
           reward_amount = COALESCE($8, reward_amount),
           reward_symbol = COALESCE($9, reward_symbol),
           last_checked = now()
         WHERE id = $1`,
        [
          row.id,
          detail.proposal_time || null,
          detail.dispute_time || null,
          detail.settlement_time || null,
          detail.status || null,
          detail.proposed_price ?? null,
          detail.settled_price ?? null,
          detail.reward?.display_amount ?? detail.reward_display?.display_amount ?? null,
          detail.reward?.symbol ?? detail.reward_display?.symbol ?? null,
        ],
      );
      updated++;
    } catch (err) {
      if (err.status === 404) {
        await db.query(
          `UPDATE alert_requests SET oracle_status = 'not_found', last_checked = now() WHERE id = $1`,
          [row.id],
        );
      } else {
        console.warn(`${logPrefix} Refresh failed for row ${row.id}:`, err.message);
        await db.query(`UPDATE alert_requests SET last_checked = now() WHERE id = $1`, [row.id]);
      }
    }
    await sleep(200);
  }
  return updated;
}

// One-time history backfill: walks #proposal-alerts back to
// ALERTS_BACKFILL_SINCE and records every alert message. Settings-deduped.
async function backfillHistory(client) {
  const channel = await client.channels.fetch(PROPOSAL_ALERTS_CHANNEL_ID).catch(() => null);
  if (!channel) throw new Error("#proposal-alerts channel not accessible");
  const sinceMs = Date.parse(`${ALERTS_BACKFILL_SINCE}T00:00:00Z`);

  const messages = [];
  let before;
  for (;;) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (batch.size === 0) break;
    const sorted = [...batch.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
    let reachedStart = false;
    for (const m of sorted) {
      if (m.createdTimestamp < sinceMs) {
        reachedStart = true;
        break;
      }
      messages.push(m);
      before = m.id;
    }
    if (reachedStart || batch.size < 100) break;
  }
  messages.reverse(); // chronological, so alert ids follow time order

  let recorded = 0;
  let requests = 0;
  let errors = 0;
  for (const m of messages) {
    try {
      const result = await recordAlert({
        messageId: m.id,
        channelId: m.channelId,
        authorId: m.author?.id,
        authorName: m.author?.username,
        content: m.content,
        sentAt: new Date(m.createdTimestamp),
      });
      if (result) {
        recorded++;
        requests += result.requestCount;
        errors += result.errors.length;
      }
    } catch (err) {
      errors++;
      console.error(`${logPrefix} Backfill failed for message ${m.id}:`, err.message);
    }
  }

  const summary =
    `📊 Proposer-alerts backfill: scanned **${messages.length}** messages since ${ALERTS_BACKFILL_SINCE}, ` +
    `recorded **${recorded}** alerts covering **${requests}** open requests` +
    (errors ? ` (${errors} resolution error(s) — see dashboard)` : "") +
    `. Tracking is live from now on; stats are on the dashboard's Alerts page.`;
  console.log(`${logPrefix} ${summary}`);
  try {
    const alerts = await client.channels.fetch(VERIFIERS_ALERTS_CHANNEL_ID).catch(() => null);
    if (alerts) await alerts.send({ content: summary });
  } catch (err) {
    console.warn(`${logPrefix} Could not announce the backfill:`, err.message);
  }
}

// Called once per watcher cycle. The backfill self-dedupes via settings
// (flag set FIRST, like every other one-time task); the refresher is cheap.
async function runScheduledTasks(client) {
  if (!db.isEnabled()) return;
  const settings = await db.getSettings();
  if (settings.alerts_backfill_done !== "1") {
    await db.setSetting("alerts_backfill_done", "1");
    try {
      await backfillHistory(client);
    } catch (err) {
      console.error(`${logPrefix} Backfill failed:`, err.message);
      await db.setSetting("alerts_backfill_done", "0"); // retry next cycle
    }
  }
  if (settings.alerts_sourcelink_done !== "1") {
    await db.setSetting("alerts_sourcelink_done", "1");
    try {
      await backfillSourceLinks();
    } catch (err) {
      console.error(`${logPrefix} Source-link backfill failed:`, err.message);
      await db.setSetting("alerts_sourcelink_done", "0"); // retry next cycle
    }
  }
  try {
    await refreshPending({});
  } catch (err) {
    console.error(`${logPrefix} Refresh failed:`, err.message);
  }
}

// ---------------------------------------------------------------------------
// Dashboard queries
// ---------------------------------------------------------------------------

function categorize(row) {
  if (row.proposal_time) return "proposed";
  if (
    row.settlement_time ||
    ["expired", "deleted", "not_found"].includes(row.oracle_status || "")
  ) {
    return "closed_unproposed";
  }
  return "open";
}

function minutesBetween(a, b) {
  return Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000));
}

function quantile(sortedValues, q) {
  if (sortedValues.length === 0) return null;
  const pos = (sortedValues.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sortedValues[base + 1];
  return next !== undefined
    ? sortedValues[base] + rest * (next - sortedValues[base])
    : sortedValues[base];
}

// Full alert list (newest first) with nested request rows, for the table.
async function listAlerts({ limit = 300 } = {}) {
  const alerts = await db.query(
    `SELECT * FROM proposer_alerts ORDER BY sent_at DESC LIMIT $1`,
    [limit],
  );
  if (alerts.rows.length === 0) return [];
  const ids = alerts.rows.map((a) => a.id);
  const requests = await db.query(
    `SELECT * FROM alert_requests WHERE alert_id = ANY($1) ORDER BY request_time`,
    [ids],
  );
  const byAlert = new Map();
  for (const r of requests.rows) {
    if (!byAlert.has(r.alert_id)) byAlert.set(r.alert_id, []);
    byAlert.get(r.alert_id).push({
      id: r.id,
      questionId: r.question_id,
      requestTimestamp: r.request_timestamp,
      title: r.title,
      marketSlug: r.market_slug,
      eventSlug: r.event_slug,
      oracleType: r.oracle_type,
      creationSource: r.creation_source,
      reward: r.reward_amount === null ? null : parseFloat(r.reward_amount),
      rewardSymbol: r.reward_symbol,
      bond: r.bond_amount === null ? null : parseFloat(r.bond_amount),
      requestTime: r.request_time,
      proposalTime: r.proposal_time,
      disputeTime: r.dispute_time,
      settlementTime: r.settlement_time,
      oracleStatus: r.oracle_status,
      sourceLink: r.source_link,
      category: categorize(r),
    });
  }
  return alerts.rows.map((a) => {
    const reqs = byAlert.get(a.id) || [];
    const proposed = reqs.filter((r) => r.category === "proposed");
    const ttps = proposed
      .map((r) => minutesBetween(a.sent_at, r.proposalTime))
      .sort((x, y) => x - y);
    const rewards = [...new Set(reqs.map((r) => r.reward).filter((v) => v !== null))].sort(
      (x, y) => x - y,
    );
    return {
      rewards, // distinct reward values, ascending (brackets share a reward)
      rewardSymbol: reqs.find((r) => r.rewardSymbol)?.rewardSymbol || null,
      id: a.id,
      messageId: a.message_id,
      author: a.author_name,
      sentAt: a.sent_at,
      content: a.content,
      links: a.links,
      resolveError: a.resolve_error,
      requests: reqs,
      requestCount: reqs.length,
      proposedCount: proposed.length,
      openCount: reqs.filter((r) => r.category === "open").length,
      medianMinutesToProposal: quantile(ttps, 0.5),
    };
  });
}

const REWARD_BUCKETS = [
  { key: "<$1", min: 0, max: 1 },
  { key: "$1–2", min: 1, max: 2 },
  { key: "$2–5", min: 2, max: 5 },
  { key: "$5–10", min: 5, max: 10 },
  { key: "$10+", min: 10, max: Infinity },
];

const TTP_BUCKETS = [
  { key: "<1h", max: 60 },
  { key: "1–3h", max: 180 },
  { key: "3–6h", max: 360 },
  { key: "6–12h", max: 720 },
  { key: "12–24h", max: 1440 },
  { key: "1–3d", max: 4320 },
  { key: ">3d", max: Infinity },
];

// Aggregate stats for the charts.
async function getStats() {
  const { rows } = await db.query(
    `SELECT ar.*, pa.sent_at, pa.author_name
     FROM alert_requests ar
     JOIN proposer_alerts pa ON pa.id = ar.alert_id`,
  );
  const alertCount = (await db.query(`SELECT COUNT(*)::int AS n FROM proposer_alerts`)).rows[0].n;

  const ttpMinutes = [];
  const rewardBuckets = REWARD_BUCKETS.map((b) => ({ bucket: b.key, total: 0, proposed: 0 }));
  // Reward vs speed: per reward bucket, how fast proposals landed
  const speedByReward = REWARD_BUCKETS.map((b) => ({
    bucket: b.key,
    fast: 0, // proposed < 1h after the alert
    sameDay: 0, // 1–24h
    slow: 0, // > 1 day
    unproposed: 0, // still open or closed without a proposal
    medianMinutes: null,
    _ttps: [],
  }));
  const ttpHistogram = TTP_BUCKETS.map((b) => ({ bucket: b.key, count: 0 }));
  const weeklyMap = new Map();
  const totals = { requests: rows.length, proposed: 0, open: 0, closedUnproposed: 0 };
  const rewardsProposed = [];
  const rewardsUnproposed = [];

  for (const r of rows) {
    const category = categorize(r);
    if (category === "proposed") totals.proposed++;
    else if (category === "open") totals.open++;
    else totals.closedUnproposed++;

    const reward = r.reward_amount === null ? null : parseFloat(r.reward_amount);
    if (reward !== null) {
      const bucketIndex = REWARD_BUCKETS.findIndex((b) => reward >= b.min && reward < b.max);
      if (bucketIndex >= 0) {
        rewardBuckets[bucketIndex].total++;
        if (category === "proposed") rewardBuckets[bucketIndex].proposed++;
        const sb = speedByReward[bucketIndex];
        if (category === "proposed") {
          const minutes = minutesBetween(r.sent_at, r.proposal_time);
          sb._ttps.push(minutes);
          if (minutes < 60) sb.fast++;
          else if (minutes < 1440) sb.sameDay++;
          else sb.slow++;
        } else {
          sb.unproposed++;
        }
      }
      (category === "proposed" ? rewardsProposed : rewardsUnproposed).push(reward);
    }

    if (category === "proposed") {
      const minutes = minutesBetween(r.sent_at, r.proposal_time);
      ttpMinutes.push(minutes);
      const bucket = TTP_BUCKETS.findIndex((b) => minutes < b.max);
      if (bucket >= 0) ttpHistogram[bucket].count++;
    }

    // ISO week bucket (Monday) for the trend chart
    const d = new Date(r.sent_at);
    const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const week = monday.toISOString().slice(0, 10);
    if (!weeklyMap.has(week)) weeklyMap.set(week, { week, proposed: 0, open: 0, closed: 0 });
    const w = weeklyMap.get(week);
    if (category === "proposed") w.proposed++;
    else if (category === "open") w.open++;
    else w.closed++;
  }

  ttpMinutes.sort((a, b) => a - b);
  rewardsProposed.sort((a, b) => a - b);
  rewardsUnproposed.sort((a, b) => a - b);
  for (const sb of speedByReward) {
    sb._ttps.sort((a, b) => a - b);
    sb.medianMinutes = quantile(sb._ttps, 0.5);
    delete sb._ttps;
  }

  return {
    totals: { alerts: alertCount, ...totals },
    timeToProposal: {
      medianMinutes: quantile(ttpMinutes, 0.5),
      p25Minutes: quantile(ttpMinutes, 0.25),
      p75Minutes: quantile(ttpMinutes, 0.75),
      histogram: ttpHistogram,
    },
    rewardBuckets: rewardBuckets.map((b) => ({
      ...b,
      rate: b.total > 0 ? b.proposed / b.total : null,
    })),
    speedByReward,
    rewards: {
      medianProposed: quantile(rewardsProposed, 0.5),
      medianUnproposed: quantile(rewardsUnproposed, 0.5),
    },
    weekly: [...weeklyMap.values()].sort((a, b) => a.week.localeCompare(b.week)),
  };
}

module.exports = {
  parseAlertLinks,
  resolveLink,
  recordAlert,
  buildAlert,
  sendAlert,
  sendReminder,
  getReminderPreview,
  deleteAlert,
  handleMessage,
  handleMessageDelete,
  refreshPending,
  runScheduledTasks,
  listAlerts,
  getStats,
};

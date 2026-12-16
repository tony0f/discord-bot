// Slack entry point for proposer alerts. A Slack app (slash command
// /proposer-alert + interactivity) points at these endpoints; the flow is
// command or button → modal (links + note) → preview with live open-request
// counts → confirm → alertTracker.sendAlert posts the team-format alert in
// Discord #proposal-alerts and records it (author = the Slack username).
//
// Slack Connect note: slash commands only work for members of the workspace
// that installed the app, but EXTERNAL members can click buttons on the app's
// messages — so `/proposer-alert button` posts a persistent "New proposer
// alert" button that external teams (PM) use as their entry point.
//
// Disabled (routes not mounted) unless SLACK_BOT_TOKEN and
// SLACK_SIGNING_SECRET are set. Optional SLACK_ALERT_CHANNEL_ID restricts the
// command/button to one Slack channel.
const express = require("express");
const crypto = require("crypto");
const db = require("./db");
const alertTracker = require("./alertTracker");

const BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
const SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET;
const ALERT_CHANNEL_ID = process.env.SLACK_ALERT_CHANNEL_ID || null;
// Slack user IDs (comma/space separated) allowed to use admin subcommands
// (delete). Empty → nobody.
const ADMIN_USER_IDS = (process.env.SLACK_ADMIN_USER_IDS || "")
  .split(/[\s,]+/)
  .filter(Boolean);

const logPrefix = "[Slack]";
const MODAL_TITLE = { type: "plain_text", text: "New proposer alert" };

function isEnabled() {
  return Boolean(BOT_TOKEN && SIGNING_SECRET);
}

// ---- Slack plumbing ------------------------------------------------------

async function slackApi(method, payload) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${BOT_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`${method} failed: ${data.error}`);
  return data;
}

// Ephemeral feedback for a slash command after the initial ack.
async function respondEphemeral(responseUrl, text) {
  if (!responseUrl) return;
  await fetch(responseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ response_type: "ephemeral", text }),
  }).catch(() => {});
}

// Verifies Slack's v0 request signature (HMAC of v0:timestamp:rawBody with
// the signing secret, timestamp within 5 minutes). The endpoints are public,
// so this is what keeps strangers from triggering Discord pings.
function verifySignature(req) {
  const ts = req.headers["x-slack-request-timestamp"];
  const sig = req.headers["x-slack-signature"];
  if (!ts || !sig || !req.rawBody) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const base = `v0:${ts}:${req.rawBody}`;
  const expected =
    "v0=" + crypto.createHmac("sha256", SIGNING_SECRET).update(base).digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  } catch {
    return false;
  }
}

// Slack mrkdwn requires escaping these in user-visible text.
function escapeMrkdwn(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Discord alert content → Slack mrkdwn: the role ping becomes plain text and
// Discord's **bold** becomes Slack's *bold*. URLs stay bare (Slack auto-links
// them, which is the point — clickable explorer links from the thread).
function slackifyAlert(content) {
  return String(content || "")
    .replace(/<@&\d+>/g, "@Proposooors")
    .replace(/\*\*(.+?)\*\*/g, "*$1*");
}

// ---- Input normalization ---------------------------------------------------
// The PM team pastes whatever they have: explorer links, Polymarket links, or
// bare market/event slugs & IDs (what Lee and Bel agreed on). Everything is
// normalized to an explorer.uma.xyz/requests?q=<identifier> link so the rest
// of the pipeline (parseAlertLinks → oracle resolution) is unchanged — and
// the preview's live counts immediately show whether the identifier matched.

function explorerSearchUrl(q) {
  // status=all → the explorer opens on the "All" tab, so the link still shows
  // the request after it moves through proposed/disputed/settled (the default
  // tab hides anything past its lifecycle stage).
  return `https://explorer.uma.xyz/requests?q=${encodeURIComponent(q)}&status=all`;
}

// One input line → explorer URL, or an error reason. Lee's rule: a line must
// BE a market reference and nothing else — an explorer/Polymarket link or a
// bare market/event slug or market ID. Anything with spaces, extra words, or
// another site's URL is rejected, so no free-form context can ride along.
function parseIdentifierLine(line) {
  const t = line.trim().replace(/[),.\]]+$/, "");
  if (!t) return null;
  if (/^https?:\/\/(?:www\.)?explorer\.uma\.xyz\/requests\?\S+$/i.test(t)) {
    return { url: t };
  }
  // Polymarket page → last path segment is the most specific slug
  // (event page → event slug, market page → market slug).
  const pm = t.match(
    /^https?:\/\/(?:www\.)?polymarket\.com\/(?:event|market|sports)s?\/([^?\s#]+)(?:[?#]\S*)?$/i,
  );
  if (pm) {
    const segs = pm[1].split("/").filter(Boolean);
    if (segs.length) return { url: explorerSearchUrl(segs[segs.length - 1]) };
  }
  if (/^https?:\/\//i.test(t)) {
    if (/explorer\.uma\.xyz|polymarket\.com/i.test(t)) {
      return { error: "that link has extra text around it or an unsupported format" };
    }
    return { error: "only explorer.uma.xyz/requests or polymarket.com links are allowed" };
  }
  if (/^[A-Za-z0-9][A-Za-z0-9._:-]{1,150}$/.test(t)) {
    return { url: explorerSearchUrl(t) }; // bare market/event slug or market ID
  }
  return { error: "not a market slug or link — free text isn't allowed" };
}

// Multi-line input → deduped explorer URLs + per-line problems (1-based line
// numbers, so the modal error can point at the offending line).
function normalizeLinksInput(text) {
  const urls = [];
  const seen = new Set();
  const problems = [];
  String(text || "")
    .split("\n")
    .forEach((line, i) => {
      const r = parseIdentifierLine(line);
      if (!r) return; // blank line
      if (r.error) {
        problems.push(`line ${i + 1}: ${r.error}`);
      } else if (!seen.has(r.url)) {
        seen.add(r.url);
        urls.push(r.url);
      }
    });
  return { urls, problems };
}

// Short human label for an explorer link (its q= identifier, or "filter").
function linkLabel(url) {
  try {
    const q = new URL(url).searchParams.get("q");
    if (q) return q.length > 42 ? q.slice(0, 39) + "…" : q;
  } catch {}
  return "explorer filter";
}

// ---- Views ---------------------------------------------------------------

function formView(meta) {
  return {
    type: "modal",
    callback_id: "alert_form",
    private_metadata: JSON.stringify(meta),
    title: MODAL_TITLE,
    submit: { type: "plain_text", text: "Preview" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "links",
        label: {
          type: "plain_text",
          text: "Enter markets and/or entire events that are proposable. One event or market per line.",
        },
        element: {
          type: "plain_text_input",
          action_id: "v",
          multiline: true,
          placeholder: {
            type: "plain_text",
            text: "Explorer or Polymarket links, market/event slugs, or market IDs",
          },
        },
      },
      {
        type: "input",
        block_id: "flags",
        optional: true,
        label: { type: "plain_text", text: "Flags" },
        element: {
          type: "checkboxes",
          action_id: "v",
          options: [
            {
              value: "clarified",
              text: { type: "mrkdwn", text: "*Clarified by Polymarket*" },
              description: {
                type: "plain_text",
                text: "Adds a note at the top of the alert",
              },
            },
          ],
        },
      },
    ],
  };
}

function infoView(text) {
  return {
    type: "modal",
    title: MODAL_TITLE,
    close: { type: "plain_text", text: "Close" },
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
  };
}

function previewView(meta, { sections, totalOpen, content }) {
  const countLines = sections
    .map(
      (s) =>
        `• *${s.count}* open request${s.count === 1 ? "" : "s"} — <${s.url}|${escapeMrkdwn(
          s.label || linkLabel(s.url),
        )}>`,
    )
    .join("\n");
  const preview =
    "*Message that will be posted to Discord #proposal-alerts:*\n```" +
    escapeMrkdwn(content.replace(/<@&\d+>/, "@Proposooors")) +
    "```";

  const blocks = [
    { type: "section", text: { type: "mrkdwn", text: countLines } },
    { type: "divider" },
    { type: "section", text: { type: "mrkdwn", text: preview } },
  ];

  let blocker = null;
  if (totalOpen === 0) {
    blocker =
      ":no_entry: *No requests are currently open for proposal under these links* — nothing to alert about, so sending is disabled.";
  } else if (content.length > 2000) {
    blocker =
      ":no_entry: *The alert is longer than Discord's 2000-character limit* — go back and use fewer links.";
  }
  if (blocker) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: blocker } });
  }

  const view = {
    type: "modal",
    callback_id: "alert_confirm",
    private_metadata: JSON.stringify(meta),
    title: MODAL_TITLE,
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  };
  if (!blocker) view.submit = { type: "plain_text", text: "Send to Discord" };
  return view;
}

function buttonMessage(channel) {
  return {
    channel,
    text: "Send a proposer alert to the UMA Discord",
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            "*UMA proposer alerts*\nAlert UMA proposers to markets that can be proposed by clicking the button below.",
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: "slack_alert_new",
            style: "primary",
            text: { type: "plain_text", text: "🚨 New proposer alert" },
          },
        ],
      },
    ],
  };
}

// ---- Flow steps ----------------------------------------------------------

// Posts the entry-point button and deletes the previous button message in the
// same channel — Slack only lets the bot delete its OWN messages, and channel
// admins can't delete app messages, so the bot has to clean up after itself.
// The last button's ts is remembered in settings (slack_button_ts:<channel>).
async function postButtonMessage(channelId) {
  const key = `slack_button_ts:${channelId}`;
  let oldTs = null;
  if (db.isEnabled()) {
    try {
      const res = await db.query(`SELECT value FROM settings WHERE key = $1`, [key]);
      oldTs = res.rows[0]?.value || null;
    } catch {}
  }
  const posted = await slackApi("chat.postMessage", buttonMessage(channelId));
  if (oldTs) {
    await slackApi("chat.delete", { channel: channelId, ts: oldTs }).catch((err) =>
      console.warn(`${logPrefix} couldn't delete the previous button message: ${err.message}`),
    );
  }
  if (db.isEnabled()) {
    await db
      .setSetting(key, posted.ts)
      .catch((err) => console.error(`${logPrefix} saving button ts failed:`, err));
  }
}

async function openForm(triggerId, meta) {
  await slackApi("views.open", { trigger_id: triggerId, view: formView(meta) });
}

// After the form submit was acked with a loading view: resolve the links and
// swap the modal to the preview (or an error).
async function fillPreview(viewId, meta) {
  try {
    const build = await alertTracker.buildAlert({ links: [meta.links], note: meta.note });
    await slackApi("views.update", { view_id: viewId, view: previewView(meta, build) });
  } catch (err) {
    console.error(`${logPrefix} preview failed:`, err);
    await slackApi("views.update", {
      view_id: viewId,
      view: infoView(`:x: ${escapeMrkdwn(err.message)}`),
    }).catch(() => {});
  }
}

// After the confirm submit was acked with a loading view: send for real,
// swap the modal to the result, and drop a confirmation in the Slack channel.
async function finishSend(client, viewId, meta) {
  try {
    const result = await alertTracker.sendAlert(client, {
      links: [meta.links],
      note: meta.note,
      authorName: meta.userName || "slack",
      authorId: meta.userId ? `slack:${meta.userId}` : undefined,
    });
    console.log(
      `${logPrefix} ${meta.userName} sent an alert → ${result.requestCount} open request(s)`,
    );
    await slackApi("views.update", {
      view_id: viewId,
      view: infoView(
        `:white_check_mark: *Alert sent to Discord* — ${result.requestCount} open request${
          result.requestCount === 1 ? "" : "s"
        }.\n<${result.url}|View the message in Discord>`,
      ),
    }).catch(() => {});
    if (meta.channel) {
      let threadTs = null;
      try {
        const posted = await slackApi("chat.postMessage", {
          channel: meta.channel,
          text: `:white_check_mark: <@${meta.userId}> sent a proposer alert to Discord — ${result.requestCount} open request(s). <${result.url}|View in Discord>`,
          unfurl_links: false,
          unfurl_media: false,
        });
        threadTs = posted.ts;
        // The alert text itself as the first thread reply, Slack-formatted,
        // so the team can click the explorer links right from Slack.
        if (result.content) {
          await slackApi("chat.postMessage", {
            channel: meta.channel,
            thread_ts: threadTs,
            text: `:email: *Sent to Discord #proposal-alerts:*\n\n${slackifyAlert(result.content)}`,
            unfurl_links: false,
            unfurl_media: false,
          }).catch(() => {});
        }
      } catch {} // bot not in the channel — the modal already confirmed
      // Remember where this alert came from so lifecycle updates (proposed /
      // disputed / settled) can land in the confirmation message's thread.
      if (result.alertId) {
        await db
          .query(
            `UPDATE proposer_alerts SET slack_channel_id = $2, slack_thread_ts = $3 WHERE id = $1`,
            [result.alertId, meta.channel, threadTs],
          )
          .catch((err) => console.error(`${logPrefix} saving Slack origin failed:`, err));
      }
    }
  } catch (err) {
    console.error(`${logPrefix} send failed:`, err);
    await slackApi("views.update", {
      view_id: viewId,
      view: infoView(`:x: *Alert NOT sent:* ${escapeMrkdwn(err.message)}`),
    }).catch(() => {});
  }
}

// ---- Lifecycle notifications ----------------------------------------------
// Runs each watcher cycle (right after the tracker's refresher updated the
// alert_requests rows): closes the loop by posting threaded updates under the
// Slack confirmation message (alerts sent FROM Slack) and reacting with the
// status emoji on the Discord alert message (every tracked alert) — every
// dispute (per round; rare and important), "all proposed", and "all settled".
// Dedupe markers are written BEFORE posting, so a Slack hiccup can never
// retry-spam a channel — a missed update is acceptable, a flood is not.

const NOTIFY_BATCH = 10; // per kind per cycle

function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = m / 60;
  if (h < 48) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

async function postUpdate(target, text) {
  if (!isEnabled() || !target.slack_channel_id) return; // not a Slack-origin alert
  await slackApi("chat.postMessage", {
    channel: target.slack_channel_id,
    ...(target.slack_thread_ts ? { thread_ts: target.slack_thread_ts } : {}),
    text,
    unfurl_links: false,
    unfurl_media: false,
  });
}

// Status emoji on the confirmation message (the thread root), so the state is
// visible without opening the thread: ⚖️ disputed, ✅ all proposed, 🏁 all
// settled — they accumulate and tell the story at a glance. Needs the
// reactions:write scope; failures (already_reacted, missing scope) are logged
// once and never block the thread update.
async function addStatusReaction(target, name) {
  if (!isEnabled() || !target.slack_channel_id || !target.slack_thread_ts) return;
  await slackApi("reactions.add", {
    channel: target.slack_channel_id,
    timestamp: target.slack_thread_ts,
    name,
  }).catch((err) => {
    if (!/already_reacted/.test(err.message)) {
      console.warn(`${logPrefix} reaction :${name}: failed:`, err.message);
    }
  });
}

// Same status emoji on the DISCORD alert message in #proposal-alerts, for
// EVERY tracked alert (Slack, dashboard or team-posted) — the channel shows
// each alert's state at a glance.
async function reactDiscord(client, target, emoji) {
  if (!client || !target.discord_channel_id || !target.discord_message_id) return;
  try {
    const channel = await client.channels.fetch(target.discord_channel_id);
    const message = await channel.messages.fetch(target.discord_message_id);
    await message.react(emoji);
  } catch (err) {
    console.warn(`${logPrefix} Discord reaction ${emoji} failed:`, err.message);
  }
}

async function notifyLifecycle(client) {
  if (!db.isEnabled()) return;

  // Covers EVERY alert from the last 14 days (the window keeps the backfilled
  // history from triggering a reaction avalanche): Slack-origin alerts get the
  // threaded updates + Slack reactions, and ALL alerts get the status emoji
  // on their Discord message. One marker set drives both.

  // 1. Disputes — one notice per disputed round.
  const disputes = await db.query(
    `SELECT ar.id, ar.title, ar.market_slug, pa.slack_channel_id, pa.slack_thread_ts,
            pa.message_id AS discord_message_id, pa.channel_id AS discord_channel_id
     FROM alert_requests ar
     JOIN proposer_alerts pa ON pa.id = ar.alert_id
     WHERE pa.sent_at > now() - interval '14 days'
       AND ar.dispute_time IS NOT NULL
       AND ar.slack_dispute_notified_at IS NULL
     ORDER BY ar.dispute_time
     LIMIT $1`,
    [NOTIFY_BATCH],
  );
  for (const row of disputes.rows) {
    await db.query(
      `UPDATE alert_requests SET slack_dispute_notified_at = now() WHERE id = $1`,
      [row.id],
    );
    const label = row.title || row.market_slug || "a request";
    const url = explorerSearchUrl(row.market_slug || row.title || "");
    await postUpdate(
      row,
      `:scales: A proposal from this alert was *disputed*: <${url}|${escapeMrkdwn(label)}> — it now goes through UMA's dispute resolution.`,
    ).catch((err) => console.error(`${logPrefix} dispute notice failed:`, err.message));
    await addStatusReaction(row, "scales");
    await reactDiscord(client, row, "⚖️");
  }

  // 2. Fully proposed — every tracked round proposed (or otherwise closed).
  const proposed = await db.query(
    `SELECT pa.id, pa.sent_at, pa.slack_channel_id, pa.slack_thread_ts,
            pa.message_id AS discord_message_id, pa.channel_id AS discord_channel_id,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE ar.proposal_time IS NOT NULL)::int AS proposed,
            MAX(ar.proposal_time) AS last_proposal
     FROM proposer_alerts pa
     JOIN alert_requests ar ON ar.alert_id = pa.id
     WHERE pa.sent_at > now() - interval '14 days'
       AND pa.slack_notified_proposed_at IS NULL
     GROUP BY pa.id
     HAVING COUNT(*) FILTER (
              WHERE ar.proposal_time IS NULL
                AND ar.settlement_time IS NULL
                AND COALESCE(ar.oracle_status, '') NOT IN ('expired', 'deleted', 'not_found')
            ) = 0
        AND COUNT(*) FILTER (WHERE ar.proposal_time IS NOT NULL) > 0
     LIMIT $1`,
    [NOTIFY_BATCH],
  );
  for (const row of proposed.rows) {
    await db.query(
      `UPDATE proposer_alerts SET slack_notified_proposed_at = now() WHERE id = $1`,
      [row.id],
    );
    const took =
      row.last_proposal && row.sent_at
        ? ` — last one ${fmtDuration(new Date(row.last_proposal) - new Date(row.sent_at))} after the alert`
        : "";
    const partial =
      row.proposed < row.total ? ` (${row.total - row.proposed} closed without a proposal)` : "";
    await postUpdate(
      row,
      `:white_check_mark: All *${row.proposed}/${row.total}* requests from this alert have been proposed${took}${partial}.`,
    ).catch((err) => console.error(`${logPrefix} proposed notice failed:`, err.message));
    await addStatusReaction(row, "white_check_mark");
    await reactDiscord(client, row, "✅");
  }

  // 3. Fully settled — the loop is closed.
  const settled = await db.query(
    `SELECT pa.id, pa.slack_channel_id, pa.slack_thread_ts,
            pa.message_id AS discord_message_id, pa.channel_id AS discord_channel_id,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE ar.dispute_time IS NOT NULL)::int AS disputed
     FROM proposer_alerts pa
     JOIN alert_requests ar ON ar.alert_id = pa.id
     WHERE pa.sent_at > now() - interval '14 days'
       AND pa.slack_notified_settled_at IS NULL
     GROUP BY pa.id
     HAVING COUNT(*) FILTER (
              WHERE ar.settlement_time IS NULL
                AND COALESCE(ar.oracle_status, '') NOT IN ('expired', 'deleted', 'not_found')
            ) = 0
     LIMIT $1`,
    [NOTIFY_BATCH],
  );
  for (const row of settled.rows) {
    await db.query(
      `UPDATE proposer_alerts SET slack_notified_settled_at = now() WHERE id = $1`,
      [row.id],
    );
    const disputedNote = row.disputed > 0 ? ` (${row.disputed} went through a dispute)` : "";
    await postUpdate(
      row,
      `:checkered_flag: All *${row.total}* requests from this alert have settled${disputedNote} — cycle closed.`,
    ).catch((err) => console.error(`${logPrefix} settled notice failed:`, err.message));
    await addStatusReaction(row, "checkered_flag");
    await reactDiscord(client, row, "🏁");
  }
}

// ---- Routes --------------------------------------------------------------

function registerRoutes(app, client) {
  if (!isEnabled()) {
    console.warn(`${logPrefix} SLACK_BOT_TOKEN / SLACK_SIGNING_SECRET not set — Slack alerts disabled.`);
    return;
  }

  // Signature verification needs the raw body, so these routes use their own
  // parser (Slack posts application/x-www-form-urlencoded).
  const parser = express.urlencoded({
    extended: false,
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  });

  app.post("/slack/commands", parser, (req, res) => {
    if (!verifySignature(req)) return res.status(401).send("bad signature");
    const { text, trigger_id, channel_id, response_url, user_name, user_id } = req.body;

    if (ALERT_CHANNEL_ID && channel_id !== ALERT_CHANNEL_ID) {
      return res.json({
        response_type: "ephemeral",
        text: `This command only works in <#${ALERT_CHANNEL_ID}>.`,
      });
    }

    res.status(200).end(); // ack within 3s; feedback goes via response_url
    const sub = String(text || "").trim().toLowerCase();
    if (sub === "button") {
      // Posts the persistent entry-point button (what external/Slack Connect
      // members use, since slash commands don't work for them).
      postButtonMessage(channel_id)
        .then(() => console.log(`${logPrefix} button message posted by ${user_name}`))
        .catch((err) =>
          respondEphemeral(
            response_url,
            `:x: Couldn't post the button: ${err.message}. If I'm not in this channel yet, add me first (channel → Integrations → Add apps).`,
          ),
        );
    } else if (sub.startsWith("delete")) {
      // Deletes one of the bot's own messages by its Slack link — the escape
      // hatch for app messages nobody (not even channel admins) can delete.
      // Restricted to SLACK_ADMIN_USER_IDS (empty → nobody).
      if (!ADMIN_USER_IDS.includes(user_id)) {
        return respondEphemeral(
          response_url,
          ":no_entry: Only the channel administrator can delete the bot's messages.",
        );
      }
      const m = String(text || "").match(/\/archives\/([A-Za-z0-9]+)\/p(\d{10})(\d{6})/);
      if (!m) {
        respondEphemeral(
          response_url,
          "Usage: `/proposer-alert delete <message link>` (right-click the message → Copy link).",
        );
      } else {
        slackApi("chat.delete", { channel: m[1], ts: `${m[2]}.${m[3]}` })
          .then(() => respondEphemeral(response_url, ":wastebasket: Message deleted."))
          .catch((err) =>
            respondEphemeral(
              response_url,
              `:x: Couldn't delete it: ${err.message} (I can only delete my own messages).`,
            ),
          );
      }
    } else {
      openForm(trigger_id, { channel: channel_id }).catch((err) =>
        respondEphemeral(response_url, `:x: Couldn't open the form: ${err.message}`),
      );
    }
  });

  app.post("/slack/interactions", parser, (req, res) => {
    if (!verifySignature(req)) return res.status(401).send("bad signature");
    let payload;
    try {
      payload = JSON.parse(req.body.payload);
    } catch {
      return res.status(400).send("bad payload");
    }

    // Entry button clicked (works for Slack Connect external members too).
    if (payload.type === "block_actions") {
      const action = payload.actions?.[0];
      res.status(200).end();
      if (action?.action_id === "slack_alert_new") {
        openForm(payload.trigger_id, { channel: payload.channel?.id }).catch((err) =>
          console.error(`${logPrefix} views.open failed:`, err),
        );
      }
      return;
    }

    if (payload.type === "view_submission") {
      const view = payload.view;
      let meta = {};
      try {
        meta = JSON.parse(view.private_metadata || "{}");
      } catch {}
      meta.userId = payload.user?.id;
      meta.userName = payload.user?.username || payload.user?.name;

      if (view.callback_id === "alert_form") {
        const linksText = view.state?.values?.links?.v?.value || "";
        const clarified = (view.state?.values?.flags?.v?.selected_options || []).some(
          (o) => o.value === "clarified",
        );
        const { urls, problems } = normalizeLinksInput(linksText);
        // No free text allowed: any line that isn't a market reference blocks
        // the whole submit (Lee's rule — the alert carries links, nothing else).
        if (problems.length > 0) {
          return res.json({
            response_action: "errors",
            errors: {
              links: `Markets only — ${problems.slice(0, 2).join(" · ")}`.slice(0, 250),
            },
          });
        }
        if (urls.length === 0 || alertTracker.parseAlertLinks(urls.join("\n")).length === 0) {
          return res.json({
            response_action: "errors",
            errors: {
              links: "Nothing usable found — paste explorer/Polymarket links, or market/event slugs (one per line)",
            },
          });
        }
        meta.links = urls.join("\n");
        // The only context an alert can carry is the standardized
        // clarification line — never free-form text.
        meta.note = clarified
          ? "⚠️ **Clarified by Polymarket** — check the updated market rules."
          : "";
        if (JSON.stringify(meta).length > 2900) {
          return res.json({
            response_action: "errors",
            errors: { links: "Too many links for one alert — split it into two" },
          });
        }
        // Resolving counts can take longer than Slack's 3s window: ack with a
        // loading view now, swap in the preview when it's ready.
        res.json({
          response_action: "update",
          view: infoView(":hourglass_flowing_sand: Checking open requests…"),
        });
        fillPreview(view.id, meta);
        return;
      }

      if (view.callback_id === "alert_confirm") {
        res.json({
          response_action: "update",
          view: infoView(":hourglass_flowing_sand: Sending the alert to Discord…"),
        });
        finishSend(client, view.id, meta);
        return;
      }
    }

    res.status(200).end();
  });

  console.log(
    `${logPrefix} Slack alert endpoints mounted (/slack/commands, /slack/interactions)` +
      (ALERT_CHANNEL_ID ? ` restricted to channel ${ALERT_CHANNEL_ID}` : ""),
  );
}

module.exports = { registerRoutes, isEnabled, notifyLifecycle, normalizeLinksInput, linkLabel };

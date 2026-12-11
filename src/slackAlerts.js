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
const alertTracker = require("./alertTracker");

const BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
const SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET;
const ALERT_CHANNEL_ID = process.env.SLACK_ALERT_CHANNEL_ID || null;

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

// ---- Input normalization ---------------------------------------------------
// The PM team pastes whatever they have: explorer links, Polymarket links, or
// bare market/event slugs & IDs (what Lee and Bel agreed on). Everything is
// normalized to an explorer.uma.xyz/requests?q=<identifier> link so the rest
// of the pipeline (parseAlertLinks → oracle resolution) is unchanged — and
// the preview's live counts immediately show whether the identifier matched.

function explorerSearchUrl(q) {
  return `https://explorer.uma.xyz/requests?q=${encodeURIComponent(q)}`;
}

// One input line → explorer URL (or null for blank lines).
function identifierToExplorerUrl(line) {
  const t = line.trim().replace(/[),.\]]+$/, "");
  if (!t) return null;
  if (/explorer\.uma\.xyz\/requests\?/i.test(t)) return t;
  // Polymarket page → last path segment is the most specific slug
  // (event page → event slug, market page → market slug).
  const pm = t.match(/polymarket\.com\/(?:event|market|sports)s?\/([^?\s#]+)/i);
  if (pm) {
    const segs = pm[1].split("/").filter(Boolean);
    return segs.length ? explorerSearchUrl(segs[segs.length - 1]) : null;
  }
  if (/^https?:\/\//i.test(t)) {
    // Any other URL (e.g. predict.fun): try its last path segment as a slug.
    try {
      const segs = new URL(t).pathname.split("/").filter(Boolean);
      if (segs.length) return explorerSearchUrl(segs[segs.length - 1]);
    } catch {}
    return null;
  }
  return explorerSearchUrl(t); // bare slug / market id / title search
}

// Multi-line input → deduped explorer URLs, one per line.
function normalizeLinksInput(text) {
  const urls = [];
  const seen = new Set();
  for (const line of String(text || "").split(/\n+/)) {
    const url = identifierToExplorerUrl(line);
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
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
        type: "section",
        text: {
          type: "mrkdwn",
          text: ":warning: *Please do not indicate how a market should resolve* — just flag it for proposers.",
        },
      },
      {
        type: "input",
        block_id: "links",
        label: { type: "plain_text", text: "Markets (one per line)" },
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
      {
        type: "input",
        block_id: "note",
        optional: true,
        label: { type: "plain_text", text: "Note (optional)" },
        element: {
          type: "plain_text_input",
          action_id: "v",
          max_length: 300,
          placeholder: { type: "plain_text", text: "Shown at the top of the alert" },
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
          linkLabel(s.url),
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
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            "*UMA proposer alerts*\nPaste explorer.uma.xyz links, preview the exact message, send — the bot pings @Proposooors in the UMA Discord's #proposal-alerts.",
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
      await slackApi("chat.postMessage", {
        channel: meta.channel,
        text: `:white_check_mark: <@${meta.userId}> sent a proposer alert to Discord — ${result.requestCount} open request(s). <${result.url}|View in Discord>`,
      }).catch(() => {}); // bot not in the channel — modal already confirmed
    }
  } catch (err) {
    console.error(`${logPrefix} send failed:`, err);
    await slackApi("views.update", {
      view_id: viewId,
      view: infoView(`:x: *Alert NOT sent:* ${escapeMrkdwn(err.message)}`),
    }).catch(() => {});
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
    const { text, trigger_id, channel_id, response_url, user_name } = req.body;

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
      slackApi("chat.postMessage", buttonMessage(channel_id))
        .then(() => console.log(`${logPrefix} button message posted by ${user_name}`))
        .catch((err) =>
          respondEphemeral(
            response_url,
            `:x: Couldn't post the button: ${err.message}. If I'm not in this channel yet, add me first (channel → Integrations → Add apps).`,
          ),
        );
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
        const userNote = view.state?.values?.note?.v?.value || "";
        const clarified = (view.state?.values?.flags?.v?.selected_options || []).some(
          (o) => o.value === "clarified",
        );
        const urls = normalizeLinksInput(linksText);
        if (urls.length === 0 || alertTracker.parseAlertLinks(urls.join("\n")).length === 0) {
          return res.json({
            response_action: "errors",
            errors: {
              links: "Nothing usable found — paste explorer/Polymarket links, slugs, or market IDs (one per line)",
            },
          });
        }
        meta.links = urls.join("\n");
        meta.note = [
          clarified
            ? "⚠️ **Clarified by Polymarket** — check the updated market rules."
            : "",
          userNote.trim(),
        ]
          .filter(Boolean)
          .join("\n");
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

module.exports = { registerRoutes, isEnabled, normalizeLinksInput, linkLabel };

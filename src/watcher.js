const db = require("./db");
const pm = require("./polymarket");
const tp = require("./threepo");
const pr = require("./proposalRequests");
const { buildRequestEmbed, buildDashboardEmbed } = require("./embeds");
const { PROPOSAL_REQUESTS_CHANNEL_ID } = require("./config");
const onchain = require("./onchain");
const oracleFallback = require("./oracleFallback");
const wl = require("./whitelist");
const alertTracker = require("./alertTracker");
const slackAlerts = require("./slackAlerts");
const scamGuard = require("./scamGuard");

let isCycleRunning = false;
const logPrefix = "[PR Watcher]";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isBinaryYesNo(request) {
  try {
    const outcomes = JSON.parse(request.outcomes || "[]").map((o) => String(o).toLowerCase());
    return outcomes.length === 2 && outcomes.includes("yes") && outcomes.includes("no");
  } catch {
    return false;
  }
}

// 3PO maps p-values to Yes/No, which is only literal for binary Yes/No
// markets. For two named outcomes (teams, Over/Under) the CTF adapter
// convention is fixed: p2 pays out the FIRST outcome, p1 the SECOND
// (resolved p2 → outcomePrices ["1","0"]) — confirmed against the UMA
// explorer's decoded values (P2 = PCIFIC, P1 = Under).
function labelForRequest(request, tpLabel) {
  if (!tpLabel) return null;
  if (tpLabel === tp.TIE_OUTCOME) return tpLabel;
  if (tpLabel !== "Yes" && tpLabel !== "No") return tpLabel; // decoded name
  if (isBinaryYesNo(request)) return tpLabel;
  try {
    const outcomes = JSON.parse(request.outcomes || "[]");
    if (outcomes.length === 2) {
      return tpLabel === "Yes" ? outcomes[0] : outcomes[1];
    }
  } catch {
    /* fall through to raw p-values */
  }
  return tpLabel === "Yes" ? "p2" : "p1";
}

// Final winner as a name comparable to requested_outcome. Named-outcome
// Polymarket markets fall back to Gamma's snapped prices.
async function resolveWinner(request, res) {
  const label = labelForRequest(request, res.settledOutcome);
  if (label && label !== "p1" && label !== "p2") return label;
  if (request.creation_source !== "predict.fun") {
    try {
      const gamma = await pm.fetchMarketBySlug(request.market_slug);
      if (gamma && pm.isResolved(gamma)) return pm.getWinningOutcome(gamma);
    } catch (err) {
      console.warn(`${logPrefix} Gamma winner fallback failed for #${request.id}:`, err.message);
    }
  }
  return null; // indeterminate — retry next cycle
}

async function editRequestMessage(client, request) {
  if (!request.channel_id || !request.message_id) return;
  try {
    const channel = await client.channels.fetch(request.channel_id);
    const message = await channel.messages.fetch(request.message_id);
    const settings = await db.getSettings();
    const reports = await pr.getReports(request.id);
    await message.edit({
      embeds: [
        buildRequestEmbed(request, {
          creditWindowHours: parseInt(settings.credit_window_hours, 10),
          reports,
        }),
      ],
    });
  } catch (err) {
    console.warn(`${logPrefix} Could not edit message for request #${request.id}:`, err.message);
  }
}

async function notifyResult(client, request) {
  try {
    const channel = await client.channels.fetch(PROPOSAL_REQUESTS_CHANNEL_ID);
    const correct = request.status === "settled_correct";
    const content = correct
      ? `✅ Request **#${request.id}** by <@${request.discord_user_id}> settled as requested (**${request.settled_outcome}**). Credited to their record!`
      : `❌ Request **#${request.id}** by <@${request.discord_user_id}> settled as **${request.settled_outcome}** (they requested **${request.requested_outcome}**). Counted as incorrect.`;

    const payload = { content };
    if (request.message_id) {
      payload.reply = {
        messageReference: request.message_id,
        failIfNotExists: false,
      };
    }
    await channel.send(payload);
  } catch (err) {
    console.warn(`${logPrefix} Could not send result notification for #${request.id}:`, err.message);
  }
}

async function notifyReview(client, request) {
  try {
    const channel = await client.channels.fetch(PROPOSAL_REQUESTS_CHANNEL_ID);
    const payload = {
      content:
        `🟡 Request **#${request.id}** by <@${request.discord_user_id}> settled as requested (**${request.settled_outcome}**), ` +
        `but it carried community warnings from before the proposal — **credit is under admin review**.`,
    };
    if (request.message_id) {
      payload.reply = { messageReference: request.message_id, failIfNotExists: false };
    }
    await channel.send(payload);
  } catch (err) {
    console.warn(`${logPrefix} Could not send review notification for #${request.id}:`, err.message);
  }
}

// Deletes every bot message tied to a request: the card (whose id is also
// the discussion thread's id), tracked evidence messages, and a best-effort
// sweep of recent bot messages that reference the request.
async function purgeRequestMessages(client, request) {
  if (!request.channel_id) return;
  try {
    const channel = await client.channels.fetch(request.channel_id);

    if (request.message_id) {
      const thread = await channel.threads.fetch(request.message_id).catch(() => null);
      if (thread) {
        await thread.delete("Request invalidated").catch((err) =>
          console.warn(`${logPrefix} Could not delete thread for #${request.id}:`, err.message),
        );
      }
      await channel.messages.delete(request.message_id).catch(() => {});
    }

    let evidenceIds = [];
    try {
      evidenceIds = JSON.parse(request.evidence_message_ids || "[]");
    } catch {
      /* legacy rows */
    }
    for (const id of evidenceIds) {
      await channel.messages.delete(id).catch(() => {});
    }

    // Sweep recent bot messages about this request (results, warnings, older
    // evidence posts that predate evidence_message_ids tracking)
    const idPattern = new RegExp(`#${request.id}\\b`);
    const recent = await channel.messages.fetch({ limit: 100 }).catch(() => null);
    if (recent) {
      for (const msg of recent.values()) {
        if (msg.author.id !== client.user.id) continue;
        const repliesToCard =
          request.message_id && msg.reference?.messageId === request.message_id;
        if (repliesToCard || (idPattern.test(msg.content || "") && /request/i.test(msg.content || ""))) {
          await msg.delete().catch(() => {});
        }
      }
    }
    console.log(`${logPrefix} Purged Discord messages for request #${request.id}.`);
  } catch (err) {
    console.warn(`${logPrefix} Purge failed for #${request.id}:`, err.message);
  }
}

async function refreshDashboard(client) {
  if (!db.isEnabled()) return;
  const settings = await db.getSettings();
  const channelId = settings.dashboard_channel_id;
  if (!channelId) return;

  const creditWindowHours = parseInt(settings.credit_window_hours, 10);
  const requests = await pr.listActiveRequests();
  const reportsMap = await pr.getReportsMap(requests.map((r) => r.id));
  const accuracyMap = await pr.getAccuracyMap([...new Set(requests.map((r) => r.discord_user_id))]);
  const embed = buildDashboardEmbed(requests, { creditWindowHours, reportsMap, accuracyMap });

  try {
    const channel = await client.channels.fetch(channelId);
    const messageId = settings.dashboard_message_id;

    if (messageId) {
      try {
        const message = await channel.messages.fetch(messageId);
        await message.edit({ embeds: [embed] });
        return;
      } catch {
        // Message was deleted — fall through and post a new one
      }
    }
    const newMessage = await channel.send({ embeds: [embed] });
    await db.setSetting("dashboard_message_id", newMessage.id);
  } catch (err) {
    console.warn(`${logPrefix} Could not refresh dashboard:`, err.message);
  }
}

async function runCycle(client) {
  if (isCycleRunning) return;
  isCycleRunning = true;

  try {
    const settings = await db.getSettings();
    const creditWindowHours = parseInt(settings.credit_window_hours, 10);

    // 0. Repair tie settlements once mislabeled by verbose 3PO decoded labels
    //    ("unknown/50-50" !== "50-50"). Idempotent: matches nothing once clean.
    const repaired = await db.query(
      `UPDATE proposal_requests
       SET status = 'settled_correct', settled_outcome = '50-50', updated_at = now()
       WHERE status = 'settled_incorrect'
         AND invalidated_reason IS NULL
         AND requested_outcome = '50-50'
         AND (settled_outcome ILIKE '%50-50%' OR settled_outcome ILIKE '%50/50%'
              OR settled_outcome ILIKE 'unknown%' OR settled_outcome ILIKE 'tie%')
       RETURNING *`,
    );
    for (const request of repaired.rows) {
      console.log(`${logPrefix} Repaired mislabeled tie settlement on request #${request.id}.`);
      await editRequestMessage(client, request);
      try {
        const channel = await client.channels.fetch(PROPOSAL_REQUESTS_CHANNEL_ID);
        const payload = {
          content: `✅ **Correction:** request **#${request.id}** by <@${request.discord_user_id}> settled exactly as requested (**50-50**) — the earlier "incorrect" verdict was a labeling bug on our side. Credited to their record.`,
        };
        if (request.message_id) {
          payload.reply = { messageReference: request.message_id, failIfNotExists: false };
        }
        await channel.send(payload);
      } catch (err) {
        console.warn(`${logPrefix} Could not announce repair for #${request.id}:`, err.message);
      }
    }

    // 0b. Repair settlements once broken by upstream whitespace in outcome
    //     names ("PCIFIC " vs "PCIFIC"). Requests with warnings predating the
    //     proposal go to review instead of silent credit. Idempotent.
    const wsCandidates = await db.query(
      `SELECT * FROM proposal_requests
       WHERE status = 'settled_incorrect' AND settled_outcome IS NOT NULL
         AND invalidated_reason IS NULL`,
    );
    for (const request of wsCandidates.rows) {
      if (pm.outcomeKey(request.settled_outcome) !== pm.outcomeKey(request.requested_outcome)) {
        continue;
      }
      const reports = await pr.getReports(request.id);
      const proposedAt = new Date(request.proposed_at || request.settled_at || Date.now());
      const held = reports.some((rep) => new Date(rep.created_at) < proposedAt);
      const updated = await pr.updateRequestStatus(request.id, {
        status: held ? "under_review" : "settled_correct",
        settled_outcome: request.requested_outcome,
      });
      console.log(`${logPrefix} Repaired whitespace-mismatched settlement on #${request.id} → ${updated.status}.`);
      await editRequestMessage(client, updated);
      try {
        const channel = await client.channels.fetch(PROPOSAL_REQUESTS_CHANNEL_ID);
        const payload = {
          content: held
            ? `🟡 **Correction:** request **#${request.id}** by <@${request.discord_user_id}> actually settled as requested (**${updated.settled_outcome}**) — the "incorrect" verdict was a labeling bug. It carried pre-proposal community warnings, so **credit is under admin review**.`
            : `✅ **Correction:** request **#${request.id}** by <@${request.discord_user_id}> settled exactly as requested (**${updated.settled_outcome}**) — the earlier "incorrect" verdict was a labeling bug on our side. Credited to their record.`,
        };
        if (request.message_id) {
          payload.reply = { messageReference: request.message_id, failIfNotExists: false };
        }
        await channel.send(payload);
      } catch (err) {
        console.warn(`${logPrefix} Could not announce whitespace repair for #${request.id}:`, err.message);
      }
    }

    // 0c. Denied credits recorded under older semantics become credit_denied:
    //     neutral "invalidated" rows that had already settled, and rows a
    //     repair bounced back to under_review after a deny (they carry the
    //     denial reason). Idempotent: new denials go straight to credit_denied.
    const denied = await db.query(
      `UPDATE proposal_requests
       SET status = 'credit_denied', updated_at = now()
       WHERE (status = 'invalidated' AND settled_outcome IS NOT NULL)
          OR (status = 'under_review' AND invalidated_reason IS NOT NULL)
       RETURNING *`,
    );
    for (const request of denied.rows) {
      console.log(`${logPrefix} Reclassified denied credit on #${request.id} as a loss.`);
      await editRequestMessage(client, request);
      try {
        const channel = await client.channels.fetch(PROPOSAL_REQUESTS_CHANNEL_ID);
        const payload = {
          content: `❌ Request **#${request.id}** by <@${request.discord_user_id}>: credit was **denied after admin review** — requesting it at that moment would have caused a P4/dispute. Counted as **incorrect**.`,
        };
        if (request.message_id) {
          payload.reply = { messageReference: request.message_id, failIfNotExists: false };
        }
        await channel.send(payload);
      } catch (err) {
        console.warn(`${logPrefix} Could not announce denial for #${request.id}:`, err.message);
      }
    }

    // 0d. One-time backfill: proposer_address used to be the tx sender, which
    //     is wrong for relayed/contract proposals — recompute from the
    //     ProposePrice event, a small batch per cycle (cursor in settings).
    const backfillCursor = settings.proposer_backfill_cursor || "0";
    if (backfillCursor !== "done") {
      const batch = await db.query(
        `SELECT id, propose_tx, proposer_address, creation_source, channel_id, message_id
         FROM proposal_requests
         WHERE propose_tx IS NOT NULL AND id > $1
         ORDER BY id ASC LIMIT 20`,
        [parseInt(backfillCursor, 10)],
      );
      for (const request of batch.rows) {
        const proposer = await onchain.getProposer(request.propose_tx, request.creation_source);
        if (proposer && proposer !== request.proposer_address) {
          const updated = await pr.updateRequestStatus(request.id, { proposer_address: proposer });
          console.log(`${logPrefix} Backfilled proposer on #${request.id}: ${request.proposer_address} → ${proposer}`);
          await editRequestMessage(client, updated);
        }
        await sleep(250);
      }
      const lastId = batch.rows.at(-1)?.id;
      await db.setSetting(
        "proposer_backfill_cursor",
        batch.rows.length < 20 ? "done" : String(lastId),
      );
      if (batch.rows.length < 20) {
        console.log(`${logPrefix} Proposer backfill complete.`);
      }
    }

    // 0e. One-time repair: requests #1480–#1484 (Cerco) were proposed inside
    //     their window, knocked back to pending when the proposals were
    //     disputed, and then wrongly expired while the DVM vote was still
    //     running (the old expiry couldn't see the earlier in-window proposal
    //     — fixed by keeping proposed_at through knock-outs). Revive them so
    //     the vote's outcome settles them. proposed_at values are the actual
    //     on-chain ProposePrice block times. Idempotent: only touches
    //     'expired' rows, and never while another request holds the market.
    const REVIVALS = [
      { id: 1480, proposedAt: "2026-11-08T02:30:58Z" },
      { id: 1481, proposedAt: "2026-11-08T02:03:25Z" },
      { id: 1482, proposedAt: "2026-11-08T01:52:51Z" },
      { id: 1483, proposedAt: "2026-11-08T02:32:19Z" },
      { id: 1484, proposedAt: "2026-11-08T02:32:10Z" },
    ];
    for (const fix of REVIVALS) {
      const revived = await db.query(
        `UPDATE proposal_requests
         SET status = 'pending', proposed_at = $2, updated_at = now()
         WHERE id = $1 AND status = 'expired'
           AND NOT EXISTS (
             SELECT 1 FROM proposal_requests other
             WHERE other.condition_id = proposal_requests.condition_id
               AND other.id <> proposal_requests.id
               AND other.status IN ('pending', 'proposed')
           )
         RETURNING *`,
        [fix.id, fix.proposedAt],
      );
      const request = revived.rows[0];
      if (!request) continue;
      console.log(`${logPrefix} Revived #${request.id}: wrongly expired during a dispute despite an in-window proposal.`);
      await editRequestMessage(client, request);
      try {
        const channel = await client.channels.fetch(PROPOSAL_REQUESTS_CHANNEL_ID);
        const payload = {
          content: `⚖️ **Correction:** request **#${request.id}** by <@${request.discord_user_id}> WAS proposed within its credit window, but the proposal was disputed and the request wrongly expired while the UMA vote is still running. Restored — it will settle on the vote's final outcome.`,
        };
        if (request.message_id) {
          payload.reply = { messageReference: request.message_id, failIfNotExists: false };
        }
        await channel.send(payload);
      } catch (err) {
        console.warn(`${logPrefix} Could not announce revival for #${request.id}:`, err.message);
      }
    }

    // 1. Expire pending requests whose credit window has passed.
    //    This runs BEFORE market checks, so a request can never be credited
    //    for a proposal that arrived after its window. Requests with
    //    proposed_at set already earned an in-window proposal that was later
    //    disputed — those ride the dispute/vote to settlement, never expire.
    const expired = await db.query(
      `UPDATE proposal_requests
       SET status = 'expired', updated_at = now()
       WHERE status = 'pending'
         AND proposed_at IS NULL
         AND created_at < now() - ($1 * interval '1 hour')
       RETURNING *`,
      [creditWindowHours],
    );
    for (const request of expired.rows) {
      console.log(`${logPrefix} Request #${request.id} expired (no proposal within ${creditWindowHours}h).`);
      await editRequestMessage(client, request);
    }

    // 2. Check market state for every active request via 3PO, falling back
    //    to the Oracle Dapp API for markets 3PO doesn't index (the new
    //    Polymarket adapter / Managed OO V2 — tp.getMarket 404s on those).
    const active = await pr.listActiveRequests();
    for (const request of active) {
      let res;
      try {
        const market = await tp.getMarket(request.question_id || request.market_slug);
        res = tp.extractResolution(market);
      } catch (err) {
        try {
          res = await oracleFallback.getResolution(request);
        } catch (fbErr) {
          console.warn(`${logPrefix} Oracle fallback error for #${request.id}:`, fbErr.message);
          res = null;
        }
        if (!res) {
          console.warn(`${logPrefix} 3PO error for #${request.id} (${request.market_slug}):`, err.message);
          continue;
        }
      }

      if (res.settled) {
        const winner = await resolveWinner(request, res);
        if (!winner) {
          console.warn(`${logPrefix} Request #${request.id}: settled but winner indeterminate. Will retry.`);
          continue;
        }
        const correct = pm.outcomeKey(winner) === pm.outcomeKey(request.requested_outcome);
        let status = correct ? "settled_correct" : "settled_incorrect";
        // Correct settlements that carried a community warning BEFORE the
        // proposal (e.g. a genuine "too early / P4" flag) are not credited
        // automatically — an admin approves or invalidates.
        if (correct) {
          const reports = await pr.getReports(request.id);
          const proposedAt = new Date(request.proposed_at || Date.now());
          if (reports.some((rep) => new Date(rep.created_at) < proposedAt)) {
            status = "under_review";
          }
        }
        const fields = {
          status,
          settled_at: new Date(),
          settled_outcome: winner,
          proposed_at: request.proposed_at || new Date(),
        };
        // Capture the proposal tx/wallet if the request skipped the proposed
        // state between polls
        if (res.proposeTx && res.proposeTx !== request.propose_tx) {
          fields.propose_tx = res.proposeTx;
          fields.proposer_address = await onchain.getProposer(res.proposeTx, request.creation_source);
        }
        const updated = await pr.updateRequestStatus(request.id, fields);
        console.log(`${logPrefix} Request #${request.id} settled → ${status} (winner: ${winner}).`);
        await editRequestMessage(client, updated);
        if (status === "under_review") {
          await notifyReview(client, updated);
        } else {
          await notifyResult(client, updated);
        }
      } else if (tp.hasLiveProposal(res.status)) {
        const proposedOutcome = labelForRequest(request, res.proposedOutcome);
        const txChanged = res.proposeTx && res.proposeTx !== request.propose_tx;
        if (
          request.status === "pending" ||
          request.proposed_outcome !== proposedOutcome ||
          txChanged
        ) {
          const fields = {
            status: "proposed",
            proposed_at: request.proposed_at || new Date(),
            proposed_outcome: proposedOutcome,
          };
          if (txChanged) {
            fields.propose_tx = res.proposeTx;
            fields.proposer_address = await onchain.getProposer(res.proposeTx, request.creation_source);
          }
          const updated = await pr.updateRequestStatus(request.id, fields);
          console.log(
            `${logPrefix} Request #${request.id} proposed as "${proposedOutcome}" (requested "${request.requested_outcome}").`,
          );
          await editRequestMessage(client, updated);
        }
      } else if (request.status === "proposed") {
        // Proposal knocked out (disputed / extended review). proposed_at is
        // KEPT: the request earned an in-window proposal, so it must survive
        // the dispute/DVM vote and be judged at final settlement — the expiry
        // only reaps requests that never saw a proposal.
        const updated = await pr.updateRequestStatus(request.id, {
          status: "pending",
          proposed_outcome: null,
          propose_tx: null,
          proposer_address: null,
        });
        console.log(`${logPrefix} Request #${request.id} proposal knocked out (${res.status}). Reverted to pending.`);
        await editRequestMessage(client, updated);
      }

      await sleep(300); // be gentle with the API
    }

    // 3. Whitelist chores (daily on-chain sync, monthly wallet reminder —
    //    each self-dedupes via settings, so per-cycle calls are cheap).
    await wl.runScheduledTasks(client);

    // 3b. Proposer-alerts tracker (one-time backfill + lifecycle refresher).
    await alertTracker.runScheduledTasks(client);

    // 3c. Slack lifecycle updates for alerts sent from Slack (proposed /
    //     disputed / settled, threaded under the confirmation message).
    await slackAlerts.notifyLifecycle(client).catch((err) => {
      console.error(`${logPrefix} Slack lifecycle notifications failed:`, err);
    });

    // 3d. Audit-log forensics: re-score MEE6's deletion log for scams the
    //     live guard never saw (unmonitored channel, offline, deleted first).
    await scamGuard.processAuditLog(client).catch((err) => {
      console.error(`${logPrefix} audit-log scan failed:`, err);
    });

    // 4. Refresh the live board.
    await refreshDashboard(client);
  } catch (err) {
    console.error(`${logPrefix} Cycle error:`, err);
  } finally {
    isCycleRunning = false;
  }
}

// Self-rescheduling loop so poll-interval changes apply without a restart.
function start(client) {
  if (!db.isEnabled()) {
    console.warn(`${logPrefix} Database disabled — watcher not started.`);
    return;
  }

  const tick = async () => {
    await runCycle(client);
    let minutes = 5;
    try {
      const settings = await db.getSettings();
      const parsed = parseInt(settings.poll_interval_minutes, 10);
      if (!Number.isNaN(parsed) && parsed >= 1) minutes = parsed;
    } catch {
      /* keep default */
    }
    setTimeout(tick, minutes * 60 * 1000);
  };

  console.log(`${logPrefix} Started.`);
  tick();
}

module.exports = {
  start,
  runCycle,
  refreshDashboard,
  editRequestMessage,
  purgeRequestMessages,
  notifyResult,
};


// 3PO-shaped market items built from the Oracle Dapp API, for markets 3PO
// doesn't index — in practice the new Polymarket adapter (Managed OO V2,
// requester 0x53703dd6…48218), whose requests are live on explorer.uma.xyz
// while 3PO returns nothing. The oracle API's /requests?q= free-text search
// matches market slugs, event slugs AND question ids exactly (verified live),
// so results are filtered client-side on the exact field. Rows are per
// request ROUND (a re-request after a dispute is a new row with the same
// question_id and a later request_timestamp), so per-market state is the
// LATEST round. Row statuses map 1:1 onto 3PO's.
const oracle = require("./oracleApi");
const tp = require("./threepo");

const QUERY_OPTS = { status: "all", include_polymarket_v2: true };

function tpStatus(row) {
  switch (row.status) {
    case "request_open":
      return "live";
    case "proposed":
      return "proposed";
    case "disputed":
      return "disputed";
    case "settled":
      return "settled";
    default:
      // Unknown status: trust the explicit requestability flag; otherwise a
      // settlement time means settled, anything else blocks new requests.
      if (row.open_for_proposal) return "live";
      return row.settlement_time ? "settled" : "proposed";
  }
}

// Collapse per-round rows to the latest round of each question.
function latestRounds(rows) {
  const byQuestion = new Map();
  for (const row of rows) {
    const prev = byQuestion.get(row.question_id);
    if (!prev || (row.request_timestamp || 0) > (prev.request_timestamp || 0)) {
      byQuestion.set(row.question_id, row);
    }
  }
  return [...byQuestion.values()];
}

function toItem(row) {
  return {
    market_slug: row.market_slug,
    event_slug: row.event_slug || null,
    title: row.title,
    // The v2 request id IS the market's Gamma conditionId (verified live:
    // Gamma reports the padded v2 id as conditionId for these markets);
    // createRequest re-confirms against Gamma before storing anyway.
    condition_id: row.polymarket_v2_request_id || row.question_id,
    question_id: row.question_id,
    status: tpStatus(row),
    creation_source: row.creation_source || "polymarket",
    end_time: row.end_date || null,
    game_start_time: row.game_start_time || null,
    oracle_fallback: true,
  };
}

async function search(q) {
  const { rows } = await oracle.listAllRequests({ q, ...QUERY_OPTS }, { maxPages: 3 });
  return rows;
}

// threepo.searchMarkets equivalent. Exactly one of marketSlug / eventSlug.
async function searchMarkets({ marketSlug, eventSlug } = {}) {
  const q = marketSlug || eventSlug;
  if (!q) return [];
  const rows = (await search(q)).filter((r) =>
    marketSlug ? r.market_slug === marketSlug : r.event_slug === eventSlug,
  );
  return latestRounds(rows).map(toItem);
}

// Single-market lookup for createRequest's fresh-state re-fetch.
async function findMarket(marketSlug) {
  const items = await searchMarkets({ marketSlug });
  return items[0] || null;
}

// Outcome label for a settled/proposed price. v2 rows carry their own
// outcome table (named outcomes included); classic rows fall back to the
// standard p1=No / p2=Yes / p3=50-50 mapping via threepo.outcomeLabel
// (which also normalizes "cancel"/0.5 → the canonical tie label).
function labelForPrice(row, price) {
  if (price === null || price === undefined) return null;
  const table = (row.v2_rules && row.v2_rules.outcomes) || row.outcomes || [];
  const match = table.find((o) => String(o.price) === String(price));
  return tp.outcomeLabel({
    decoded: match ? match.label : null,
    valueScaled: String(price),
  });
}

// threepo.extractResolution equivalent for a stored request. Returns null
// when the oracle doesn't know the question either; throws on API errors.
async function getResolution(request) {
  const rows = await search(request.question_id || request.market_slug);
  const mine = rows.filter((r) =>
    request.question_id
      ? r.question_id === request.question_id
      : r.market_slug === request.market_slug,
  );
  if (mine.length === 0) return null;
  const row = latestRounds(mine).sort(
    (a, b) => (b.request_timestamp || 0) - (a.request_timestamp || 0),
  )[0];

  const status = tpStatus(row);
  return {
    status,
    settled: status === "settled" && row.settled_price != null,
    proposedOutcome: labelForPrice(row, row.proposed_price),
    settledOutcome: labelForPrice(row, row.settled_price),
    proposeTx: row.proposal_tx_hash || null,
    explorerLink: null,
  };
}

module.exports = { searchMarkets, findMarket, getResolution };

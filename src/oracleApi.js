// Client for the Oracle Dapp API (https://oracle.api.otb.uma.xyz) — the
// backend behind explorer.uma.xyz. Unlike 3PO it exposes the full per-round
// request lifecycle (request/proposal/dispute/settlement times), bond and
// REWARD per request, and — with include_polymarket_v2 — the new Polymarket
// adapter's requests (requester 0x53703dd6…48218 on the Managed OO V2),
// which 3PO does not index. Rows are per request ROUND: a re-request after a
// dispute is a new row with the same question_id and a new request_timestamp.
const { ORACLE_API_BASE } = require("./config");

async function get(path) {
  const res = await fetch(`${ORACLE_API_BASE}${path}`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    const err = new Error(`Oracle API ${res.status} for ${path}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// GET /requests with explorer-style params. `params` is a plain object;
// array values (tags_any_exact) are appended once per element.
async function listRequests(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const v of value) search.append(key, v);
    } else {
      search.set(key, String(value));
    }
  }
  return get(`/requests?${search}`);
}

// Pages through /requests until exhausted (or maxPages). Returns rows.
async function listAllRequests(params = {}, { maxPages = 10 } = {}) {
  const rows = [];
  for (let page = 1; page <= maxPages; page++) {
    const data = await listRequests({ ...params, page, page_size: 100 });
    const items = Array.isArray(data.items) ? data.items : [];
    rows.push(...items);
    if (!data.has_more || items.length === 0) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

// Per-round detail. Classic rows use /requests/{qid}/{ts}; new-adapter rows
// (polymarket_v2_request_id set) 404 there and use the by-request-id route.
async function getRequestDetail({ questionId, requestTimestamp, requester, pm2RequestId }) {
  if (pm2RequestId) {
    return get(
      `/requests/by-request-id/${requester}/${pm2RequestId}/${requestTimestamp}`,
    );
  }
  return get(`/requests/${questionId}/${requestTimestamp}`);
}

module.exports = { listRequests, listAllRequests, getRequestDetail };

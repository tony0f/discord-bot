import { useEffect, useState } from "react";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from "recharts";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  AlertTriangle,
  Check,
  Clock,
  Info,
  Megaphone,
  BellRing,
  Trash2,
} from "lucide-react";
import { api } from "../api.js";
import { Card, StatTile, EmptyState, ChartTooltip, Modal } from "../ui.jsx";

const GRID = "var(--color-edge)";
const TEXT = "var(--color-ink-3)";

// Discord usernames → display names
const NAME_MAP = {
  pumpedlunch: "Lee",
  infinity_d: "Infinity",
  ".genki1322": "Kamil",
  dashboard: "Dashboard",
};
const displayName = (username) => NAME_MAP[username] || username || "—";

// Reward-vs-speed segments, ordered fast → never (colors by meaning:
// green = acted on fast, blue = same day, gray = slow, amber = still waiting)
const SPEED_SEGMENTS = [
  { pct: "pctFast", count: "fast", label: "Proposed <1h", color: "var(--color-s-correct)" },
  { pct: "pctSameDay", count: "sameDay", label: "1–24h", color: "var(--color-s-proposed)" },
  { pct: "pctSlow", count: "slow", label: ">1 day", color: "var(--color-s-neutral)" },
  { pct: "pctUnproposed", count: "unproposed", label: "Not proposed", color: "var(--color-s-pending)" },
];

// Human label for an explorer link: its q= text, or its tag filter
function linkLabel(url) {
  try {
    const params = new URL(url).searchParams;
    const q = params.get("q");
    if (q) return q.length > 36 ? `${q.slice(0, 36)}…` : q;
    const tags = params.getAll("tags_any_exact");
    if (tags.length > 0) return `tags: ${tags.join(", ")}`.slice(0, 38);
    return "filter link";
  } catch {
    return "link";
  }
}

function InfoTip({ text }) {
  return (
    <span className="group relative inline-flex items-center align-middle">
      <Info size={12} className="cursor-help text-ink-3" aria-label="What does this mean?" />
      <span className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1.5 hidden w-60 -translate-x-1/2 rounded-lg border border-edge bg-surface-2 px-2.5 py-2 text-left text-[11px] font-normal leading-snug text-ink-2 shadow-xl group-hover:block">
        {text}
      </span>
    </span>
  );
}

// Category colors: state palette, by meaning (acted on / waiting / missed)
const CAT = {
  proposed: { label: "Proposed", color: "var(--color-s-correct)" },
  open: { label: "Still open", color: "var(--color-s-pending)" },
  closed_unproposed: { label: "Closed unproposed", color: "var(--color-s-incorrect)" },
};

function fmtDuration(minutes) {
  if (minutes === null || minutes === undefined) return "—";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < 48 * 60) return `${(minutes / 60).toFixed(1)}h`;
  return `${(minutes / 1440).toFixed(1)}d`;
}

function fmtMoney(v) {
  if (v === null || v === undefined) return "—";
  return `$${Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

function fmtDate(iso) {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function CategoryBadge({ category }) {
  const meta = CAT[category] || { label: category, color: "var(--color-s-neutral)" };
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full border border-edge bg-surface-2 px-2 py-0.5 text-xs font-medium"
      style={{ color: meta.color }}
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: meta.color }} aria-hidden />
      {meta.label}
    </span>
  );
}

function AlertRow({ alert, onDeleted }) {
  const [open, setOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [delBusy, setDelBusy] = useState(false);
  const [delError, setDelError] = useState("");
  const Icon = open ? ChevronDown : ChevronRight;

  async function remove() {
    setDelBusy(true);
    setDelError("");
    try {
      await api.deleteAlert(alert.id);
      setConfirmDelete(false);
      onDeleted?.();
    } catch (err) {
      setDelError(err.message);
    } finally {
      setDelBusy(false);
    }
  }
  return (
    <>
      <tr
        className="cursor-pointer border-t border-edge transition-colors hover:bg-surface-2"
        onClick={() => setOpen(!open)}
      >
        <td className="px-3 py-2.5 text-ink-3">
          <span className="inline-flex items-center gap-1.5">
            <Icon size={14} aria-hidden />
            {fmtDate(alert.sentAt)}
          </span>
        </td>
        <td className="px-3 py-2.5">{displayName(alert.author)}</td>
        <td className="px-3 py-2.5 text-center font-mono tabular-nums">{alert.requestCount}</td>
        <td className="px-3 py-2.5 text-center font-mono tabular-nums">
          {alert.requestCount === 0 ? (
            <span className="text-ink-3">—</span>
          ) : alert.proposedCount === alert.requestCount ? (
            <span className="inline-flex items-center gap-1" style={{ color: "var(--color-s-correct)" }}>
              {alert.proposedCount}/{alert.requestCount}
              <Check size={13} aria-label="all proposed" />
            </span>
          ) : (
            <span className="inline-flex items-center gap-1" style={{ color: "var(--color-s-pending)" }}>
              {alert.proposedCount}/{alert.requestCount}
              <Clock size={13} aria-label="not fully proposed" />
            </span>
          )}
        </td>
        <td
          className="px-3 py-2.5 text-center font-mono tabular-nums"
          title={alert.rewardSymbol || undefined}
        >
          {(alert.rewards || []).length > 0 ? alert.rewards.map(fmtMoney).join(" - ") : "—"}
        </td>
        <td className="px-3 py-2.5 text-center font-mono tabular-nums">
          {fmtDuration(alert.medianMinutesToProposal)}
        </td>
        <td className="max-w-xs px-3 py-2.5 text-ink-3">
          {alert.resolveError ? (
            <span className="inline-flex items-center gap-1 text-s-pending" title={alert.resolveError}>
              <AlertTriangle size={13} aria-hidden /> partial
            </span>
          ) : (alert.links || []).length === 1 ? (
            <a
              href={alert.links[0].url}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="inline-flex max-w-full items-center gap-1 hover:text-primary"
              title={alert.links[0].url}
            >
              <span className="truncate">{linkLabel(alert.links[0].url)}</span>
              <ExternalLink size={11} className="shrink-0" aria-hidden />
            </a>
          ) : (
            `${(alert.links || []).length} links`
          )}
        </td>
      </tr>
      {open && (
        <tr className="border-t border-edge bg-surface-2/50">
          <td colSpan={7} className="px-3 py-3">
            <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1">
              {(alert.links || []).map((l) => (
                <a
                  key={l.url}
                  href={l.url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="inline-flex items-center gap-1 text-xs text-ink-2 hover:text-primary"
                  title={l.url}
                >
                  <ExternalLink size={11} aria-hidden />
                  {linkLabel(l.url)}
                </a>
              ))}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setConfirmDelete(true);
                }}
                className="ml-auto inline-flex items-center gap-1 text-xs text-ink-3 transition-colors hover:text-s-incorrect"
                title="Remove this alert from tracking"
              >
                <Trash2 size={12} aria-hidden />
                Delete alert
              </button>
            </div>
            {confirmDelete && (
              <Modal
                title="Delete this alert?"
                onClose={() => setConfirmDelete(false)}
                actions={
                  <>
                    <button
                      onClick={() => setConfirmDelete(false)}
                      className="rounded-lg border border-edge px-3 py-1.5 text-sm text-ink-2 hover:bg-surface-2"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={remove}
                      disabled={delBusy}
                      className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-surface disabled:opacity-50"
                      style={{ background: "var(--color-s-incorrect)" }}
                    >
                      <Trash2 size={13} aria-hidden />
                      {delBusy ? "Deleting…" : "Delete"}
                    </button>
                  </>
                }
              >
                <p>
                  The alert by <strong>{displayName(alert.author)}</strong> ({fmtDate(alert.sentAt)})
                  and its {alert.requestCount} tracked request(s) are removed from the stats. The
                  Discord message is not touched.
                </p>
                {delError && (
                  <p className="mt-2 text-xs" style={{ color: "var(--color-s-incorrect)" }}>
                    {delError}
                  </p>
                )}
              </Modal>
            )}
            {alert.requests.length === 0 ? (
              <p className="text-xs text-ink-3">
                No requests were open for proposal when this alert was sent
                {alert.resolveError ? ` — ${alert.resolveError}` : ""}.
              </p>
            ) : (
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-ink-3">
                    <th className="px-2 py-1.5 font-medium">Request</th>
                    <th className="px-2 py-1.5 font-medium">Reward</th>
                    <th className="px-2 py-1.5 font-medium">State</th>
                    <th className="px-2 py-1.5 font-medium">Alert → proposal</th>
                    <th className="px-2 py-1.5 font-medium">Integration</th>
                  </tr>
                </thead>
                <tbody>
                  {alert.requests.map((r) => {
                    const minutes = r.proposalTime
                      ? Math.max(0, (new Date(r.proposalTime) - new Date(alert.sentAt)) / 60000)
                      : null;
                    return (
                      <tr key={r.id} className="border-t border-edge/60">
                        <td className="max-w-md px-2 py-1.5">
                          <a
                            href={`https://explorer.uma.xyz/requests?q=${encodeURIComponent(r.marketSlug || r.title || "")}&status=all`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 hover:text-primary"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <span className="truncate">{r.title || r.marketSlug || r.questionId}</span>
                            <ExternalLink size={11} className="shrink-0 text-ink-3" aria-hidden />
                          </a>
                        </td>
                        <td className="px-2 py-1.5 font-mono tabular-nums">
                          {r.reward === null ? "—" : `${fmtMoney(r.reward)} ${r.rewardSymbol || ""}`}
                        </td>
                        <td className="px-2 py-1.5">
                          <CategoryBadge category={r.category} />
                        </td>
                        <td className="px-2 py-1.5 font-mono tabular-nums">{fmtDuration(minutes)}</td>
                        <td className="px-2 py-1.5 text-ink-3">{r.creationSource || "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

// Dashboard-triggered alert: the bot posts in #proposal-alerts pinging
// @Proposooors, same format the team uses, and tracks it like any other alert.
function SendAlertPanel({ onSent, onClose }) {
  const [links, setLinks] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(null);
  const [confirmList, setConfirmList] = useState(null);

  function submit() {
    const list = links.split(/\s+/).filter(Boolean);
    if (list.length === 0) {
      setFlash({ ok: false, text: "Paste at least one explorer.uma.xyz/requests link." });
      return;
    }
    const bad = list.find((l) => !/^https?:\/\/explorer\.uma\.xyz\/requests\?/.test(l));
    if (bad) {
      setFlash({ ok: false, text: `Not an explorer.uma.xyz/requests link: ${bad}` });
      return;
    }
    setFlash(null);
    setConfirmList(list);
  }

  async function doSend() {
    const list = confirmList;
    setConfirmList(null);
    setBusy(true);
    setFlash(null);
    try {
      const result = await api.sendAlert(list, note);
      setFlash({
        ok: true,
        text: `Alert sent — ${result.requestCount} open request(s) now tracked.`,
      });
      setLinks("");
      setNote("");
      onSent?.();
    } catch (e) {
      setFlash({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Send a proposer alert"
      subtitle="The bot posts in #proposal-alerts pinging @Proposooors, in the usual format — per-link open-request counts are filled in automatically"
    >
      <div className="space-y-3">
        <textarea
          value={links}
          onChange={(e) => setLinks(e.target.value)}
          placeholder={"https://explorer.uma.xyz/requests?q=...  (one link per line)"}
          rows={3}
          className="w-full rounded-lg border border-edge bg-surface-2 px-3 py-2 font-mono text-xs text-ink outline-none placeholder:text-ink-3 focus:border-primary"
        />
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Optional note (e.g. PM clarified this market)"
          maxLength={300}
          className="w-full rounded-lg border border-edge bg-surface-2 px-3 py-2 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-primary"
        />
        <div className="flex items-center gap-3">
          <button
            onClick={submit}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-surface transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <Megaphone size={14} aria-hidden />
            {busy ? "Sending…" : "Send alert"}
          </button>
          <button onClick={onClose} className="text-sm text-ink-3 hover:text-ink">
            Close
          </button>
          {flash && (
            <p
              className="text-xs"
              style={{ color: flash.ok ? "var(--color-s-correct)" : "var(--color-s-incorrect)" }}
            >
              {flash.text}
            </p>
          )}
        </div>
      </div>
      {confirmList && (
        <Modal
          title="Send this alert?"
          onClose={() => setConfirmList(null)}
          actions={
            <>
              <button
                onClick={() => setConfirmList(null)}
                className="rounded-lg border border-edge px-3 py-1.5 text-sm text-ink-2 hover:bg-surface-2"
              >
                Cancel
              </button>
              <button
                onClick={doSend}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-surface hover:opacity-90"
              >
                <Megaphone size={13} aria-hidden />
                Send alert
              </button>
            </>
          }
        >
          <p className="text-sm text-ink-2">
            Posts in <strong>#proposal-alerts</strong> pinging <strong>@Proposooors</strong>, with
            live open-request counts per link:
          </p>
          <ul className="mt-2 space-y-1">
            {confirmList.map((l) => (
              <li key={l} className="truncate font-mono text-xs text-ink-3" title={l}>
                {linkLabel(l)}
              </li>
            ))}
          </ul>
          {note.trim() && <p className="mt-2 text-xs text-ink-3">Note: {note.trim()}</p>}
        </Modal>
      )}
    </Card>
  );
}

// These count ALERTS (table rows), not requests — the donut counts requests.
const LOG_FILTERS = [
  { key: "all", label: "All", hint: "Every recorded alert", test: () => true },
  {
    key: "open",
    label: "Still open",
    hint: "Alerts with at least one request still open for proposal (counts alerts, not requests)",
    test: (a) => a.openCount > 0,
  },
  {
    key: "incomplete",
    label: "Not fully proposed",
    hint: "Alerts where some requests were never proposed (still open, or closed unproposed)",
    test: (a) => a.requestCount > 0 && a.proposedCount < a.requestCount,
  },
  {
    key: "complete",
    label: "Fully proposed",
    hint: "Alerts where every request got proposed",
    test: (a) => a.requestCount > 0 && a.proposedCount === a.requestCount,
  },
];

export default function Alerts() {
  const [stats, setStats] = useState(null);
  const [alerts, setAlerts] = useState(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("all");
  const [showSend, setShowSend] = useState(false);
  const [remindBusy, setRemindBusy] = useState(false);
  const [reminderLinks, setReminderLinks] = useState(null);
  const [flash, setFlash] = useState(null);

  function load() {
    api.alertStats().then(setStats).catch((e) => setError(e.message));
    api.alerts().then((d) => setAlerts(d.alerts)).catch((e) => setError(e.message));
  }
  useEffect(load, []);

  async function openReminder() {
    setRemindBusy(true);
    setFlash(null);
    try {
      const { links } = await api.reminderPreview();
      if (links.length === 0) {
        setFlash({ ok: false, text: "Nothing is still open — no reminder needed." });
        return;
      }
      setReminderLinks(links);
    } catch (e) {
      setFlash({ ok: false, text: e.message });
    } finally {
      setRemindBusy(false);
    }
  }

  async function doRemind() {
    setReminderLinks(null);
    setRemindBusy(true);
    try {
      const result = await api.sendReminder();
      setFlash({
        ok: true,
        text: `Reminder sent — ${result.total} open request(s) across ${result.sections.length} link(s).`,
      });
    } catch (e) {
      setFlash({ ok: false, text: e.message });
    } finally {
      setRemindBusy(false);
    }
  }

  if (error) return <EmptyState>Failed to load: {error}</EmptyState>;
  if (!stats || !alerts) return <EmptyState>Loading…</EmptyState>;

  const { totals, timeToProposal, rewardBuckets, rewards, weekly } = stats;
  const proposalRate = totals.requests > 0 ? totals.proposed / totals.requests : null;
  const activeFilter = LOG_FILTERS.find((f) => f.key === filter) || LOG_FILTERS[0];
  const filteredAlerts = alerts.filter(activeFilter.test);

  const donutData = [
    { name: CAT.proposed.label, value: totals.proposed, color: CAT.proposed.color },
    { name: CAT.open.label, value: totals.open, color: CAT.open.color },
    { name: CAT.closed_unproposed.label, value: totals.closedUnproposed, color: CAT.closed_unproposed.color },
  ].filter((d) => d.value > 0);

  const rateData = rewardBuckets.map((b) => ({
    bucket: b.bucket,
    rate: b.rate === null ? null : Math.round(b.rate * 100),
    proposed: b.proposed,
    total: b.total,
  }));

  // Reward vs speed: 100%-stacked share of each reward bucket by how fast it
  // was proposed (or not at all)
  const speedData = (stats.speedByReward || [])
    .map((b) => {
      const total = b.fast + b.sameDay + b.slow + b.unproposed;
      const pct = (n) => (total > 0 ? (n / total) * 100 : 0);
      return {
        bucket: b.bucket,
        total,
        fast: b.fast,
        sameDay: b.sameDay,
        slow: b.slow,
        unproposed: b.unproposed,
        pctFast: pct(b.fast),
        pctSameDay: pct(b.sameDay),
        pctSlow: pct(b.slow),
        pctUnproposed: pct(b.unproposed),
        medianMinutes: b.medianMinutes,
      };
    })
    .filter((b) => b.total > 0);

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Proposer alerts</h1>
          <p className="mt-0.5 text-sm text-ink-3">
            #proposal-alerts pings vs. what actually got proposed — tracked per request round since Sept 1
          </p>
        </div>
        <button
          onClick={() => setShowSend((v) => !v)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-edge bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-surface-2"
        >
          <Megaphone size={14} aria-hidden />
          Send alert
        </button>
      </header>

      {showSend && <SendAlertPanel onSent={load} onClose={() => setShowSend(false)} />}

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <StatTile
          label="Alerts sent"
          value={totals.alerts}
          hint={`Sep 1, 2026 – today · ${totals.requests} requests covered`}
        />
        <StatTile
          label="Proposed after alert"
          value={proposalRate === null ? "—" : `${(proposalRate * 100).toFixed(0)}%`}
          hint={`${totals.proposed} of ${totals.requests}`}
          accent="var(--color-s-correct)"
        />
        <StatTile
          label="Median time to proposal"
          value={fmtDuration(timeToProposal.medianMinutes)}
          hint={
            <span className="inline-flex items-center gap-1">
              p25 {fmtDuration(timeToProposal.p25Minutes)} · p75 {fmtDuration(timeToProposal.p75Minutes)}
              <InfoTip text="Percentiles of the alert→proposal delay: 25% of proposals landed within the p25 time, half within the median, and 75% within the p75 time. A large p75 means a long tail of alerts that took days to be picked up." />
            </span>
          }
          accent="var(--color-s-proposed)"
        />
        <StatTile
          label="Median reward (proposed)"
          value={fmtMoney(rewards.medianProposed)}
          hint="requests that got proposed"
          accent="var(--color-s-correct)"
        />
        <StatTile
          label="Median reward (ignored)"
          value={fmtMoney(rewards.medianUnproposed)}
          hint="still open or closed unproposed"
          accent="var(--color-s-incorrect)"
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        <Card title="Alerted requests per week" subtitle="By current outcome" className="lg:col-span-3">
          {weekly.length === 0 ? (
            <EmptyState>No data yet</EmptyState>
          ) : (
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={weekly} margin={{ top: 4, right: 4, left: -22, bottom: 0 }} barCategoryGap="30%">
                <CartesianGrid stroke={GRID} vertical={false} />
                <XAxis dataKey="week" tick={{ fill: TEXT, fontSize: 11 }} tickLine={false} axisLine={{ stroke: GRID }} tickFormatter={(d) => d.slice(5)} />
                <YAxis tick={{ fill: TEXT, fontSize: 11 }} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip content={<ChartTooltip />} cursor={{ fill: "var(--color-surface-2)" }} />
                <Legend iconType="circle" iconSize={8} formatter={(v) => <span style={{ color: "var(--color-ink-2)", fontSize: 12 }}>{v}</span>} />
                <Bar dataKey="proposed" name="Proposed" stackId="a" fill={CAT.proposed.color} stroke="var(--color-surface)" strokeWidth={1} />
                <Bar dataKey="open" name="Still open" stackId="a" fill={CAT.open.color} stroke="var(--color-surface)" strokeWidth={1} />
                <Bar dataKey="closed" name="Closed unproposed" stackId="a" fill={CAT.closed_unproposed.color} stroke="var(--color-surface)" strokeWidth={1} radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </Card>

        <Card title="Alert outcomes" subtitle="All tracked requests" className="lg:col-span-2">
          {donutData.length === 0 ? (
            <EmptyState>No data yet</EmptyState>
          ) : (
            <ResponsiveContainer width="100%" height={240}>
              <PieChart>
                <Pie data={donutData} dataKey="value" nameKey="name" innerRadius={56} outerRadius={84} paddingAngle={2} stroke="var(--color-surface)" strokeWidth={2}>
                  {donutData.map((d) => (
                    <Cell key={d.name} fill={d.color} />
                  ))}
                </Pie>
                <Tooltip content={<ChartTooltip />} />
                <Legend iconType="circle" iconSize={8} formatter={(v) => <span style={{ color: "var(--color-ink-2)", fontSize: 12 }}>{v}</span>} />
              </PieChart>
            </ResponsiveContainer>
          )}
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        <Card
          title="How fast proposals follow an alert"
          subtitle="Time from alert to on-chain proposal"
          className="lg:col-span-3"
        >
          {timeToProposal.histogram.every((b) => b.count === 0) ? (
            <EmptyState>No proposals tracked yet</EmptyState>
          ) : (
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={timeToProposal.histogram} margin={{ top: 4, right: 4, left: -22, bottom: 0 }} barCategoryGap="25%">
                <CartesianGrid stroke={GRID} vertical={false} />
                <XAxis dataKey="bucket" tick={{ fill: TEXT, fontSize: 11 }} tickLine={false} axisLine={{ stroke: GRID }} />
                <YAxis tick={{ fill: TEXT, fontSize: 11 }} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip content={<ChartTooltip />} cursor={{ fill: "var(--color-surface-2)" }} />
                <Bar dataKey="count" name="Proposals" fill="var(--color-s-proposed)" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </Card>

        <Card
          title="Proposal rate by reward"
          subtitle="Do low-reward markets get ignored?"
          className="lg:col-span-2"
        >
          {rateData.every((b) => b.total === 0) ? (
            <EmptyState>No data yet</EmptyState>
          ) : (
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={rateData} margin={{ top: 4, right: 4, left: -18, bottom: 0 }} barCategoryGap="25%">
                <CartesianGrid stroke={GRID} vertical={false} />
                <XAxis dataKey="bucket" tick={{ fill: TEXT, fontSize: 11 }} tickLine={false} axisLine={{ stroke: GRID }} />
                <YAxis unit="%" domain={[0, 100]} tick={{ fill: TEXT, fontSize: 11 }} tickLine={false} axisLine={false} />
                <Tooltip
                  content={({ active, payload, label }) => {
                    if (!active || !payload?.length) return null;
                    const d = payload[0].payload;
                    return (
                      <div className="rounded-lg border border-edge bg-surface-2 px-3 py-2 text-xs shadow-xl">
                        <p className="mb-1 font-medium text-ink">{label}</p>
                        <p className="text-ink-2">
                          Proposed: <span className="font-mono font-medium text-ink">{d.proposed}/{d.total}</span>
                          {d.rate !== null && <span className="ml-1 text-ink-3">({d.rate}%)</span>}
                        </p>
                      </div>
                    );
                  }}
                  cursor={{ fill: "var(--color-surface-2)" }}
                />
                <Bar dataKey="rate" name="Proposal rate" fill="var(--color-s-correct)" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </Card>
      </div>

      <Card
        title="Does a bigger reward get proposed faster?"
        subtitle="Each bar is one reward range — how its alerted requests split by time to proposal"
      >
        {speedData.length === 0 ? (
          <EmptyState>No data yet</EmptyState>
        ) : (
          <ResponsiveContainer width="100%" height={48 * speedData.length + 64}>
            <BarChart
              layout="vertical"
              data={speedData}
              margin={{ top: 4, right: 8, left: 8, bottom: 0 }}
              barCategoryGap="30%"
            >
              <CartesianGrid stroke={GRID} horizontal={false} />
              <XAxis
                type="number"
                domain={[0, 100]}
                unit="%"
                tick={{ fill: TEXT, fontSize: 11 }}
                tickLine={false}
                axisLine={{ stroke: GRID }}
              />
              <YAxis
                type="category"
                dataKey="bucket"
                width={52}
                tick={{ fill: TEXT, fontSize: 12 }}
                tickLine={false}
                axisLine={false}
              />
              <Tooltip
                cursor={{ fill: "var(--color-surface-2)" }}
                content={({ active, payload, label }) => {
                  if (!active || !payload?.length) return null;
                  const d = payload[0].payload;
                  return (
                    <div className="rounded-lg border border-edge bg-surface-2 px-3 py-2 text-xs shadow-xl">
                      <p className="mb-1 font-medium text-ink">
                        {label} · {d.total} requests
                        {d.medianMinutes !== null && (
                          <span className="ml-1 font-normal text-ink-3">
                            (median {fmtDuration(d.medianMinutes)})
                          </span>
                        )}
                      </p>
                      {SPEED_SEGMENTS.map((s) => (
                        <p key={s.pct} className="flex items-center gap-2 text-ink-2">
                          <span className="h-2 w-2 rounded-full" style={{ background: s.color }} aria-hidden />
                          {s.label}:{" "}
                          <span className="font-mono font-medium tabular-nums text-ink">
                            {d[s.count]}
                          </span>
                          <span className="text-ink-3">({Math.round(d[s.pct])}%)</span>
                        </p>
                      ))}
                    </div>
                  );
                }}
              />
              <Legend
                iconType="circle"
                iconSize={8}
                formatter={(v) => <span style={{ color: "var(--color-ink-2)", fontSize: 12 }}>{v}</span>}
              />
              {SPEED_SEGMENTS.map((s, i) => (
                <Bar
                  key={s.pct}
                  dataKey={s.pct}
                  name={s.label}
                  stackId="speed"
                  fill={s.color}
                  stroke="var(--color-surface)"
                  strokeWidth={1}
                  radius={i === SPEED_SEGMENTS.length - 1 ? [0, 4, 4, 0] : 0}
                />
              ))}
            </BarChart>
          </ResponsiveContainer>
        )}
      </Card>

      <Card title="Alert log" subtitle="Newest first — click a row to see its requests">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1 rounded-lg border border-edge bg-surface-2 p-1 text-xs">
            {LOG_FILTERS.map((f) => {
              const count = alerts.filter(f.test).length;
              const active = filter === f.key;
              return (
                <button
                  key={f.key}
                  onClick={() => setFilter(f.key)}
                  title={f.hint}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    active ? "bg-surface text-ink shadow" : "text-ink-3 hover:text-ink"
                  }`}
                >
                  {f.label} <span className="font-mono tabular-nums">{count}</span>
                </button>
              );
            })}
          </div>
          <button
            onClick={openReminder}
            disabled={remindBusy}
            title="Ping @Proposooors again about every request still open for proposal"
            className="inline-flex items-center gap-1.5 rounded-lg border border-edge bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-surface-2 disabled:opacity-50"
          >
            <BellRing size={14} aria-hidden />
            {remindBusy ? "Working…" : "Send reminder"}
          </button>
        </div>
        {flash && (
          <p
            className="mb-3 text-sm"
            style={{ color: flash.ok ? "var(--color-s-correct)" : "var(--color-s-incorrect)" }}
          >
            {flash.text}
          </p>
        )}
        {reminderLinks && (
          <Modal
            title="Send a still-open reminder?"
            onClose={() => setReminderLinks(null)}
            actions={
              <>
                <button
                  onClick={() => setReminderLinks(null)}
                  className="rounded-lg border border-edge px-3 py-1.5 text-sm text-ink-2 hover:bg-surface-2"
                >
                  Cancel
                </button>
                <button
                  onClick={doRemind}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-surface hover:opacity-90"
                >
                  <BellRing size={13} aria-hidden />
                  Send reminder
                </button>
              </>
            }
          >
            <p className="text-sm text-ink-2">
              Posts in <strong>#proposal-alerts</strong> pinging <strong>@Proposooors</strong> about{" "}
              <strong>{reminderLinks.reduce((n, l) => n + l.trackedOpen, 0)}</strong> tracked
              still-open request(s):
            </p>
            <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
              {reminderLinks.map((l) => (
                <li key={l.url} className="flex items-baseline gap-2 text-xs">
                  <span className="shrink-0 font-mono tabular-nums text-ink">{l.trackedOpen}×</span>
                  <span className="truncate text-ink-3" title={l.url}>
                    {linkLabel(l.url)}
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-ink-3">
              Counts are re-checked live before sending, and only events that already happened are
              included — links get an end-date filter so nobody proposes a future fixture (P4).
            </p>
          </Modal>
        )}
        {filteredAlerts.length === 0 ? (
          <EmptyState>
            {alerts.length === 0 ? "No alerts recorded yet" : "No alerts match this filter"}
          </EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-ink-3">
                  <th className="px-3 py-2 font-medium">Sent</th>
                  <th className="px-3 py-2 font-medium">Author</th>
                  <th className="px-3 py-2 text-center font-medium">Requests</th>
                  <th className="px-3 py-2 text-center font-medium">Proposed</th>
                  <th className="px-3 py-2 text-center font-medium">Reward</th>
                  <th className="px-3 py-2 text-center font-medium">Median Δt</th>
                  <th className="px-3 py-2 font-medium">Source</th>
                </tr>
              </thead>
              <tbody>
                {filteredAlerts.map((a) => (
                  <AlertRow key={a.id} alert={a} onDeleted={load} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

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
import { ChevronDown, ChevronRight, ExternalLink, AlertTriangle } from "lucide-react";
import { api } from "../api.js";
import { Card, StatTile, EmptyState, ChartTooltip } from "../ui.jsx";

const GRID = "var(--color-edge)";
const TEXT = "var(--color-ink-3)";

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

function AlertRow({ alert }) {
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDown : ChevronRight;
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
        <td className="px-3 py-2.5">{alert.author || "—"}</td>
        <td className="px-3 py-2.5 text-center font-mono tabular-nums">{alert.requestCount}</td>
        <td className="px-3 py-2.5 text-center font-mono tabular-nums">
          <span style={{ color: alert.proposedCount > 0 ? "var(--color-s-correct)" : "var(--color-ink-3)" }}>
            {alert.proposedCount}/{alert.requestCount}
          </span>
        </td>
        <td className="px-3 py-2.5 text-center font-mono tabular-nums">
          {fmtDuration(alert.medianMinutesToProposal)}
        </td>
        <td className="px-3 py-2.5 text-ink-3">
          {alert.resolveError ? (
            <span className="inline-flex items-center gap-1 text-s-pending" title={alert.resolveError}>
              <AlertTriangle size={13} aria-hidden /> partial
            </span>
          ) : (
            `${(alert.links || []).length} link(s)`
          )}
        </td>
      </tr>
      {open && (
        <tr className="border-t border-edge bg-surface-2/50">
          <td colSpan={6} className="px-3 py-3">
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

export default function Alerts() {
  const [stats, setStats] = useState(null);
  const [alerts, setAlerts] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api.alertStats().then(setStats).catch((e) => setError(e.message));
    api.alerts().then((d) => setAlerts(d.alerts)).catch((e) => setError(e.message));
  }, []);

  if (error) return <EmptyState>Failed to load: {error}</EmptyState>;
  if (!stats || !alerts) return <EmptyState>Loading…</EmptyState>;

  const { totals, timeToProposal, rewardBuckets, rewards, weekly } = stats;
  const proposalRate = totals.requests > 0 ? totals.proposed / totals.requests : null;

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

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-xl font-semibold">Proposer alerts</h1>
        <p className="mt-0.5 text-sm text-ink-3">
          #proposal-alerts pings vs. what actually got proposed — tracked per request round since Sept 1
        </p>
      </header>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <StatTile label="Alerts sent" value={totals.alerts} hint={`${totals.requests} requests covered`} />
        <StatTile
          label="Proposed after alert"
          value={proposalRate === null ? "—" : `${(proposalRate * 100).toFixed(0)}%`}
          hint={`${totals.proposed} of ${totals.requests}`}
          accent="var(--color-s-correct)"
        />
        <StatTile
          label="Median time to proposal"
          value={fmtDuration(timeToProposal.medianMinutes)}
          hint={`p25 ${fmtDuration(timeToProposal.p25Minutes)} · p75 ${fmtDuration(timeToProposal.p75Minutes)}`}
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

      <Card title="Alert log" subtitle="Newest first — click a row to see its requests">
        {alerts.length === 0 ? (
          <EmptyState>No alerts recorded yet</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-ink-3">
                  <th className="px-3 py-2 font-medium">Sent</th>
                  <th className="px-3 py-2 font-medium">Author</th>
                  <th className="px-3 py-2 text-center font-medium">Requests</th>
                  <th className="px-3 py-2 text-center font-medium">Proposed</th>
                  <th className="px-3 py-2 text-center font-medium">Median Δt</th>
                  <th className="px-3 py-2 font-medium">Source</th>
                </tr>
              </thead>
              <tbody>
                {alerts.map((a) => (
                  <AlertRow key={a.id} alert={a} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChartConfiguration } from 'chart.js';
import { ChartView, COLORS } from '../components/Chart';
import { LoadState, useLoad } from '../components/ui';
import { download, toCsv } from '../lib/csv';
import { DEV_LOCAL, must, supabase } from '../lib/supabase';
import { fmtDateTime, formatInTz, relativeTime } from '../lib/tz';
import type { Dashboard as DashboardData } from '../lib/types';

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);

export function Dashboard() {
  const { data, error, loading, reload } = useLoad(() => must(supabase.rpc('admin_dashboard')) as Promise<DashboardData>);
  const live = useLiveUpdates(reload);

  if (!data) return <LoadState error={error} onRetry={reload} />;
  const tz = data.settings.timezone;
  const g = data.guests;
  const deadline = data.settings.deadline;
  const daysLeft = deadline ? Math.ceil((new Date(deadline).getTime() - Date.now()) / 86400000) : null;

  return (
    <div className="stack-lg">
      <div className="page-head">
        <h1>RSVP tracker</h1>
        <div className="row">
          <span className={`live ${live ? 'live-on' : ''}`} title={live ? 'Updates automatically' : 'Refreshes every 30s'}>
            {live ? '● Live' : '○ Auto-refresh'}
          </span>
          <span className="muted small">Updated {relativeTime(data.generated_at)}</span>
          <button className="btn btn-sm" onClick={reload} disabled={loading}>{loading ? 'Refreshing…' : 'Refresh'}</button>
        </div>
      </div>

      {!data.settings.rsvp_open && <div className="banner">RSVPs are currently <strong>closed</strong> (Settings).</div>}

      <section className="kpis" aria-label="Summary">
        <Kpi label="Invited guests" value={g.invited} sub={`${data.parties.invited} families`} />
        <Kpi label="Responded" value={g.responded} sub={`${pct(g.responded, g.invited)}% · ${g.partial} partial`} />
        <Kpi label="Pending" value={g.pending + g.partial} sub={`${data.parties.pending + data.parties.partial} families to chase`} warn />
        <Kpi label="Attending" value={g.attending} sub={`${g.attending_adults} adults · ${g.attending_kids} kids`} good />
        <Kpi label="Declined all" value={g.declined_all} />
        <Kpi label="Days to deadline" value={daysLeft === null ? '—' : Math.max(daysLeft, 0)}
             sub={deadline ? formatInTz(deadline, tz, { month: 'short', day: 'numeric', year: 'numeric' }) : 'No deadline set'} />
      </section>

      <section className="card">
        <div className="progress-label">
          <span>Guests responded</span>
          <strong>{pct(g.responded, g.invited)}%</strong>
        </div>
        <div className="progress" role="progressbar" aria-valuenow={pct(g.responded, g.invited)} aria-valuemin={0} aria-valuemax={100}>
          <div className="progress-fill" style={{ width: `${pct(g.responded, g.invited)}%` }} />
          <div className="progress-partial" style={{ width: `${pct(g.partial, g.invited)}%` }} />
        </div>
        <p className="muted small">{g.responded} responded · {g.partial} partial · {g.pending} not started</p>
      </section>

      <EventHeadcount data={data} />

      <div className="grid-2">
        <section className="card">
          <h2>By side</h2>
          <BreakdownTable rows={data.by_side.map((r) => ({ key: r.side, ...r }))} keyLabel="Side" />
        </section>
        <section className="card">
          <h2>By tag</h2>
          {data.by_tag.length ? <BreakdownTable rows={data.by_tag.map((r) => ({ key: r.tag, ...r }))} keyLabel="Tag" /> : <p className="muted">No tags yet.</p>}
        </section>
      </div>

      <AnswerSummaries data={data} />

      <div className="grid-2">
        <section className="card">
          <h2>Responses over time</h2>
          <Trend data={data} />
        </section>
        <section className="card">
          <h2>Recent activity</h2>
          <ul className="feed">
            {data.recent.length === 0 && <li className="muted">Nothing yet.</li>}
            {data.recent.map((a) => (
              <li key={a.id}>
                <span>{describe(a, data)}</span>
                <time className="muted small" dateTime={a.created_at} title={fmtDateTime(a.created_at, tz)}>{relativeTime(a.created_at)}</time>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

function Kpi({ label, value, sub, warn, good }: { label: string; value: number | string; sub?: string; warn?: boolean; good?: boolean }) {
  return (
    <div className={`kpi ${warn ? 'kpi-warn' : ''} ${good ? 'kpi-good' : ''}`}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {sub && <div className="kpi-sub">{sub}</div>}
    </div>
  );
}

/** The resort bills on these numbers, so this table is front and centre. */
function EventHeadcount({ data }: { data: DashboardData }) {
  const tz = data.settings.timezone;
  const config = useMemo<ChartConfiguration>(() => ({
    type: 'bar',
    data: {
      labels: data.events.map((e) => e.name),
      datasets: [
        { label: 'Attending', data: data.events.map((e) => e.attending), backgroundColor: COLORS.attending },
        { label: 'Pending', data: data.events.map((e) => e.pending), backgroundColor: COLORS.pending },
        { label: 'Declined', data: data.events.map((e) => e.declined), backgroundColor: COLORS.declined },
      ],
    },
    options: { scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 } } }, plugins: { legend: { position: 'bottom' } } },
  }), [data]);

  const exportCsv = () => {
    const header = ['Event', 'Date', 'Invited', 'Attending', 'Adults attending', 'Kids attending', 'Declined', 'Pending'];
    const rows = data.events.map((e) => [e.name, fmtDateTime(e.starts_at, tz), e.invited, e.attending, e.attending_adults, e.attending_kids, e.declined, e.pending]);
    download(`headcount-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(header, rows));
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2>Headcount by event</h2>
        <button className="btn btn-sm" onClick={exportCsv}>Export CSV</button>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr><th>Event</th><th className="hide-sm">When</th><th className="num">Invited</th><th className="num">Attending</th><th className="num hide-sm">Adults</th><th className="num hide-sm">Kids</th><th className="num hide-sm">Declined</th><th className="num">Pending</th></tr>
          </thead>
          <tbody>
            {data.events.map((e) => (
              <tr key={e.id}>
                <th scope="row">{e.name}</th>
                <td className="muted nowrap hide-sm">{fmtDateTime(e.starts_at, tz)}</td>
                <td className="num">{e.invited}</td>
                <td className="num strong">{e.attending}</td>
                <td className="num hide-sm">{e.attending_adults}</td>
                <td className="num hide-sm">{e.attending_kids}</td>
                <td className="num hide-sm">{e.declined}</td>
                <td className="num">{e.pending}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.events.length > 0 && <ChartView config={config} label="Stacked bar chart of attending, pending and declined guests per event" />}
    </section>
  );
}

function BreakdownTable({ rows, keyLabel }: { rows: { key: string; invited: number; responded: number; not_responded: number; attending: number }[]; keyLabel: string }) {
  return (
    <div className="table-wrap">
    <table className="table">
      <thead><tr><th>{keyLabel}</th><th className="num">Invited</th><th className="num">Responded</th><th className="num hide-sm">Waiting</th><th className="num">Attending</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key}>
            <th scope="row" className="cap">{r.key}</th>
            <td className="num">{r.invited}</td>
            <td className="num">{r.responded} <span className="muted small">({pct(r.responded, r.invited)}%)</span></td>
            <td className="num hide-sm">{r.not_responded}</td>
            <td className="num">{r.attending}</td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}

function AnswerSummaries({ data }: { data: DashboardData }) {
  if (!data.answers.length) return null;
  return (
    <section className="card">
      <h2>Answers</h2>
      <div className="answer-grid">
        {data.answers.map((a) => {
          const entries = Object.entries(a.counts).sort((x, y) => y[1] - x[1]);
          const max = Math.max(...entries.map((e) => e[1]), 1);
          const total = entries.reduce((s, e) => s + e[1], 0);
          return (
            <div key={a.question_id + (a.event_id ?? '')} className="answer-card">
              <h3>{a.label}{a.event_name && <span className="muted"> · {a.event_name}</span>}</h3>
              <ul className="bars">
                {entries.map(([k, n]) => (
                  <li key={k}>
                    <span className="bar-label">{k}</span>
                    <span className="bar"><span style={{ width: `${(n / max) * 100}%` }} /></span>
                    <span className="num">{n}</span>
                  </li>
                ))}
              </ul>
              <p className="muted small">{total} answers</p>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Trend({ data }: { data: DashboardData }) {
  const config = useMemo<ChartConfiguration>(() => {
    let cum = 0;
    const cumulative = data.trend.map((d) => (cum += d.new_parties));
    return {
      type: 'line',
      data: {
        labels: data.trend.map((d) => new Date(d.day + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })),
        datasets: [
          { label: 'Families responded (total)', data: cumulative, borderColor: COLORS.primary, backgroundColor: 'rgba(107,39,55,.08)', fill: true, tension: 0.25, yAxisID: 'y' },
          { label: 'RSVP updates that day', data: data.trend.map((d) => d.activity), borderColor: COLORS.line2, borderDash: [4, 4], tension: 0.25, yAxisID: 'y' },
        ],
      },
      options: { scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }, plugins: { legend: { position: 'bottom' } } },
    };
  }, [data]);
  if (!data.trend.length) return <p className="muted">No responses yet.</p>;
  return <ChartView config={config} label="Line chart of RSVP responses over time" />;
}

function describe(a: DashboardData['recent'][number], data: DashboardData): string {
  const who = a.party_label ?? 'A family';
  if (a.action === 'rsvp_submitted') return `${who} submitted their RSVP`;
  if (a.action === 'rsvp_updated') return `${who} updated their RSVP`;
  if (a.action === 'admin_edit') {
    const ev = data.events.find((e) => e.id === a.detail.event_id)?.name ?? 'an event';
    const to = a.detail.to ? String(a.detail.to) : 'no response';
    return `${a.actor ?? 'Admin'} set ${who} → ${to} (${ev})`;
  }
  return `${who}: ${a.action.replace(/_/g, ' ')}`;
}

/**
 * Supabase Realtime: reload when a response or log row changes (RLS means
 * only admins receive these). Falls back to polling every 30s.
 */
function useLiveUpdates(reload: () => void) {
  const [live, setLive] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const soon = () => {
      clearTimeout(timer.current);
      timer.current = window.setTimeout(reload, 800); // batch a burst of rows from one submission
    };
    const poll = window.setInterval(() => document.visibilityState === 'visible' && reload(), 30000);
    if (DEV_LOCAL) return () => clearInterval(poll); // no Realtime server locally
    const channel = supabase
      .channel('dashboard')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'responses' }, soon)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'activity_log' }, soon)
      .subscribe((status) => setLive(status === 'SUBSCRIBED'));
    return () => {
      clearInterval(poll);
      clearTimeout(timer.current);
      void supabase.removeChannel(channel);
    };
  }, [reload]);
  return live;
}

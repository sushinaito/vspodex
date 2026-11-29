'use client';

import { useMemo, useState } from 'react';
import {
  featureIndex,
  summarizeUsage,
  USAGE_FEATURES,
  type UsageFeature,
  type UsageRange,
  type UsageSnapshot,
} from '@/lib/usage/model';
import styles from './usage-dashboard.module.css';
const number = (v: number | null, decimals = 0) =>
  v === null ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: decimals });
const percent = (v: number | null) => (v === null ? '—' : `${number(v * 100, 1)}%`);

export function UsageDashboard({ snapshot }: { snapshot: UsageSnapshot }) {
  const browsersOnly = snapshot.identityMode === 'browser';
  const [range, setRange] = useState<UsageRange>(7);
  const [metric, setMetric] = useState<'visitors' | 'active' | 'accounts' | 'browsers' | UsageFeature>(browsersOnly ? 'visitors' : 'active');
  const [selectedDate, setSelectedDate] = useState(snapshot.today);
  const summary = useMemo(() => summarizeUsage(snapshot, range), [snapshot, range]);
  const feature = summary.features.find((f) => f.key === metric);
  const valueOf = (day: typeof summary.today): number | null => {
    if (metric === 'visitors') return day.visitors ?? null;
    if ((!browsersOnly && day.accounts === null) || day.browsers === null) return null;
    if (metric === 'active') return (day.accounts ?? 0) + day.browsers;
    if (metric === 'accounts' || metric === 'browsers') return day[metric];
    return day.features[featureIndex(metric)]?.succeeded ?? null;
  };
  const selected = summary.days.find((d) => d.date === selectedDate) ?? summary.today;
  const ceiling = Math.max(5, Math.ceil(Math.max(...summary.days.map((d) => valueOf(d) ?? 0)) / 5) * 5);
  const todayTotal = browsersOnly ? summary.today.browsers :
    summary.today.accounts === null ? null : summary.today.accounts + (summary.today.browsers ?? 0);
  const top = summary.features.find((f) => (f.dailyAverage ?? 0) > 0);
  const choose = (key: UsageFeature) => {
    setMetric(key);
    setSelectedDate(snapshot.today);
  };
  return (
    <div className={styles.dashboard}>
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>
            PRODUCT ANALYTICS · {snapshot.scope === 'production' ? 'PRODUCTION' : 'STAGING / PREVIEW'}
          </p>
          <h1>{browsersOnly ? 'Visitors and feature usage' : 'What people actually use'}</h1>
          <p className={styles.subtitle}>
            {browsersOnly ? 'Daily visitors, engagement and feature adoption' : 'Daily activity, feature adoption and repeat use'}. All dates in Japan time.
          </p>
        </div>
        <div className={styles.range} aria-label="Completed-day window">
          {([7, 30] as const).map((n) => (
            <button key={n} aria-pressed={range === n} onClick={() => setRange(n)}>
              {n} days
            </button>
          ))}
        </div>
      </header>
      {snapshot.status !== 'ready' ? (
        <div className={styles.notice} role="status">
          <strong>
            {snapshot.status === 'unavailable'
              ? 'Usage data is temporarily unavailable'
              : 'Collection is disabled in this environment'}
          </strong>
          <p>
            {snapshot.status === 'unavailable'
              ? 'Refresh later. Missing results are not zero usage.'
              : 'Production and hosted previews collect separately. Local development does not write analytics.'}
          </p>
        </div>
      ) : !snapshot.trackingSince ? (
        <div className={styles.notice} role="status">
          <strong>Waiting for the first measured activity</strong>
          <p>
            This dashboard is connected. It will fill as visitors {browsersOnly ? 'open pages' : 'use features'}. Past activity cannot be
            reconstructed reliably.
          </p>
        </div>
      ) : null}
      <div className={styles.kpis}>
        {browsersOnly && <Stat
          label="Daily visitors today"
          value={number(summary.today.visitors ?? null)}
          detail={`Estimated unique browsers${summary.today.partial ? ' · partial collection' : ''}`}
          accent
        />}
        <Stat
          label={browsersOnly ? 'Engaged browsers today' : 'Active identities today'}
          value={number(todayTotal)}
          detail={browsersOnly ? `${number(summary.today.browsers)} browser identities with meaningful activity` :
            `${number(summary.today.accounts)} signed-in accounts · ${number(summary.today.browsers)} anonymous browsers`}
          accent={!browsersOnly}
        />
        {!browsersOnly && <Stat
          label="Average daily accounts"
          value={number(summary.averageAccounts, 1)}
          detail="Signed-in accounts with meaningful activity"
        />}
        <Stat
          label={browsersOnly ? 'Average daily visitors' : 'Average daily browsers'}
          value={number(browsersOnly ? summary.averageVisitors : summary.averageBrowsers, 1)}
          detail={browsersOnly ? `${summary.completeVisitorDays} completed measured days` : 'Anonymous browsers with meaningful activity'}
        />
        <Stat
          label="Most used feature"
          value={top?.label ?? '—'}
          detail={
            top
              ? `${number(top.dailyAverage, 1)} successful identities per measured day`
              : 'Waiting for completed days'
          }
        />
      </div>
      <section className={styles.card} aria-labelledby="usage-trend-title">
        <div className={styles.cardHeader}>
          <div>
            <h2 id="usage-trend-title">Daily activity</h2>
            <p>{range} completed calendar days, plus today. Select a day to see its count.</p>
          </div>
          <label className={styles.metricPicker}>
            Show{' '}
            <select
              aria-label="Activity metric"
              value={metric}
              onChange={(e) => setMetric(e.target.value as typeof metric)}
            >
              {browsersOnly ? <option value="visitors">Daily visitors</option> : <option value="active">All active identities</option>}
              {!browsersOnly && <option value="accounts">Signed-in accounts</option>}
              <option value="browsers">{browsersOnly ? 'Engaged browsers' : 'Anonymous browsers'}</option>
              {USAGE_FEATURES.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className={styles.chartReadout}>
          <span>{selected.date}</span>
          <strong>{number(valueOf(selected))}</strong>
          <span>{feature ? 'successful identities' : metric === 'visitors' ? 'estimated browsers' : 'active identities'}</span>
          <span className={styles.signedIn}>
            {selected.partial
              ? selected.date === snapshot.today ? 'Today · partial collection' : 'Partial collection'
              : selected.date === snapshot.today
                ? 'Today · in progress'
                : valueOf(selected) === null
                  ? 'No measurement'
                  : 'Measured day'}
          </span>
        </div>
        <div className={styles.chart}>
          <div className={styles.axis} aria-hidden>
            <span>{number(ceiling)}</span>
            <span>{number(ceiling / 2, 1)}</span>
            <span>0</span>
          </div>
          <div className={styles.plot}>
            <div className={styles.gridLines} aria-hidden>
              <i />
              <i />
              <i />
            </div>
            <div className={styles.bars}>
              {summary.days.map((day, i) => {
                const value = valueOf(day);
                const partial = day.partial || day.date === snapshot.today;
                return (
                  <button
                    key={day.date}
                    className={styles.barButton}
                    aria-pressed={selected.date === day.date}
                    aria-label={`${day.date}: ${value === null ? 'not measured' : `${value} identities`}${partial ? ', partial day' : ''}`}
                    onClick={() => setSelectedDate(day.date)}
                  >
                    <span
                      className={`${styles.bar} ${value === null ? styles.missing : ''} ${partial ? styles.partial : ''}`}
                      style={{
                        height:
                          value === null ? '4px' : `${Math.max(value ? 2 : 0, (value / ceiling) * 100)}%`,
                      }}
                    />
                    {(range === 7 || i % 5 === 0 || i === range) && (
                      <span className={styles.barDate}>{day.date.slice(5)}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        <div className={styles.chartFooter}>
          <span>
            <i className={styles.legend} /> {metric === 'visitors' ? 'One visible visit per browser per Japan day' : 'Successful use or 60 seconds of advancing playback'}
          </span>
          <span>
            {metric === 'visitors' ? summary.completeVisitorDays : summary.completeDays}/{range} days included in averages · striped = partial
          </span>
        </div>
      </section>
      <section className={styles.card} aria-labelledby="usage-features-title">
        <div className={styles.cardHeader}>
          <div>
            <h2 id="usage-features-title">{browsersOnly ? 'Which features do visitors use?' : 'Which features earn repeat use?'}</h2>
            <p>Ranked by successful daily use. Select a feature to inspect its trend and steps.</p>
          </div>
          <span className={styles.badge}>Completed measured days</span>
        </div>
        <div className={styles.tableScroll}>
          <table>
            <thead>
              <tr>
                <th scope="col">Feature</th>
                <th scope="col">Avg. daily users*</th>
                <th scope="col">Daily adoption</th>
                {!browsersOnly && <th scope="col">Repeat accounts</th>}
                {!browsersOnly && <th scope="col">Days / account</th>}
              </tr>
            </thead>
            <tbody>
              {summary.features.map((f) => (
                <tr key={f.key}>
                  <th scope="row">
                    <button
                      className={styles.featureLink}
                      aria-pressed={metric === f.key}
                      onClick={() => choose(f.key)}
                    >
                      {f.label}
                    </button>
                  </th>
                  <td>{number(f.dailyAverage, 1)}</td>
                  <td>
                    {percent(f.adoption)}
                    <small className={styles.cellNote}>
                      {summary.completeDays
                        ? `${number(f.succeeded)} / ${number(f.exposed)} user-days`
                        : 'No completed days'}
                    </small>
                  </td>
                  {!browsersOnly && <td>
                    {percent(f.repeatRate)}
                    <small className={styles.cellNote}>
                      {summary.completeDays
                        ? `${number(f.accounts.repeat)} / ${number(f.accounts.users)} accounts`
                        : '—'}
                    </small>
                  </td>}
                  {!browsersOnly && <td>{f.accounts.users ? number(f.accounts.activeDays / f.accounts.users, 1) : '—'}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className={styles.footnote}>
          {browsersOnly
            ? '* Daily users are browser identities, not distinct people. Adoption = successful browser-days / eligible browser-days. Account identities and repeat use are not collected in Cloudflare mode.'
            : '* Daily users combine accounts and anonymous browser identities. Adoption = successful user-days / eligible user-days. Repeat = signed-in accounts using the feature on two or more measured days / accounts using it at least once.'}
          {' '}Small samples and late arrivals can skew comparisons.
        </p>
      </section>
      {feature && (
        <section className={styles.card} aria-label={`${feature.label} details`}>
          <div className={styles.cardHeader}>
            <div>
              <h2>{feature.label}</h2>
              <p>Success: {feature.action}.</p>
            </div>
          </div>
          <div className={styles.steps}>
            {(
              [
                ['Eligible / available', feature.exposed],
                ['Attempted', feature.attempted],
                ['Successful', feature.succeeded],
              ] as const
            ).map(([label, value]) => (
              <div key={label}>
                <span>{label}</span>
                <strong>{summary.completeDays ? number(value) : '—'}</strong>
                <small>user-days</small>
              </div>
            ))}
          </div>
          <p className={styles.footnote}>
            These are daily flags, not an ordered funnel or counts of individual actions.
            {['notes', 'favorites', 'playlists', 'music'].includes(feature.key) && summary.completeDays > 0
              ? ` ${number(feature.failed)} user-days included a reported failure; a user-day can include both failure and success.`
              : ' Failure reporting is not available for this feature.'}
          </p>
        </section>
      )}
      <details className={styles.details}>
        <summary>Daily counts and collection coverage</summary>
        <div className={styles.tableScroll}>
          <table>
            <caption>
              Missing days are unknown. Today, rollout day, and collection limits are excluded from averages
              and repeat calculations.
            </caption>
            <thead>
              <tr>
                <th>Date (JST)</th>
                {!browsersOnly && <th>Accounts</th>}
                {browsersOnly && <th>Daily visitors</th>}
                <th>{browsersOnly ? 'Engaged browsers' : 'Anon. browsers'}</th>
                <th>Selected metric</th>
                <th>Batches</th>
                <th>Coverage</th>
              </tr>
            </thead>
            <tbody>
              {summary.days.map((d) => (
                <tr key={d.date}>
                  <th scope="row">{d.date}</th>
                  {!browsersOnly && <td>{number(d.accounts)}</td>}
                  {browsersOnly && <td>{number(d.visitors ?? null)}</td>}
                  <td>{number(d.browsers)}</td>
                  <td>{number(valueOf(d))}</td>
                  <td>{number(d.batches)}</td>
                  <td>
                    {valueOf(d) === null
                      ? 'Unknown'
                      : d.partial
                        ? 'Partial'
                        : d.date === snapshot.today
                          ? 'In progress'
                          : 'Measured'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      <footer className={styles.source}>
        <p>
          Source: first-party product measurements · {snapshot.scope} · started{' '}
          {snapshot.trackingSince ?? 'awaiting activity'} · cached up to 5 minutes.
        </p>
        <p>
          {browsersOnly
            ? 'Daily visitors include visible page visits without feature use. Browser IDs rotate daily. These are estimated browsers, not verified people: multiple devices or cleared storage can count again, and browser automation can appear. No account IDs are sent or stored. Known admin accounts and admin/login routes are excluded.'
            : 'Anonymous IDs rotate daily. Accounts deduplicate across devices; anonymous browsers do not. Signing in can count the same visitor in both groups. Admin accounts are excluded.'}
          {' '}Opt-outs, blockers, unsupported browsers, offline clients, and failed delivery can reduce observed usage.
        </p>
        <p>
          No historical backfill. Music playlists and header search are the currently instrumented surfaces;
          other playlist and search interfaces are not included. Data retained for up to 31 calendar dates;
          cleanup runs on the next collection day.
        </p>
      </footer>
    </div>
  );
}
function Stat({
  label,
  value,
  detail,
  accent = false,
}: {
  label: string;
  value: string;
  detail: string;
  accent?: boolean;
}) {
  return (
    <div className={`${styles.stat} ${accent ? styles.accentStat : ''}`}>
      <p className={styles.statLabel}>{label}</p>
      <p className={styles.statValue}>{value}</p>
      <p className={styles.statDetail}>{detail}</p>
    </div>
  );
}

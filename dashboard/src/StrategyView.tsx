import { usePolling } from './hooks';
import { SourceBanner } from './SourceBanner';

// --- Strategy data shape (mirrors /api/strategy response) ---

interface StrategyData {
  environment: string;
  killSwitch: boolean;
  risk: Record<string, string | number | boolean | null>;
  session: Record<string, string | number | boolean | null>;
  entry: Record<string, string | number | boolean | null>;
  directional: Record<string, unknown>;
  sports: Record<string, Record<string, string | number | boolean | null>>;
  infrastructure: Record<string, string | number | boolean | null>;
}

// --- Formatting helpers ---

function formatValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';

  if (typeof value === 'number') {
    // Time values in ms
    if (key.endsWith('Ms') || key.endsWith('IntervalMs') || key.endsWith('TimeoutMs')) {
      if (value >= 60_000) return `${(value / 60_000).toFixed(0)}m`;
      return `${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}s`;
    }
    // Cents values
    if (key.endsWith('Cents') || key.endsWith('LimitCents') || key.endsWith('PerMarketCents')) {
      return `$${(value / 100).toFixed(2)}`;
    }
    // Progress (0-1 floats)
    if (key === 'minProgress' || key === 'maxProgress') {
      return `${Math.round(value * 100)}%`;
    }
    // Fee rates
    if (key.endsWith('FeeRate')) {
      return `${(value * 100).toFixed(2)}%`;
    }
    // Seconds
    if (key === 'gameEndingSeconds') {
      return `${value}s`;
    }
  }

  return String(value);
}

// camelCase → Title Case with units
function formatLabel(key: string): string {
  // Strip known suffixes for cleaner display
  let label = key
    .replace(/Ms$/, '')
    .replace(/Cents$/, '')
    .replace(/PerMarketCents$/, ' / Market');

  // camelCase → spaced
  label = label.replace(/([a-z])([A-Z])/g, '$1 $2');
  // Capitalize first letter of each word
  label = label.replace(/\b[a-z]/g, c => c.toUpperCase());

  return label;
}

// --- Directional filter rendering ---

function DirectionalSection({ data }: { data: Record<string, unknown> }) {
  const rows: Array<{ label: string; value: string; note?: string }> = [];

  const ps = data.priceStabilization as { snapshots: number; maxConsecutiveDrops: number; maxNetDecline: number } | undefined;
  if (ps) {
    rows.push({ label: 'Price Stabilization', value: `${ps.snapshots} snapshots`, note: `reject ${ps.maxConsecutiveDrops} consecutive drops OR net decline >${ps.maxNetDecline}c` });
  }

  const bm = data.bidMomentum as { snapshots: number; rule: string } | undefined;
  if (bm) {
    rows.push({ label: 'Bid Momentum', value: `${bm.snapshots} snapshots`, note: bm.rule });
  }

  const as = data.askStability as { maxDriftCents: number; window: string } | undefined;
  if (as) {
    rows.push({ label: 'Ask Stability', value: `${as.maxDriftCents}c max drift`, note: `over ${as.window}` });
  }

  const cd = data.crashDetection as { dropThresholdCents: number; lookbackMinutes: number } | undefined;
  if (cd) {
    rows.push({ label: 'Crash Detection', value: `${cd.dropThresholdCents}c / ${cd.lookbackMinutes}min` });
  }

  const dt = data.downtrendFilter as { netDropCents: number; downsRatio: number } | undefined;
  if (dt) {
    rows.push({ label: 'Downtrend Filter', value: `${dt.netDropCents}c + ${dt.downsRatio}x ratio` });
  }

  if (data.crashMinData != null) {
    rows.push({ label: 'Crash Min Data', value: `${data.crashMinData} snapshots`, note: 'before long-term trend check activates' });
  }

  return (
    <Section title="Directional Filters">
      {rows.map(r => <Param key={r.label} label={r.label} value={r.value} note={r.note} />)}
    </Section>
  );
}

// --- Sport rendering ---

function SportSection({ name, params }: { name: string; params: Record<string, string | number | boolean | null> }) {
  const rows: Array<{ label: string; value: string; note?: string }> = [];

  if (params.minProgress != null) {
    const min = Math.round((params.minProgress as number) * 100);
    const max = params.maxProgress != null ? Math.round((params.maxProgress as number) * 100) : null;
    rows.push({
      label: 'Trading Window',
      value: max ? `${min}–${max}%` : `${min}%+`,
      note: params.gameEndingSeconds ? `${params.gameEndingSeconds}s guard blocks final minutes` : undefined,
    });
  }

  if (params.sideFilter && params.sideFilter !== 'both') {
    rows.push({ label: 'Side', value: String(params.sideFilter) });
  }

  if (params.scoreFilter && params.scoreFilter !== 'none') {
    rows.push({ label: 'Score Filter', value: String(params.scoreFilter) });
  }

  if (params.spreadFilter) {
    rows.push({ label: 'Spread Filter', value: String(params.spreadFilter) });
  }

  if (params.minSpreadOverride != null) {
    rows.push({ label: 'Min Spread', value: `${params.minSpreadOverride}%`, note: 'overrides global default' });
  }

  if (params.minEventMarkets != null) {
    rows.push({ label: 'Min Event Markets', value: String(params.minEventMarkets), note: 'small school filter' });
  }

  rows.push({ label: 'Position Size', value: `${params.positionSize} contract${params.positionSize === 1 ? '' : 's'}` });

  if (params.markets) {
    rows.push({ label: 'Markets', value: String(params.markets) });
  }

  if (params.series) {
    rows.push({ label: 'Series', value: String(params.series) });
  }

  return (
    <Section title={name}>
      {rows.map(r => <Param key={r.label} label={r.label} value={r.value} note={r.note} />)}
    </Section>
  );
}

// --- Generic rendering ---

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="strategy-section">
      <h3>{title}</h3>
      <div className="strategy-grid">{children}</div>
    </div>
  );
}

function Param({ label, value, note }: { label: string; value: string | number; note?: string }) {
  return (
    <div className="strategy-param">
      <span className="param-label">{label}</span>
      <span className="param-value">{value}</span>
      {note && <span className="param-note">{note}</span>}
    </div>
  );
}

function GenericSection({ title, data, skip }: { title: string; data: Record<string, unknown>; skip?: Set<string> }) {
  const entries = Object.entries(data).filter(([k]) => !skip?.has(k));
  return (
    <Section title={title}>
      {entries.map(([k, v]) => {
        if (typeof v === 'object' && v !== null) return null;
        return <Param key={k} label={formatLabel(k)} value={formatValue(k, v)} />;
      })}
    </Section>
  );
}

// --- Main component ---

export function StrategyView() {
  const { data, error, meta } = usePolling<StrategyData>('/api/strategy', 600_000); // 10 min

  if (error) {
    return <div className="offline-banner"><h2>Cannot load strategy</h2><p className="error-detail">{String(error)}</p></div>;
  }
  if (!data) {
    return <div className="loading">Loading strategy...</div>;
  }

  return (
    <div className="strategy-view">
      <SourceBanner meta={meta} />
      <div className="strategy-env">
        {data.environment.toUpperCase()}
        {data.killSwitch && <span className="kill-badge">KILLED</span>}
      </div>

      <GenericSection title="Risk Limits" data={data.risk} />
      <GenericSection title="Market Sessions" data={data.session} />
      <GenericSection title="Entry Filters" data={data.entry} />

      <DirectionalSection data={data.directional} />

      {Object.entries(data.sports).map(([name, params]) => (
        <SportSection key={name} name={name} params={params} />
      ))}

      <GenericSection title="Infrastructure" data={data.infrastructure} />
    </div>
  );
}

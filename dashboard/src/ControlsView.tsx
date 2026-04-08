import { usePolling } from './hooks';
import { SourceBanner } from './SourceBanner';

interface ConfigData {
  risk: {
    killSwitch: boolean;
    maxActiveSessions: number;
    dailyLossLimitCents: number;
    positionSize: number;
    maxContractsPerMarket: number;
    maxCapitalPerMarketCents: number;
    maxCapitalDeployed: number;
  };
  timing: {
    sessionRepriceIntervalMs: number;
    sessionEntryFloorCents: number;
    sessionSubstantialDepth: number;
  };
  environment: string;
}

function cents(v: number): string {
  return `$${(v / 100).toFixed(2)}`;
}

function ms(v: number): string {
  if (v >= 60_000) return `${(v / 60_000).toFixed(0)}m`;
  return `${(v / 1000).toFixed(0)}s`;
}

export function ControlsView() {
  const { data, error, meta } = usePolling<ConfigData>('/api/config', 5_000);

  if (error) {
    return <div className="offline-banner"><h2>Cannot load config</h2><p className="error-detail">{String(error)}</p></div>;
  }
  if (!data) {
    return <div className="loading">Loading...</div>;
  }

  const { risk: r, timing: t } = data;

  return (
    <div className="controls-view">
      <SourceBanner meta={meta} />
      <div className="controls-header">
        <span className="controls-env">{data.environment.toUpperCase()}</span>
        {r.killSwitch && <span className="kill-badge">KILLED</span>}
      </div>

      <h3 className="controls-section-title">Risk Limits (read-only)</h3>
      <div className="quick-settings">
        <div className="quick-setting">
          <span className="quick-label">Max Active Sessions</span>
          <span className="quick-value">{r.maxActiveSessions}</span>
        </div>
        <div className="quick-setting">
          <span className="quick-label">Position Size</span>
          <span className="quick-value">{r.positionSize} contracts</span>
        </div>
        <div className="quick-setting">
          <span className="quick-label">Daily Loss Limit</span>
          <span className="quick-value">{cents(r.dailyLossLimitCents)}</span>
        </div>
        <div className="quick-setting">
          <span className="quick-label">Max Capital Deployed</span>
          <span className="quick-value">{cents(r.maxCapitalDeployed)}</span>
        </div>
      </div>

      <h3 className="controls-section-title">Market Session Limits (read-only)</h3>
      <div className="quick-settings">
        <div className="quick-setting">
          <span className="quick-label">Max Contracts / Market</span>
          <span className="quick-value">{r.maxContractsPerMarket}</span>
        </div>
        <div className="quick-setting">
          <span className="quick-label">Max Capital / Market</span>
          <span className="quick-value">{cents(r.maxCapitalPerMarketCents)}</span>
        </div>
        <div className="quick-setting">
          <span className="quick-label">Exit Floor</span>
          <span className="quick-value">+{t.sessionEntryFloorCents}c</span>
        </div>
        <div className="quick-setting">
          <span className="quick-label">Reprice Interval</span>
          <span className="quick-value">{ms(t.sessionRepriceIntervalMs)}</span>
        </div>
        <div className="quick-setting">
          <span className="quick-label">Substantial Ask Depth</span>
          <span className="quick-value">{t.sessionSubstantialDepth}</span>
        </div>
      </div>

      <div className="controls-note">
        Config is read-only in V5. Edit <code>config.ts</code> and restart the bot.
      </div>
    </div>
  );
}

import type { PollingMeta } from './hooks';

function getBannerCopy(meta: PollingMeta): { title: string; detail: string; tone: 'neutral' | 'warn' } {
  switch (meta.source) {
    case 'cache':
      return {
        title: 'Cached Snapshot',
        detail: meta.note ?? 'The bot is offline. Showing the last cached API snapshot.',
        tone: 'warn',
      };
    case 'disk':
      return {
        title: 'Disk History',
        detail: meta.note ?? 'Showing historical data loaded from session files on disk.',
        tone: 'neutral',
      };
    case 'direct':
      return {
        title: 'Direct Source',
        detail: meta.note ?? 'Showing data fetched directly from an external source.',
        tone: 'neutral',
      };
    case 'offline':
      return {
        title: 'Offline',
        detail: meta.note ?? 'Live data is unavailable right now.',
        tone: 'warn',
      };
    default:
      return {
        title: '',
        detail: '',
        tone: 'neutral',
      };
  }
}

export function SourceBanner({ meta }: { meta: PollingMeta | null }) {
  if (!meta || meta.source === 'live') return null;
  const copy = getBannerCopy(meta);
  if (!copy.title) return null;

  return (
    <div className={`source-banner source-banner-${copy.tone}`}>
      <div className="source-banner-title">{copy.title}</div>
      <div className="source-banner-detail">{copy.detail}</div>
      {meta.checkedAt && (
        <div className="source-banner-time">
          Refreshed {new Date(meta.checkedAt).toLocaleString('en-US', {
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          })}
        </div>
      )}
    </div>
  );
}

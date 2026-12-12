import { formatDuration } from '@/lib/format';

/** One-line description of a node's configuration shown on the canvas card. */
export function nodeSummary(type: string, config: Record<string, unknown>): string {
  switch (type) {
    case 'http_request': {
      const url = typeof config.url === 'string' ? config.url : '';
      let target = url;
      try {
        target = url.includes('{{') ? url : new URL(url).host + new URL(url).pathname;
      } catch {
        /* keep raw text */
      }
      return `${String(config.method ?? 'GET')} ${target}`.trim();
    }
    case 'schedule_trigger':
      return `${String(config.cron ?? '')} · ${String(config.timezone ?? '')}`;
    case 'delay':
      return `Wait ${formatDuration(Number(config.durationMs ?? 0))}`;
    case 'log':
      return String(config.message ?? '');
    case 'email_notification': {
      const to = Array.isArray(config.to) ? config.to.length : 0;
      return `${to} recipient${to === 1 ? '' : 's'} · ${String(config.subject ?? '')}`;
    }
    case 'condition':
      return 'Routes to true or false';
    case 'transform':
      return 'Builds a JSON value';
    case 'merge':
      return 'Waits for all branches';
    case 'webhook_trigger':
      return 'Signed HTTP request';
    case 'manual_trigger':
      return 'Run from the UI or API';
    default:
      return type;
  }
}

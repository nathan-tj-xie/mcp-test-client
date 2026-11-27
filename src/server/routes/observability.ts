import type { ObservabilityBus } from '../../observability/bus.js';
import {
  OBSERVABILITY_EVENT_TYPES,
  type ObservabilityEventType,
} from '../../observability/types.js';
import { sendJson } from '../httpUtils.js';
import type { Router } from '../router.js';

const ALLOWED_TYPES = new Set<string>(OBSERVABILITY_EVENT_TYPES);

function parseTypesParam(raw: string | null): ObservabilityEventType[] | undefined {
  if (!raw) return undefined;
  const parsed = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item): item is ObservabilityEventType => ALLOWED_TYPES.has(item));
  return parsed.length > 0 ? parsed : undefined;
}

function writeSseFrame(
  res: import('node:http').ServerResponse,
  eventName: string,
  data: unknown,
  id?: string,
): void {
  if (res.writableEnded || res.destroyed) return;
  let frame = `event: ${eventName}\n`;
  if (id !== undefined) {
    frame += `id: ${id}\n`;
  }
  frame += `data: ${JSON.stringify(data)}\n\n`;
  res.write(frame);
}

export function registerObservabilityRoutes(
  router: Router,
  observability: ObservabilityBus,
  now: () => number,
  registerCloseHook: (hook: () => void) => () => void,
): void {
  router.get('/api/events/history', ({ res, url }) => {
    const types = parseTypesParam(url.searchParams.get('type'));
    const correlationId = url.searchParams.get('correlationId') ?? undefined;
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;

    const events = observability.list({
      types,
      correlationId,
      limit: Number.isFinite(limit) && (limit ?? 0) > 0 ? limit : undefined,
    });

    sendJson(res, 200, {
      events,
      total: events.length,
      maxEvents: observability.getMaxEvents(),
    });
  });

  router.delete('/api/events', ({ res }) => {
    observability.clear();
    sendJson(res, 200, {
      cleared: true,
      timestamp: new Date(now()).toISOString(),
    });
  });

  router.get('/api/events', ({ req, res, url }) => {
    const types = parseTypesParam(url.searchParams.get('type'));
    const typeFilter = types ? new Set(types) : null;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // 发送当前历史事件快照，确保前端重连不遗漏已有时间线
    writeSseFrame(res, 'snapshot', {
      events: observability.list({ types }),
    });

    const unsubscribe = observability.subscribe((message) => {
      if (message.kind === 'cleared') {
        writeSseFrame(res, 'cleared', { timestamp: message.timestamp });
        return;
      }
      if (typeFilter && !typeFilter.has(message.event.type)) {
        return;
      }
      writeSseFrame(
        res,
        'observability',
        message.event,
        String(message.event.seq),
      );
    });

    const keepAliveTimer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
    }, 20_000);
    keepAliveTimer.unref();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAliveTimer);
      unsubscribe();
      unregisterCloseHook();
      if (!res.writableEnded) {
        res.end();
      }
    };

    const unregisterCloseHook = registerCloseHook(cleanup);
    req.once('close', cleanup);
    res.once('close', cleanup);
  });
}

import type { Router } from '../router.js';
import { sendJson } from '../httpUtils.js';

export function registerHealthRoutes(router: Router, now: () => number): void {
  router.get('/api/health', ({ res }) => {
    sendJson(res, 200, {
      ok: true,
      status: 'ok',
      timestamp: new Date(now()).toISOString(),
    });
  });
}

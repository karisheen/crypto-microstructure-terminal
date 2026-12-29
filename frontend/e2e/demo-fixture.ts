import { expect, test as base } from '@playwright/test';
import type { Frame } from '../src/api';
import { fixtureHttp } from './fixture-http';
import { drainRoutes, trackedRoute } from './route-lifecycle';

// Real paused offline demo; guard browser traffic and retire only sessions owned by this document.
type Creation = { frame: Frame } | { error: unknown };
export const test = base.extend<{ createdDemo: () => Promise<Frame> }>({
  createdDemo: async ({ page, baseURL, request }, use) => {
    const created: Promise<Creation>[] = [];
    const blocked: string[] = [];
    const errors: unknown[] = [];
    try {
      const origin = new URL(baseURL!).origin;
      await trackedRoute(page, '**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) {
          blocked.push(url.href);
          await route.abort('blockedbyclient');
        } else await route.continue();
      });
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/v1/sessions' && request.method() === 'POST') {
          created.push((async (): Promise<Creation> => {
            try {
              const response = await request.response();
              if (response?.status() !== 201) throw new Error(`Session creation: ${response?.status() ?? 'no response'}`);
              const frame = await response.json() as Frame;
              expect(frame.session_id).toMatch(/^[0-9a-f]{32}$/);
              return { frame };
            } catch (error) { return { error }; }
          })());
        }
      });
      await use(async () => {
        const pending = created.at(-1);
        if (!pending) throw new Error('No demo session creation was observed');
        const creation = await pending;
        if ('error' in creation) throw creation.error;
        return creation.frame;
      });
    } catch (error) {
      errors.push(error);
    } finally {
      for (const creation of created) await creation;
      try { await drainRoutes(page); } catch (error) { errors.push(error); }
      try { await page.close(); } catch (error) { errors.push(error); }
      const owned = new Set<string>();
      for (const creation of created) {
        const result = await creation;
        if ('error' in result) errors.push(result.error);
        else owned.add(result.frame.session_id);
      }
      for (const id of owned) {
        try {
          const response = await request.delete(`/api/v1/sessions/${id}`, fixtureHttp);
          try {
            expect(response.ok() || response.status() === 404).toBe(true);
          } finally {
            await response.dispose();
          }
        } catch (error) { errors.push(error); }
      }
      try { expect(blocked).toEqual([]); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, `Demo fixture: ${errors.map(String).join('; ')}`);
  },
});

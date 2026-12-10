import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './worker.js';

const APP = 'https://fiveteeboxgithub.github.io';
const call = (path, origin = APP, env = {}) => worker.fetch(new Request(`https://relais.workers.dev${path}`, { headers: origin ? { Origin: origin } : {} }), env);

describe('relais des recettes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it("répond au test, seulement pour l'application", async () => {
    const ok = await call('/');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe(APP);
    expect((await ok.json()).ok).toBe(true);
    expect((await call('/', 'https://autre-site.fr')).status).toBe(403);
    expect((await call('/', 'http://localhost:5173')).status).toBe(200);
  });

  it('refuse les sites hors de la liste', async () => {
    const res = await call(`/?url=${encodeURIComponent('https://exemple.com/page')}`);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('site');
    const extra = await call(`/?url=${encodeURIComponent('ftp://www.marmiton.org/x')}`);
    expect(extra.status).toBe(403);
  });

  it('renvoie les blocs JSON-LD et le titre de la page', async () => {
    const html = `<html><head><title>Gratin</title><meta property="og:title" content="Gratin dauphinois"><script type="application/ld+json">{"@type":"Recipe","name":"Gratin"}</script><script type=application/ld+json>{"@type":"Organization"}</script></head></html>`;
    const fetchMock = vi.fn(async () => {
      const res = new Response(html, { status: 200 });
      Object.defineProperty(res, 'url', { value: 'https://www.marmiton.org/recettes/r.aspx' });
      return res;
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await call(`/?url=${encodeURIComponent('https://www.marmiton.org/recettes/r.aspx')}`);
    const body = await res.json();
    expect(body.title).toBe('Gratin dauphinois');
    expect(body.jsonld).toEqual(['{"@type":"Recipe","name":"Gratin"}', '{"@type":"Organization"}']);
    expect(fetchMock.mock.calls[0][1].headers['Accept-Language']).toMatch(/^fr/);
  });

  it("signale le refus d'un site", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('non', { status: 403 })));
    const res = await call(`/?url=${encodeURIComponent('https://www.750g.com/r.htm')}`);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: 'status', status: 403 });
  });

  it('accepte des sites en plus via EXTRA_SITES', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html></html>', { status: 200 })));
    const res = await call(`/?url=${encodeURIComponent('https://blog.exemple.fr/r')}`, APP, { EXTRA_SITES: 'exemple.fr' });
    expect(res.status).toBe(200);
  });
});

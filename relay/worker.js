/**
 * Relais MyMeals (Cloudflare Worker) : va chercher une page de recette et renvoie seulement ses données
 * structurées (schema.org, balises <script type="application/ld+json">), que l'application range ensuite
 * en ingrédients et étapes. Le navigateur ne peut pas lire lui-même une page d'un autre site.
 *
 *   GET /?url=https://www.marmiton.org/recettes/...  →  { url, title, jsonld: ["…", …] }
 *   GET /                                            →  { ok: true, sites: [...] }  (test du relais)
 *
 * Seuls les sites de recettes de la liste sont acceptés, et seulement depuis l'application : le relais ne
 * peut pas servir à autre chose. Variables facultatives (Settings → Variables du Worker) :
 *   ALLOWED_ORIGINS : adresses de l'application, séparées par des virgules ;
 *   EXTRA_SITES     : sites de recettes en plus, séparés par des virgules (« exemple.fr »).
 */

const DEFAULT_ORIGINS = 'https://fiveteeboxgithub.github.io';

const SITES = [
  'marmiton.org',
  '750g.com',
  'cuisineaz.com',
  'journaldesfemmes.fr',
  'cuisineactuelle.fr',
  'femmeactuelle.fr',
  'ricardocuisine.com',
  'chefsimon.com',
  'ptitchef.com',
  'hervecuisine.com',
  'jow.fr',
  'cuisine-et-mets.com',
  'meilleurduchef.com',
  'atelierdeschefs.fr',
  'elle.fr',
  'lesfoodies.com',
  'cuisineland.fr',
  'papillesetpupilles.fr',
  'odelices.ouest-france.fr',
  'recettes.de',
];

const MAX_HTML = 4_000_000;

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const origins = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(',').map((o) => o.trim()).filter(Boolean);
    const allowed = origins.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const cors = {
      'Access-Control-Allow-Origin': allowed ? origin : 'null',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      Vary: 'Origin',
    };
    const reply = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });

    if (request.method === 'OPTIONS') return new Response(null, { status: allowed ? 204 : 403, headers: cors });
    if (!allowed) return reply({ error: "Ce relais ne répond qu'à l'application MyMeals." }, 403);
    if (request.method !== 'GET') return reply({ error: 'Méthode non acceptée.' }, 405);

    const sites = [...SITES, ...(env.EXTRA_SITES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)];
    const target = new URL(request.url).searchParams.get('url');
    if (!target) return reply({ ok: true, sites });

    let url;
    try {
      url = new URL(target);
    } catch {
      return reply({ error: 'Adresse illisible.' }, 400);
    }
    const isAllowed = (u) => {
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      return sites.some((site) => host === site || host.endsWith(`.${site}`));
    };
    if (!isAllowed(url)) return reply({ error: `Site non pris en charge : ${url.hostname}.`, code: 'site' }, 403);

    let page;
    try {
      page = await fetch(url.toString(), {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.5',
        },
        redirect: 'follow',
        cf: { cacheTtl: 86400, cacheEverything: true },
      });
    } catch {
      return reply({ error: 'Le site de recettes ne répond pas.', code: 'fetch' }, 502);
    }
    if (!isAllowed(new URL(page.url || url.toString()))) return reply({ error: 'Le site a redirigé ailleurs.', code: 'site' }, 403);
    if (!page.ok) return reply({ error: `Le site a répondu ${page.status}.`, code: 'status', status: page.status }, 502);

    const html = (await page.text()).slice(0, MAX_HTML);
    const jsonld = [];
    const scripts = /<script[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
    for (let m = scripts.exec(html); m; m = scripts.exec(html)) jsonld.push(m[1].trim());
    const title =
      (html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i) || [])[1] ||
      (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] ||
      '';
    return reply({ url: page.url || url.toString(), title: title.trim(), jsonld });
  },
};

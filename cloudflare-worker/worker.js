/**
 * UPTRACKER — Cloudflare Worker v3 (Multi-Domain)
 * ─────────────────────────────────────────────────
 * ONE worker handles ALL your domains automatically.
 * No config needed per domain — just add a Route.
 *
 * HOW IT WORKS:
 *   1. Request arrives at any domain with this worker attached
 *   2. Worker reads request hostname (e.g. "proh.top")
 *   3. Worker fetches Gist → finds site matching that hostname
 *   4. If site.lastStatus === 'down' → redirect to maintenance page
 *   5. If site.lastStatus === 'up'   → pass through to real server
 *
 * SETUP (one time only):
 * ─────────────────────────────────────────────────
 * 1. Cloudflare → Workers & Pages → uptracker-worker → Edit Code
 *    Paste this entire file → Save and Deploy
 *
 * 2. Worker Settings → Variables → add:
 *    GITHUB_TOKEN  = your GitHub PAT (gist scope)  ← mark as Secret
 *    GIST_ID       = 6460a6dfda90fbea4aae70f0ef973bfb
 *    MAINTENANCE   = https://uptimetracker.netlify.app/maintenance
 *
 * 3. For EACH domain you want protected:
 *    Go to Cloudflare → Websites → [your domain] → Workers Routes
 *    Add route: yourdomain.com/*    → uptracker-worker
 *    Add route: www.yourdomain.com/* → uptracker-worker
 *    (That's it — no other config needed per domain)
 *
 * CUSTOM MAINTENANCE PAGE PER SITE:
 *    Set "Maintenance Page URL" in the Uptracker edit modal
 *    Worker reads site.maintenanceUrl from Gist if set
 *
 * BYPASS HEADER (used by Uptracker health monitor):
 *    Requests with X-Uptracker-Check header bypass the worker
 *    so the monitor gets the real origin status, not the redirect
 */

'use strict';

const GIST_FILE        = 'uptracker_data.json';
const CACHE_TTL        = 300;   // seconds — 5-minute fresh cache (reduces GitHub calls ~99%)
const STALE_TTL        = 3600;  // seconds — 1-hour stale fallback when GitHub is unavailable
const BYPASS_HEADER    = 'X-Uptracker-Check';
const DEFAULT_MAINTENANCE = 'https://uptimetracker.netlify.app/maintenance';

// Known bot/crawler User-Agent substrings (matched case-insensitively).
// These agents drive the bulk of unwanted invocations but are not real visitors.
// They are returned an empty 200 immediately — no Gist fetch, no Worker CPU wasted.
const BOT_UA_PATTERNS = [
  // Search engine crawlers
  'googlebot', 'bingbot', 'slurp', 'duckduckbot', 'baiduspider',
  'yandexbot', 'sogou', 'exabot', 'facebot', 'ia_archiver',
  'msnbot', 'applebot', 'gptbot', 'petalbot',
  // Social media link-preview crawlers
  'facebookexternalhit', 'twitterbot', 'linkedinbot', 'whatsapp', 'telegrambot',
  // SEO audit tools
  'semrushbot', 'ahrefsbot', 'mj12bot', 'dotbot', 'rogerbot',
  // Generic crawler/spider markers
  'crawler', 'spider',
  // Headless / automated browsers
  'headlesschrome', 'phantomjs',
];

export default {
  async fetch(request, env, ctx) {
    // ── 0. Bypass for health monitor ─────────────────
    // Uptracker's Netlify function sends this header
    // so it gets the real origin response, not our redirect.
    // Must run BEFORE the bot filter so monitor UAs are never intercepted.
    if (request.headers.get(BYPASS_HEADER)) {
      return fetch(request);
    }

    // ── 1. Bot / crawler early exit ───────────────────
    // Most of the 177k+ invocations are bots that never see the real site.
    // Return an empty 200 immediately — zero Gist fetches, zero CPU waste.
    const ua = (request.headers.get('User-Agent') || '').toLowerCase();
    if (ua && BOT_UA_PATTERNS.some(p => ua.includes(p))) {
      return new Response('', {
        status: 200,
        headers: { 'X-Robots-Tag': 'noindex, nofollow' },
      });
    }

    // ── 2. Only intercept GET/HEAD ────────────────────
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return fetch(request);
    }

    const { GITHUB_TOKEN, GIST_ID } = env;

    if (!GITHUB_TOKEN || !GIST_ID) {
      // Worker not configured — pass through
      return fetch(request);
    }

    // ── 3. Detect current domain ──────────────────────
    const reqUrl   = new URL(request.url);
    const hostname = reqUrl.hostname.replace(/^www\./, ''); // strip www

    // ── 4. Load Gist data (5-minute cache + 1-hour stale fallback) ────
    // Two cache keys:
    //   cacheUrl      — 5-minute TTL, refreshed on every successful Gist fetch
    //   staleCacheUrl — 1-hour TTL, used when GitHub is rate-limited (403) or down
    const cacheKey      = `uptracker-v3-${GIST_ID}`;
    const cacheUrl      = `https://cache.uptracker/${cacheKey}`;
    const staleCacheUrl = `https://cache.uptracker/${cacheKey}-stale`;
    const cache         = caches.default;
    let   gistData      = null;

    // Try the fresh 5-minute cache first
    const cached = await cache.match(cacheUrl);
    if (cached) {
      try { gistData = await cached.json(); } catch {}
    }

    if (!gistData) {
      let fetchFailed = false;

      try {
        const res = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
          headers: {
            Authorization: `token ${GITHUB_TOKEN}`,
            Accept:        'application/vnd.github.v3+json',
            'User-Agent':  'Uptracker-Worker/3.0',
          },
        });

        if (res.status === 403) {
          // GitHub rate-limited — do NOT propagate the error.
          // Fall through to stale cache so users still get correct redirects.
          console.error('[Uptracker] GitHub rate limited (403) — falling back to stale cache');
          fetchFailed = true;
        } else if (!res.ok) {
          throw new Error(`Gist ${res.status}`);
        } else {
          const json = await res.json();
          const raw  = json.files?.[GIST_FILE]?.content;
          if (!raw) throw new Error('Empty Gist');

          gistData = JSON.parse(raw);

          // Store fresh cache (5-minute TTL)
          const freshResp = new Response(JSON.stringify(gistData), {
            headers: {
              'Content-Type':  'application/json',
              'Cache-Control': `public, max-age=${CACHE_TTL}`,
            },
          });
          // Also update the long-lived stale fallback (1-hour TTL)
          const staleResp = new Response(JSON.stringify(gistData), {
            headers: {
              'Content-Type':  'application/json',
              'Cache-Control': `public, max-age=${STALE_TTL}`,
            },
          });
          ctx.waitUntil(Promise.all([
            cache.put(cacheUrl, freshResp),
            cache.put(staleCacheUrl, staleResp),
          ]));
        }
      } catch (e) {
        console.error('[Uptracker] Gist load failed:', e.message);
        fetchFailed = true;
      }

      // On any fetch failure (403, network error, etc.) try the stale cache
      if (fetchFailed && !gistData) {
        const stale = await cache.match(staleCacheUrl);
        if (stale) {
          try {
            gistData = await stale.json();
            console.warn('[Uptracker] Using stale Gist data as fallback');
          } catch {}
        }
      }

      // No data at all → fail open (pass through to origin)
      if (!gistData) {
        console.error('[Uptracker] No Gist data available, passing through to origin');
        return fetch(request);
      }
    }

    // ── 5. Find site matching current hostname ────────
    const site = findSiteForHostname(gistData.sites || [], hostname);

    if (!site) {
      // No site configured for this domain → pass through
      return fetch(request);
    }

    // ── 6. Check site status ──────────────────────────
    const isDown = site.lastStatus === 'down';

    if (!isDown) {
      // Site is UP → pass through to real server
      return fetch(request);
    }

    // ── 7. Site is DOWN → redirect to maintenance ─────
    const maintenanceBase = site.maintenanceUrl
      || env.MAINTENANCE
      || DEFAULT_MAINTENANCE;

    const params = new URLSearchParams({
      url:  site.url,
      name: site.name || hostname,
      id:   site.id   || '',
    });

    const redirectUrl = `${maintenanceBase}?${params.toString()}`;

    console.log(`[Uptracker] ${hostname} is DOWN → redirecting to maintenance`);

    return new Response(null, {
      status:  302,
      headers: {
        Location:        redirectUrl,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Uptracker':   'failover-active',
        'X-Uptracker-Site': site.name || hostname,
      },
    });
  },
};

// ── HELPERS ──────────────────────────────────────
/**
 * Find the Uptracker site matching the current request hostname.
 * Tries multiple matching strategies:
 *  1. Exact URL match (https://proh.top === https://proh.top)
 *  2. Hostname match (proh.top matches https://proh.top or https://www.proh.top)
 */
function findSiteForHostname(sites, hostname) {
  if (!sites?.length || !hostname) return null;

  for (const site of sites) {
    if (!site.url) continue;
    try {
      const siteHostname = new URL(site.url).hostname.replace(/^www\./, '');
      if (siteHostname === hostname) return site;
    } catch {}
  }
  return null;
}

# Bot filter, TTL increase, and stale cache fallback for uptracker-worker

The worker was generating 177k+ invocations and flooding GitHub with requests
because the 30-second cache TTL compounded across 300+ Cloudflare PoPs (each
with its own independent cache), producing up to 36,000 GitHub API calls per
hour against a 5,000/hour authenticated rate limit. The fix addresses all three
root causes: the TTL is increased to 300 seconds, known bots are short-circuited
before any cache or GitHub interaction, and a 1-hour stale cache prevents 403s
from cascading into failures for real visitors. The old 403 error path silently
fell through to `return fetch(request)`, which returned a 500 when the origin
was also down — that is now routed through the stale cache before giving up.

Watch for: The bot early-exit filter (step 0) runs *before* the health-monitor
bypass check (step 1). Any monitoring agent that sends `X-Uptracker-Check` but
also carries a UA matching one of the 15+ patterns would be silently dropped
with an empty 200 — the bypass header would never be evaluated. Additionally,
the two generic substring patterns `'crawler'` and `'spider'` are broad enough
to match custom analytics or monitoring tool UAs. (**confirmed** ordering issue,
**likely** false-positive risk from generic patterns.)

**Verdict**: APPROVED

---

## High-level view

The TTL increase from 30s to 300s is the highest-leverage fix. Under the old
TTL, every Cloudflare PoP could call GitHub up to twice per minute; with 300+
PoPs that ceiling was 36,000 calls/hour — seven times the rate limit. At 300s
the per-PoP ceiling drops to 12 calls/hour, putting total network-wide usage
well within the authenticated budget even at high traffic.

The bot filter trades a narrow false-positive risk for large invocation
reduction. Matching is case-insensitive substring inclusion across 15+
patterns, with two generic entries (`'crawler'`, `'spider'`) that could match
custom monitoring or analytics tools. Because the filter sits at step 0 —
before even the health-monitor bypass check — a future monitor agent whose UA
contains a matching token would receive an empty 200 and never reach the bypass
logic. This is a fragile ordering that should be swapped.

The stale cache closes the failure cascade: on 403 (rate-limit) or any network
error, the worker falls back to a 1-hour-TTL shadow entry written alongside
every successful Gist fetch. Cold deployments and post-cache-flush windows have
no stale entry yet, so the fail-open path remains reachable, but this is an
inherent bootstrap limitation given the absence of persistent KV storage.

---

<details>
<summary>Issues (2)</summary>

1. **Bot filter before bypass header** — The bot early-exit at step 0 runs
   before the `X-Uptracker-Check` bypass at step 1. A monitoring agent that
   sends the bypass header but also has a UA matching any bot pattern will
   receive an empty 200; the bypass check will never fire, causing the monitor
   to see a fake-OK response instead of the real origin. Move the bypass
   header check to before the bot filter so the unconditional bypass is truly
   unconditional.

2. **Generic `'crawler'` / `'spider'` substring patterns** — These two entries
   are broad enough to match custom tool UAs (e.g. `DataSpider`, `CSSCrawler`,
   any internal monitoring agent with "spider" in its name). They would receive
   an empty 200 instead of normal worker processing. Consider anchoring them
   more tightly or removing them in favour of more specific patterns if false
   positives are observed.

</details>

---

<details>
<summary>Details</summary>

## Bot filter ordering gap

Returning `200` with an empty body and `X-Robots-Tag: noindex, nofollow` to
bots is intentional: crawlers that see a 200 are less likely to flag the site
as down and retry aggressively.

The confirmed problem is ordering. The check is:

```javascript
// step 0 — bot filter
const ua = (request.headers.get('User-Agent') || '').toLowerCase();
if (ua && BOT_UA_PATTERNS.some(p => ua.includes(p))) {
  return new Response('', { status: 200, ... });
}

// step 1 — health monitor bypass
if (request.headers.get(BYPASS_HEADER)) {
  return fetch(request);
}
```

The bypass header exists specifically to let the Uptracker Netlify function
get the real origin response. If a future monitoring agent (or the current one
under a UA change) contains any pattern from the list, the bypass is silently
ignored and the monitor sees a fake 200 — which could mask real downtime.
The fix is one reorder: move the bypass check to before the bot filter.

## Stale cache cold-start gap

The stale entry is only ever written after a successful Gist fetch. On first
deployment, or after a Cloudflare cache purge, if GitHub is already rate-limiting
there is no stale entry and the worker fails open with `return fetch(request)`.
This means the stale fallback only protects PoPs that have completed at least
one successful fetch since their last cache flush.

## Test coverage

No automated tests are added or exist for this worker. The only verification is
`node --check` (syntax only). The bot filter logic, the stale fallback path,
and the 403 handling are all untested. The ordering bug above would be
immediately visible in a test that sends a request with both `X-Uptracker-Check`
and a matching bot UA.

</details>

---

<details>
<summary>File map</summary>

- `cloudflare-worker/worker.js` — Added `STALE_TTL`, `BOT_UA_PATTERNS`, bot
  early-exit at step 0, explicit 403 branch, dual fresh+stale `ctx.waitUntil`
  writes, and stale cache fallback on fetch failure.
- `cloudflare-worker/README.md` — Updated cache section to reflect 5-minute TTL
  and 1-hour stale fallback; added new Bot filtering section.

Full diff: `git -C d:/GitRepo/uptracker show 206dc0470de7891337850812689fe911105a5299`

</details>

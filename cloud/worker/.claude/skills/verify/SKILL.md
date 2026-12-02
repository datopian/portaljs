---
name: verify
description: Run the Arc router worker locally against local R2 and drive it with curl.
---

# Verify the Arc router (cloud/worker)

Recipe that worked (2026-12-02):

1. `npm ci --cache "$TMPDIR/npm-cache"`. The Claude sandbox can't write `~/.npm`.
2. Seed local R2. Always pass `--local`, or Wrangler writes to the real bucket:
   `npx wrangler r2 object put portaljs-arc-staging/sites/<slug>/<file> --file <path> --local --persist-to <dir>`
3. Start the router as ONE tenant:
   `npx wrangler dev --local --port 8799 --ip 127.0.0.1 --local-upstream <slug>.staging.arc.portaljs.com --persist-to <dir>`
4. Drive it with `curl -si -A '<user agent>' http://127.0.0.1:8799/<path>`.

## Gotchas

- **wrangler dev ignores the request's Host header.** It takes the host from the route
  `*.staging.arc.portaljs.com`, so the router sees the reserved label `staging` and every
  request returns "No portal at this address". Use `--local-upstream <slug>.…` and restart
  it to test another slug.
- **The Claude sandbox blocks local listen and connect** (`EPERM`). Run wrangler and curl
  outside the sandbox, or set `sandbox.network.allowLocalBinding: true`.
- Set `WRANGLER_SEND_METRICS=false` so wrangler doesn't try to send telemetry.
- **`request.cf` is mocked locally.** You can't exercise `verifiedBotCategory` or bot
  score here, so they're covered by unit tests only.
- **R2 rejects keys over 1,024 bytes** ("object name is not valid"), and the router
  returns 500 for such URLs. To exercise long-path behaviour, keep paths under about 1,000
  characters.
- Site config (`_headers`, `_arc.json`) is cached per isolate for 30 s. After re-putting a
  file, poll with `curl -sf --retry 30 --retry-delay 2 --retry-all-errors`.

## Flows worth driving

- Browser versus crawler user agents (GPTBot, Googlebot, ClaudeBot) on a site with
  `_arc.json` `{"blockCrawlers": true}`.
- `robots.txt` stays readable to crawlers.
- `/_headers`, `/_arc.json` and `%5F`-encoded variants all return 404.
- A site without `_arc.json` serves crawlers normally.

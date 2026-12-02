// Per-site response config for the Arc router, read from files in the site's own
// static export (so no DB on the hot path, and a redeploy is the only way to change it):
//
//   sites/<slug>/_headers   Cloudflare Pages `_headers` format, allow-listed headers only.
//   sites/<slug>/_arc.json  Arc site flags, e.g. { "blockCrawlers": true }.
//
// Neither file is ever served to visitors.

export const CONFIG_FILES = new Set(['/_headers', '/_arc.json'])

// Headers a site may set or override. Anything else in `_headers` is ignored, so a site
// can't set cookies, redirect via Location, or interfere with platform behaviour.
export const ALLOWED_HEADERS = new Set([
  'x-robots-tag',
  'tdm-reservation',
  'tdm-policy',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'x-content-type-options',
  'referrer-policy',
  'permissions-policy',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'access-control-allow-origin',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'access-control-max-age',
  'cache-control',
  'content-type',
  'content-language',
  'content-disposition',
  'link',
])

// Same limits as Cloudflare Pages.
const MAX_RULES = 100
const MAX_LINE = 2000
const MAX_PATH = 2048

export type PathMatcher = (pathname: string) => boolean

export interface HeaderRule {
  matches: PathMatcher
  headers: [string, string][]
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const PLACEHOLDER = /^:[A-Za-z][A-Za-z0-9_]*$/

// A whole pattern segment `:name` matches any one non-empty path segment.
function segmentMatches(pattern: string, segment: string): boolean {
  return PLACEHOLDER.test(pattern) ? segment !== '' : pattern === segment
}

// Compile a `_headers` path pattern into a linear-time matcher (no RegExp, so a
// tenant-authored pattern can't trigger catastrophic backtracking).
//   `*`      splat: matches any characters, including `/`. At most one per pattern, as on
//            Cloudflare Pages; patterns with more are rejected (null).
//   `:name`  placeholder: matches exactly one path segment (whole segments only).
export function compilePattern(pattern: string): PathMatcher | null {
  const p = pattern.replace(/\*+/g, '*')
  const star = p.indexOf('*')
  if (star === -1) {
    const segs = p.split('/')
    return (path) => {
      const parts = path.split('/')
      return parts.length === segs.length && segs.every((s, i) => segmentMatches(s, parts[i]))
    }
  }
  if (p.indexOf('*', star + 1) !== -1) return null

  // Pattern = <prefix>*<suffix>. The prefix ends, and the suffix starts, mid-segment.
  const prefixSegs = p.slice(0, star).split('/')
  const prefixTail = prefixSegs.pop()!
  const suffixSegs = p.slice(star + 1).split('/')
  const suffixHead = suffixSegs.shift()!

  return (path) => {
    const parts = path.split('/')
    const n = parts.length
    const k = prefixSegs.length
    const m = suffixSegs.length
    if (n <= k || n <= m) return false

    // Match the prefix forwards from the start of the path…
    let prefixEnd = 0
    for (let i = 0; i < k; i++) {
      if (!segmentMatches(prefixSegs[i], parts[i])) return false
      prefixEnd += parts[i].length + 1
    }
    if (!parts[k].startsWith(prefixTail)) return false
    prefixEnd += prefixTail.length

    // …and the suffix backwards from the end.
    let suffixLen = 0
    for (let j = 0; j < m; j++) {
      const part = parts[n - m + j]
      if (!segmentMatches(suffixSegs[j], part)) return false
      suffixLen += part.length + 1
    }
    if (!parts[n - m - 1].endsWith(suffixHead)) return false
    suffixLen += suffixHead.length

    // The splat takes whatever lies between; prefix and suffix must not overlap.
    return prefixEnd <= path.length - suffixLen
  }
}

// Parse a Cloudflare Pages `_headers` file. Unindented lines are path patterns; indented
// `Name: value` lines below a pattern attach headers to it. `#` comments, `! Name`
// detach lines and absolute-URL patterns are ignored.
export function parseHeaders(text: string): HeaderRule[] {
  const rules: HeaderRule[] = []
  let current: HeaderRule | null = null
  for (const raw of text.split(/\r?\n/)) {
    if (raw.length > MAX_LINE) continue
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const indented = /^\s/.test(raw)
    if (!indented) {
      current = null
      if (!line.startsWith('/') || rules.length >= MAX_RULES) continue
      const matches = compilePattern(line)
      if (!matches) continue // more than one splat: the rule and its headers are ignored
      current = { matches, headers: [] }
      rules.push(current)
      continue
    }
    if (!current || line.startsWith('!')) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (!HEADER_NAME.test(name) || !value || !ALLOWED_HEADERS.has(name)) continue
    current.headers.push([name, value])
  }
  return rules.filter((r) => r.headers.length > 0)
}

// Headers for a request path. A header set by several matching rules is joined with
// ", ", as on Pages.
export function headersFor(rules: HeaderRule[], pathname: string): Map<string, string> {
  const out = new Map<string, string>()
  if (pathname.length > MAX_PATH) return out
  for (const rule of rules) {
    if (!rule.matches(pathname)) continue
    for (const [name, value] of rule.headers) {
      const prev = out.get(name)
      out.set(name, prev ? `${prev}, ${value}` : value)
    }
  }
  return out
}

export interface SiteFlags {
  blockCrawlers: boolean
}

export function parseFlags(text: string | null): SiteFlags {
  if (!text) return { blockCrawlers: false }
  try {
    const data = JSON.parse(text) as Record<string, unknown>
    return { blockCrawlers: data?.blockCrawlers === true }
  } catch {
    return { blockCrawlers: false }
  }
}

// --- Crawler blocking (sites with `blockCrawlers: true`) ---

export const NO_INDEX = 'noindex, nofollow, noarchive, noai, noimageai'

// Case-insensitive substrings of known crawler / AI-agent user agents.
export const CRAWLER_UAS = [
  'GPTBot', 'ChatGPT-User', 'OAI-SearchBot',
  'ClaudeBot', 'Claude-User', 'Claude-SearchBot', 'anthropic-ai',
  'Google-Extended', 'Googlebot', 'Google-CloudVertexBot', 'GoogleOther',
  'Bingbot', 'CCBot', 'PerplexityBot', 'Perplexity-User', 'Bytespider', 'Amazonbot',
  'Applebot', 'meta-externalagent', 'meta-externalfetcher', 'FacebookBot',
  'cohere-ai', 'Diffbot', 'YouBot', 'DuckAssistBot', 'MistralAI-User', 'Timpibot',
  'omgili', 'ImagesiftBot', 'YandexBot', 'Baiduspider', 'PetalBot',
].map((s) => s.toLowerCase())

// Cloudflare verified-bot categories to turn away. Page previews (Slack/Teams unfurls)
// and monitoring stay allowed so a private demo can still be shared and watched.
const BLOCKED_BOT_CATEGORIES = new Set([
  'AI Crawler',
  'AI Assistant',
  'AI Search',
  'Search Engine Crawler',
  'Search Engine Optimization',
  'Archiver',
  'Aggregator',
])

// Paths polite bots must still be able to read, so they learn they're not welcome.
const ALWAYS_ALLOWED = new Set(['/robots.txt', '/ai.txt', '/.well-known/tdmrep.json'])

interface CfBotInfo {
  verifiedBotCategory?: string
  botManagement?: { score?: number; verifiedBot?: boolean }
}

export function isBlockedCrawler(request: Request, pathname: string): boolean {
  if (ALWAYS_ALLOWED.has(pathname)) return false
  const ua = (request.headers.get('user-agent') ?? '').toLowerCase()
  if (ua && CRAWLER_UAS.some((bot) => ua.includes(bot))) return true
  const cf = (request as Request & { cf?: CfBotInfo }).cf
  if (cf?.verifiedBotCategory && BLOCKED_BOT_CATEGORIES.has(cf.verifiedBotCategory)) return true
  // Bot score only exists with Bot Management; 1–29 = automated / likely automated.
  const score = cf?.botManagement?.score
  if (typeof score === 'number' && score > 0 && score < 30 && !cf?.botManagement?.verifiedBot) return true
  return false
}

// --- Per-isolate cache ---

export interface SiteConfig {
  rules: HeaderRule[]
  flags: SiteFlags
}

const TTL_MS = 30_000
// Keyed by bucket so separate envs (tests, staging vs prod) never share entries.
const cache = new WeakMap<R2Bucket, Map<string, { at: number; config: Promise<SiteConfig> }>>()

async function readText(bucket: R2Bucket, key: string): Promise<string | null> {
  const obj = await bucket.get(key)
  return obj ? await obj.text() : null
}

async function loadConfig(bucket: R2Bucket, slug: string): Promise<SiteConfig> {
  const [headers, flags] = await Promise.all([
    readText(bucket, `sites/${slug}/_headers`),
    readText(bucket, `sites/${slug}/_arc.json`),
  ])
  return { rules: headers ? parseHeaders(headers) : [], flags: parseFlags(flags) }
}

// Config changes take effect within TTL_MS of a deploy. A failed read is not cached.
export function siteConfig(bucket: R2Bucket, slug: string, now = Date.now()): Promise<SiteConfig> {
  let perBucket = cache.get(bucket)
  if (!perBucket) cache.set(bucket, (perBucket = new Map()))
  const hit = perBucket.get(slug)
  if (hit && now - hit.at < TTL_MS) return hit.config
  const config = loadConfig(bucket, slug)
  const entry = { at: now, config }
  perBucket.set(slug, entry)
  config.catch(() => {
    if (perBucket!.get(slug) === entry) perBucket!.delete(slug)
  })
  return config
}

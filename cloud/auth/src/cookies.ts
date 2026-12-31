// Auth cookies for the Arc dashboard (arc.portaljs.com).
//
// Tenant portals are served from <slug>.arc.portaljs.com and run tenant-authored
// JavaScript. A subdomain may set a cookie for its parent domain, so a tenant page could
// plant `name=…; Domain=arc.portaljs.com; Path=/activate` and have the browser send it to
// the dashboard AHEAD of the real cookie (longer path first). Two things stop that here:
//
//   1. The `__Host-` name prefix. Browsers refuse to store a `__Host-` cookie that has a
//      Domain attribute or a Path other than `/`, so only arc.portaljs.com itself can set
//      these names. Do NOT read the old un-prefixed names as a fallback — that would
//      reopen the hole.
//   2. Strict parsing in getCookie (below), so a look-alike name can't be read as one of
//      ours and a duplicated name is never trusted.

export const SESSION_COOKIE = '__Host-arc_session'
export const STATE_COOKIE = '__Host-arc_oauth'
export const RETURN_COOKIE = '__Host-arc_return' // post-login redirect target (e.g. back to /activate)

// Optional whitespace around a cookie pair is space or tab ONLY. Never use String.trim()
// here: it also strips Unicode spaces (U+00A0, U+2000, U+3000, …), and the Workers
// runtime decodes header bytes as UTF-8, so a cookie a tenant named
// "\u2000__Host-arc_session" (which the browser does not treat as `__Host-` prefixed)
// would be read as "__Host-arc_session".
const strip = (s: string) => s.replace(/^[ \t]+|[ \t]+$/g, '')

// Value of the cookie called exactly `name`, or null when it is absent, malformed, or
// present more than once. A duplicated name means something other than this worker set a
// cookie under it, and we can't tell which copy is ours — treat the request as having none
// (the user is asked to sign in again) rather than guess.
export function getCookie(header: string | null, name: string): string | null {
  let found: string | null = null
  let count = 0
  for (const part of (header ?? '').split(';')) {
    const pair = strip(part)
    const eq = pair.indexOf('=')
    if (eq < 0 || pair.slice(0, eq) !== name) continue
    count++
    found = pair.slice(eq + 1)
  }
  if (count !== 1 || found === null) return null
  try {
    return decodeURIComponent(found)
  } catch {
    return null // malformed percent-encoding
  }
}

// Set-Cookie value. `__Host-` requires Secure, Path=/ and no Domain attribute; keep all
// three or browsers drop the cookie.
export function cookie(name: string, value: string, maxAge: number): string {
  const attrs = `Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`
  return `${name}=${encodeURIComponent(value)}; ${attrs}`
}

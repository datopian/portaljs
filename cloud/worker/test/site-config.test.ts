import { describe, it, expect } from 'vitest'
import worker, { type Env } from '../src/index'
import { parseHeaders, headersFor, parseFlags, isBlockedCrawler, siteConfig, compilePattern, NO_INDEX } from '../src/site-config'

class FakeR2 {
  store = new Map<string, string>()
  gets = 0
  async get(key: string) {
    this.gets++
    if (!this.store.has(key)) return null
    const body = this.store.get(key)!
    return { body, size: body.length, httpEtag: '"x"', text: async () => body }
  }
}

function envWith(files: Record<string, string>): { env: Env; r2: FakeR2 } {
  const r2 = new FakeR2()
  for (const [k, v] of Object.entries(files)) r2.store.set(k, v)
  return { env: { ASSETS: r2 as unknown as R2Bucket }, r2 }
}

const HOST = 'demo.arc.portaljs.com'
const req = (path = '/', ua?: string, cf?: Record<string, unknown>) => {
  const r = new Request(`https://${HOST}${path}`, { headers: ua ? { 'user-agent': ua } : {} })
  if (cf) Object.defineProperty(r, 'cf', { value: cf })
  return r
}
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15'

describe('parseHeaders', () => {
  it('parses the Pages format and keeps only allow-listed headers', () => {
    const rules = parseHeaders(
      [
        '# comment',
        '/*',
        '  X-Robots-Tag: noindex, nofollow',
        '  Set-Cookie: a=b',
        '  Location: https://evil.example',
        '',
        '/data/*',
        '  Access-Control-Allow-Origin: *',
        '  ! X-Robots-Tag',
        'https://demo.arc.portaljs.com/*',
        '  X-Frame-Options: DENY',
      ].join('\n')
    )
    expect(rules).toHaveLength(2)
    expect(rules[0].headers).toEqual([['x-robots-tag', 'noindex, nofollow']])
    expect(rules[1].headers).toEqual([['access-control-allow-origin', '*']])
  })

  it('ignores headers before any pattern and malformed lines', () => {
    expect(parseHeaders('  X-Robots-Tag: noindex\n/*\n  no-colon-here\n  : empty\n')).toEqual([])
  })

  it('drops patterns with more than one splat, and their headers (as on Pages)', () => {
    const rules = parseHeaders('/*a*a*a*a*a*b\n  X-Robots-Tag: noindex\n/ok/*\n  X-Frame-Options: DENY\n')
    expect(rules).toHaveLength(1)
    expect(rules[0].headers).toEqual([['x-frame-options', 'DENY']])
  })

  it('collapses ** and stays linear on a pathological path', () => {
    const rules = parseHeaders(`/**${'a'.repeat(1000)}b\n  X-Robots-Tag: noindex\n`)
    expect(rules).toHaveLength(1)
    const t0 = performance.now()
    for (let i = 0; i < 100; i++) headersFor(rules, '/' + 'a'.repeat(2000))
    expect(headersFor(rules, '/' + 'a'.repeat(2000)).has('x-robots-tag')).toBe(false)
    expect(performance.now() - t0).toBeLessThan(200)
  })

  it('ignores over-long paths', () => {
    const rules = parseHeaders('/*\n  X-Robots-Tag: noindex\n')
    expect(headersFor(rules, '/' + 'a'.repeat(5000)).size).toBe(0)
  })

  it('handles CRLF line endings', () => {
    const rules = parseHeaders('/*\r\n  X-Robots-Tag: noindex\r\n')
    expect(headersFor(rules, '/').get('x-robots-tag')).toBe('noindex')
  })
})

describe('headersFor', () => {
  const rules = parseHeaders(
    [
      '/*',
      '  X-Robots-Tag: noindex',
      '/datasets/:slug',
      '  X-Frame-Options: DENY',
      '/data/*',
      '  X-Robots-Tag: noarchive',
      '/exact.md',
      '  Content-Type: text/markdown; charset=utf-8',
    ].join('\n')
  )

  it('applies splat rules everywhere', () => {
    expect(headersFor(rules, '/').get('x-robots-tag')).toBe('noindex')
    expect(headersFor(rules, '/a/b/c.html').get('x-robots-tag')).toBe('noindex')
  })
  it('joins a header set by several matching rules', () => {
    expect(headersFor(rules, '/data/x.csv').get('x-robots-tag')).toBe('noindex, noarchive')
  })
  it('placeholders match exactly one segment', () => {
    expect(headersFor(rules, '/datasets/abc').get('x-frame-options')).toBe('DENY')
    expect(headersFor(rules, '/datasets/abc/def').has('x-frame-options')).toBe(false)
  })
  it('treats regex metacharacters in patterns literally', () => {
    expect(headersFor(rules, '/exact.md').get('content-type')).toMatch(/markdown/)
    expect(headersFor(rules, '/exactXmd').has('content-type')).toBe(false)
  })
})

describe('compilePattern', () => {
  const cases: [string, string, boolean][] = [
    ['/*', '/', true],
    ['/*', '/a/b/c.html', true],
    ['/data/*', '/data/x.csv', true],
    ['/data/*', '/data/', true],
    ['/data/*', '/data', false],
    ['/data/*', '/database/x', false],
    ['/*.csv', '/a/b/x.csv', true],
    ['/*.csv', '/x.json', false],
    ['/a/*/b', '/a/x/y/b', true],
    ['/a/*/b', '/a//b', true],
    ['/a/*/b', '/a/b', false],
    ['/datasets/:slug', '/datasets/abc', true],
    ['/datasets/:slug', '/datasets/', false],
    ['/datasets/:slug', '/datasets/abc/def', false],
    ['/*/:id/edit', '/x/y/42/edit', true],
    ['/*/:id/edit', '/x//edit', false],
    ['/exact.md', '/exact.md', true],
    ['/exact.md', '/exactXmd', false],
  ]
  it.each(cases)('%s vs %s → %s', (pattern, path, expected) => {
    expect(compilePattern(pattern)!(path)).toBe(expected)
  })
  it('rejects patterns with two splats', () => {
    expect(compilePattern('/*/x/*')).toBeNull()
  })
})

describe('parseFlags', () => {
  it('reads blockCrawlers and defaults to off', () => {
    expect(parseFlags('{"blockCrawlers": true}')).toEqual({ blockCrawlers: true })
    expect(parseFlags('{"blockCrawlers": "yes"}')).toEqual({ blockCrawlers: false })
    expect(parseFlags('not json')).toEqual({ blockCrawlers: false })
    expect(parseFlags(null)).toEqual({ blockCrawlers: false })
  })
})

describe('isBlockedCrawler', () => {
  it('blocks known crawler user agents, case-insensitively', () => {
    for (const ua of [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'CCBot/2.0 (https://commoncrawl.org/faq/)',
      'meta-externalagent/1.1',
    ]) {
      expect(isBlockedCrawler(req('/', ua), '/')).toBe(true)
    }
  })
  it('lets browsers and empty user agents through', () => {
    expect(isBlockedCrawler(req('/', BROWSER), '/')).toBe(false)
    expect(isBlockedCrawler(req('/'), '/')).toBe(false)
  })
  it('always serves robots.txt and ai.txt', () => {
    expect(isBlockedCrawler(req('/robots.txt', 'GPTBot/1.2'), '/robots.txt')).toBe(false)
    expect(isBlockedCrawler(req('/ai.txt', 'GPTBot/1.2'), '/ai.txt')).toBe(false)
  })
  it('blocks Cloudflare verified AI and search bot categories, not page previews', () => {
    expect(isBlockedCrawler(req('/', BROWSER, { verifiedBotCategory: 'AI Crawler' }), '/')).toBe(true)
    expect(isBlockedCrawler(req('/', BROWSER, { verifiedBotCategory: 'Search Engine Crawler' }), '/')).toBe(true)
    expect(isBlockedCrawler(req('/', BROWSER, { verifiedBotCategory: 'Page Preview' }), '/')).toBe(false)
  })
  it('blocks low bot scores when Bot Management is present', () => {
    expect(isBlockedCrawler(req('/', BROWSER, { botManagement: { score: 1 } }), '/')).toBe(true)
    expect(isBlockedCrawler(req('/', BROWSER, { botManagement: { score: 85 } }), '/')).toBe(false)
  })
})

describe('siteConfig cache', () => {
  it('reads each config file once per TTL', async () => {
    const { r2 } = envWith({ 'sites/demo/_arc.json': '{"blockCrawlers":true}' })
    const bucket = r2 as unknown as R2Bucket
    await siteConfig(bucket, 'demo', 1_000)
    await siteConfig(bucket, 'demo', 2_000)
    expect(r2.gets).toBe(2) // _headers + _arc.json, once
    await siteConfig(bucket, 'demo', 40_000)
    expect(r2.gets).toBe(4)
  })
})

describe('router with site config', () => {
  const files = {
    'sites/demo/index.html': '<h1>demo</h1>',
    'sites/demo/robots.txt': 'User-agent: *\nDisallow: /',
    'sites/demo/notes.md': '# notes',
    'sites/demo/_headers': '/*\n  X-Robots-Tag: noindex\n  Set-Cookie: nope=1\n/data/*\n  Access-Control-Allow-Origin: *\n',
    'sites/demo/_arc.json': '{"blockCrawlers": true}',
    'sites/demo/data/x.csv': 'a,b',
    'sites/open/index.html': '<h1>open</h1>',
    'sites/open/_headers': '/*\n  Referrer-Policy: no-referrer\n',
  }

  it('applies _headers to responses, dropping disallowed headers', async () => {
    const { env } = envWith(files)
    const res = await worker.fetch(req('/data/x.csv', BROWSER), env)
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(res.headers.get('content-type')).toMatch(/text\/csv/)
  })

  it('blockCrawlers forces the full noindex X-Robots-Tag on every response', async () => {
    const { env } = envWith(files)
    for (const path of ['/', '/data/x.csv', '/missing']) {
      const res = await worker.fetch(req(path, BROWSER), env)
      expect(res.headers.get('x-robots-tag')).toBe(NO_INDEX)
    }
  })

  it('blockCrawlers returns 403 to crawlers but still serves robots.txt', async () => {
    const { env } = envWith(files)
    const blocked = await worker.fetch(req('/', 'Mozilla/5.0 (compatible; GPTBot/1.2)'), env)
    expect(blocked.status).toBe(403)
    expect(blocked.headers.get('x-robots-tag')).toBe(NO_INDEX)
    const robots = await worker.fetch(req('/robots.txt', 'Mozilla/5.0 (compatible; GPTBot/1.2)'), env)
    expect(robots.status).toBe(200)
    expect(await robots.text()).toContain('Disallow: /')
  })

  it('sites without blockCrawlers serve crawlers normally', async () => {
    const { env } = envWith(files)
    const res = await worker.fetch(new Request('https://open.arc.portaljs.com/', { headers: { 'user-agent': 'GPTBot/1.2' } }), env)
    expect(res.status).toBe(200)
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('x-robots-tag')).toBeNull()
  })

  it('never serves the config files themselves', async () => {
    const { env } = envWith(files)
    for (const path of ['/_headers', '/_arc.json', '/%5Fheaders']) {
      const res = await worker.fetch(req(path, BROWSER), env)
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain('X-Robots-Tag')
    }
  })

  it('serves Markdown as text/markdown', async () => {
    const { env } = envWith(files)
    const res = await worker.fetch(req('/notes.md', BROWSER), env)
    expect(res.headers.get('content-type')).toMatch(/text\/markdown/)
  })

  it('HEAD keeps site headers', async () => {
    const { env } = envWith(files)
    const res = await worker.fetch(new Request(`https://${HOST}/`, { method: 'HEAD', headers: { 'user-agent': BROWSER } }), env)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-robots-tag')).toBe(NO_INDEX)
    expect(await res.text()).toBe('')
  })
})

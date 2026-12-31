import { describe, it, expect } from 'vitest'
import worker, { type Env } from '../src/index'
import { getCookie, cookie, SESSION_COOKIE, STATE_COOKIE, RETURN_COOKIE } from '../src/cookies'
import { signSession } from '../src/session'

// Cookie tossing from a tenant subdomain: <slug>.arc.portaljs.com runs tenant JavaScript,
// which can set cookies for the parent arc.portaljs.com. These tests pin the two defences
// in src/cookies.ts — `__Host-` names and strict parsing — and the routes that rely on them.

describe('cookie names', () => {
  it('all auth cookies carry the __Host- prefix', () => {
    for (const name of [SESSION_COOKIE, STATE_COOKIE, RETURN_COOKIE]) {
      expect(name.startsWith('__Host-')).toBe(true)
    }
  })

  it('Set-Cookie meets the __Host- requirements: Secure, Path=/, no Domain', () => {
    const value = cookie(SESSION_COOKIE, 'abc', 60)
    expect(value).toMatch(/^__Host-arc_session=abc; /)
    expect(value).toContain('; Secure')
    expect(value).toContain('Path=/;')
    expect(value).toContain('HttpOnly')
    expect(value.toLowerCase()).not.toContain('domain=')
  })
})

describe('getCookie', () => {
  it('reads a cookie by exact name', () => {
    expect(getCookie('a=1; __Host-arc_session=tok; b=2', SESSION_COOKIE)).toBe('tok')
    expect(getCookie('__Host-arc_session=tok', SESSION_COOKIE)).toBe('tok')
  })

  it('keeps "=" inside the value and percent-decodes it', () => {
    expect(getCookie('x=a=b%3Dc', 'x')).toBe('a=b=c')
    expect(getCookie('x=%2Factivate%3Fcode%3DAB', 'x')).toBe('/activate?code=AB')
  })

  it('tolerates plain spaces and tabs around a pair', () => {
    expect(getCookie('a=1;\t  x=2 ;b=3', 'x')).toBe('2')
  })

  it('returns null when absent, for a null header, or for a name that only shares a prefix', () => {
    expect(getCookie(null, 'x')).toBeNull()
    expect(getCookie('', 'x')).toBeNull()
    expect(getCookie('xy=1; ax=2', 'x')).toBeNull()
    expect(getCookie('x', 'x')).toBeNull() // no "="
  })

  it('is case-sensitive on the name', () => {
    expect(getCookie('__host-arc_session=tok', SESSION_COOKIE)).toBeNull()
  })

  // The runtime decodes header bytes as UTF-8, so these arrive as real Unicode spaces.
  // The browser does not treat such a name as `__Host-` prefixed, so a tenant CAN set it
  // for the parent domain; String.trim() would then read it as ours.
  it.each([
    ['U+00A0 no-break space', '\u00a0'],
    ['U+2000 en quad', '\u2000'],
    ['U+3000 ideographic space', '\u3000'],
    ['U+FEFF zero-width no-break space', '\ufeff'],
    ['U+2028 line separator', '\u2028'],
  ])('does not read a name prefixed with %s as ours', (_label, ws) => {
    expect(getCookie(`${ws}__Host-arc_session=ATTACKER`, SESSION_COOKIE)).toBeNull()
    expect(getCookie(`a=1; ${ws}__Host-arc_session=ATTACKER; __Host-arc_session=VICTIM`, SESSION_COOKIE)).toBe(
      'VICTIM'
    )
  })

  it('does not read a name with trailing Unicode whitespace as ours', () => {
    expect(getCookie('__Host-arc_session\u00a0=ATTACKER', SESSION_COOKIE)).toBeNull()
  })

  it('trusts neither copy when the name appears twice', () => {
    expect(getCookie('__Host-arc_session=ATTACKER; __Host-arc_session=VICTIM', SESSION_COOKIE)).toBeNull()
    expect(getCookie('x=1; x=1', 'x')).toBeNull()
  })

  it('returns null for malformed percent-encoding instead of throwing', () => {
    expect(getCookie('x=%E0%A4%A', 'x')).toBeNull()
    expect(getCookie('x=%', 'x')).toBeNull()
  })
})

// --- Route behaviour ---

interface UserRow {
  id: string
  login: string | null
  email: string | null
  full_name: string | null
}
interface DeviceRow {
  id: string
  user_code: string
  user_id: string | null
  status: string
  expires_at: number
}

// D1 fake covering the statements /activate, /tokens and / issue.
class FakeD1 {
  users: UserRow[] = [
    { id: 'u_victim', login: 'victim', email: null, full_name: null },
    { id: 'u_attacker', login: 'attacker', email: null, full_name: null },
  ]
  devices: DeviceRow[] = []
  tokens: { id: string; user_id: string; label: string }[] = []
  prepare(sql: string) {
    return new Stmt(this, sql)
  }
}
class Stmt {
  args: any[] = []
  constructor(
    private db: FakeD1,
    private sql: string
  ) {}
  bind(...a: any[]) {
    this.args = a
    return this
  }
  async first<T = any>(): Promise<T | null> {
    if (this.sql.includes('FROM users WHERE id')) {
      return (this.db.users.find((u) => u.id === this.args[0]) ?? null) as any
    }
    if (this.sql.includes('FROM device_codes WHERE user_code')) {
      return (this.db.devices.find((d) => d.user_code === this.args[0]) ?? null) as any
    }
    return null
  }
  async all<T = any>(): Promise<{ results: T[] }> {
    return { results: [] }
  }
  async run() {
    if (this.sql.startsWith("UPDATE device_codes SET status = 'approved'")) {
      const [user_id, id] = this.args
      const d = this.db.devices.find((x) => x.id === id)
      if (d) {
        d.status = 'approved'
        d.user_id = user_id
      }
    } else if (this.sql.startsWith('INSERT INTO tokens')) {
      this.db.tokens.push({ id: this.args[0], user_id: this.args[1], label: String(this.args[3] ?? '') })
    }
    return { meta: { changes: 1 } } as any
  }
}

describe('cookie tossing from a tenant subdomain', () => {
  const BASE = 'https://arc.portaljs.com'
  const SECRET = 'test-secret-please-ignore'
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
  const nowSec = () => Math.floor(Date.now() / 1000)
  const envFor = (db: FakeD1): Env =>
    ({
      DB: db as any,
      GITHUB_CLIENT_ID: 'client-id',
      GITHUB_CLIENT_SECRET: 'client-secret',
      SESSION_SECRET: SECRET,
      BASE_URL: BASE,
      RESEND_API_KEY: 'x',
      EMAIL_FROM: 'Arc <login@arc.portaljs.com>',
    }) as Env

  const sessionFor = (uid: string) => signSession(uid, SECRET, nowSec())
  const dbWithPendingCode = () => {
    const db = new FakeD1()
    db.devices.push({ id: 'd1', user_code: 'ABCD2345', user_id: null, status: 'pending', expires_at: nowSec() + 600 })
    return db
  }
  const approve = (db: FakeD1, cookieHeader: string) =>
    worker.fetch(
      new Request(`${BASE}/activate`, {
        method: 'POST',
        headers: { cookie: cookieHeader, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'code=ABCD-2345',
      }),
      envFor(db),
      ctx
    )

  it('baseline: a signed-in user approves a device code for their own account', async () => {
    const db = dbWithPendingCode()
    const res = await approve(db, `__Host-arc_session=${await sessionFor('u_victim')}`)
    expect(res.status).toBe(200)
    expect(db.devices[0]).toMatchObject({ status: 'approved', user_id: 'u_victim' })
    expect(await res.text()).toContain('@victim')
  })

  it('ignores a planted un-prefixed arc_session, even when it is sent first (the reported attack)', async () => {
    const db = dbWithPendingCode()
    const attacker = await sessionFor('u_attacker')
    const victim = await sessionFor('u_victim')
    const res = await approve(db, `arc_session=${attacker}; __Host-arc_session=${victim}`)
    expect(res.status).toBe(200)
    expect(db.devices[0].user_id).toBe('u_victim')
  })

  it('an un-prefixed arc_session alone is not a session', async () => {
    const db = dbWithPendingCode()
    const res = await approve(db, `arc_session=${await sessionFor('u_attacker')}`)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toContain('/auth/login')
    expect(db.devices[0]).toMatchObject({ status: 'pending', user_id: null })
  })

  it('a look-alike name with a leading no-break space does not shadow the real session', async () => {
    const db = dbWithPendingCode()
    const attacker = await sessionFor('u_attacker')
    const victim = await sessionFor('u_victim')
    const res = await approve(db, `\u00a0__Host-arc_session=${attacker}; __Host-arc_session=${victim}`)
    expect(res.status).toBe(200)
    expect(db.devices[0].user_id).toBe('u_victim')
  })

  it('a duplicated session cookie signs the request out instead of picking one', async () => {
    const db = dbWithPendingCode()
    const attacker = await sessionFor('u_attacker')
    const victim = await sessionFor('u_victim')
    const res = await approve(db, `__Host-arc_session=${attacker}; __Host-arc_session=${victim}`)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toContain('/auth/login')
    expect(db.devices[0]).toMatchObject({ status: 'pending', user_id: null })
  })

  it('creating a token ignores a planted un-prefixed arc_session', async () => {
    const db = new FakeD1()
    const attacker = await sessionFor('u_attacker')
    const victim = await sessionFor('u_victim')
    const res = await worker.fetch(
      new Request(`${BASE}/tokens`, {
        method: 'POST',
        headers: {
          cookie: `arc_session=${attacker}; __Host-arc_session=${victim}`,
          origin: BASE,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'label=laptop',
      }),
      envFor(db),
      ctx
    )
    expect(res.status).toBe(200)
    expect(db.tokens).toHaveLength(1)
    expect(db.tokens[0].user_id).toBe('u_victim')
  })

  it('the activate page names the account the device will be linked to', async () => {
    const db = dbWithPendingCode()
    const res = await worker.fetch(
      new Request(`${BASE}/activate?code=ABCD-2345`, {
        headers: { cookie: `__Host-arc_session=${await sessionFor('u_victim')}` },
      }),
      envFor(db),
      ctx
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('@victim')
  })

  it('/auth/login sets __Host- cookies with no Domain attribute', async () => {
    const res = await worker.fetch(
      new Request(`${BASE}/auth/login?return=${encodeURIComponent('/activate?code=ABCD-2345')}`),
      envFor(new FakeD1()),
      ctx
    )
    const setCookies = res.headers.getSetCookie()
    expect(setCookies.map((c) => c.split('=')[0]).sort()).toEqual(['__Host-arc_oauth', '__Host-arc_return'])
    for (const c of setCookies) {
      expect(c).toContain('Path=/;')
      expect(c).toContain('Secure')
      expect(c.toLowerCase()).not.toContain('domain=')
    }
  })

  it('the OAuth callback rejects a planted un-prefixed arc_oauth state (login CSRF)', async () => {
    const res = await worker.fetch(
      new Request(`${BASE}/auth/callback?code=attacker-code&state=known`, {
        headers: { cookie: 'arc_oauth=known' },
      }),
      envFor(new FakeD1()),
      ctx
    )
    expect(res.status).toBe(400)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('the OAuth callback rejects a duplicated state cookie', async () => {
    const res = await worker.fetch(
      new Request(`${BASE}/auth/callback?code=attacker-code&state=known`, {
        headers: { cookie: '__Host-arc_oauth=known; __Host-arc_oauth=real' },
      }),
      envFor(new FakeD1()),
      ctx
    )
    expect(res.status).toBe(400)
  })

  it('logout clears the __Host- session cookie', async () => {
    const res = await worker.fetch(new Request(`${BASE}/auth/logout`), envFor(new FakeD1()), ctx)
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-arc_session=; .*Max-Age=0/)
  })
})

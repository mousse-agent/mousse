import { describe, expect, it } from 'vitest'
import { plausibleEmail, plusSignInUrl } from '../../src/shared/netEngine/plusLink'

// The browser finishes a Plus sign-in on the website's link page. The code rides in the fragment, which never
// reaches a server or its logs; it is never put in the query.

describe('the Plus sign-in page', () => {
  it('carries the code and the email in the fragment', () => {
    const url = new URL(plusSignInUrl('https://dash.mousse.work/link', 'WXYZ-1234', { email: ' ada+x@example.com ' })!)
    expect(url.origin + url.pathname).toBe('https://dash.mousse.work/link')
    expect(url.search).toBe('')
    expect(Object.fromEntries(new URLSearchParams(url.hash.slice(1)))).toEqual({
      code: 'WXYZ-1234',
      email: 'ada+x@example.com'
    })
  })

  it('carries the provider for Google, and the code alone when the way is not known', () => {
    expect(plusSignInUrl('https://dash.mousse.work/link', 'WXYZ-1234', { provider: 'google' })).toBe(
      'https://dash.mousse.work/link#code=WXYZ-1234&provider=google'
    )
    expect(plusSignInUrl('https://dash.mousse.work/link', 'WXYZ-1234')).toBe('https://dash.mousse.work/link#code=WXYZ-1234')
  })

  it('drops a query or fragment on the page, so the code is never in a query', () => {
    const text = plusSignInUrl('https://dash.mousse.work/link?code=OLD&x=1#old', 'WXYZ-1234', { provider: 'google' })!
    expect(new URL(text).search).toBe('')
    expect(text).toBe('https://dash.mousse.work/link#code=WXYZ-1234&provider=google')
  })

  it('opens nothing for a page that is not https, apart from a local stand-in', () => {
    expect(plusSignInUrl('http://dash.mousse.work/link', 'C')).toBeUndefined()
    expect(plusSignInUrl('javascript:alert(1)', 'C')).toBeUndefined()
    expect(plusSignInUrl('not a url', 'C')).toBeUndefined()
    expect(plusSignInUrl('http://127.0.0.1:8787/link', 'C')).toBe('http://127.0.0.1:8787/link#code=C')
  })

  it('takes a plausible email only', () => {
    expect(plausibleEmail('ada@example.com')).toBe(true)
    expect(plausibleEmail(' ada@example.com ')).toBe(true)
    for (const bad of ['', 'ada', 'ada@', 'ada@example', '@example.com', 'a b@example.com']) expect(plausibleEmail(bad), bad).toBe(false)
  })
})

import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { curlLine, fieldPath, fieldToken, requestRefusal, takesRequests, withoutField } from '../src/shared/requestTrigger'
import { signWebhookBody } from '../src/mms/scheduled/ScheduledWebhookServer'

describe('the Request trigger', () => {
  it('cleans a typed field for + Field, and refuses one that cannot be a path', () => {
    expect(fieldPath(' pr.number ')).toBe('pr.number')
    expect(fieldPath('body.pr.number')).toBe('pr.number')
    expect(fieldPath('{{body.repo}}')).toBe('repo')
    expect(fieldPath('items.0.id')).toBe('items.0.id')
    for (const bad of ['', 'a b', 'a..b', '__proto__.x', 'a.constructor', '$x']) expect(fieldPath(bad)).toBeNull()
    expect(fieldToken('pr.number')).toBe('{{body.pr.number}}')
    expect(withoutField('Review {{body.pr.number}} in {{body.repo}}', 'pr.number')).toBe('Review in {{body.repo}}')
  })

  it('writes a curl line signed the way the listener checks it', () => {
    const line = curlLine({ url: 'http://127.0.0.1:18790/hooks/j1', fields: ['repo'], secret: "whsec_a'b" })
    expect(line).toContain(`BODY='{"repo":"<repo>"}'`)
    expect(line).toContain(`printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac 'whsec_a'\\''b' -hex`)
    expect(line).toContain('-H "X-Mousse-Timestamp: $TS" -H "X-Mousse-Signature: sha256=$SIG" --data-binary "$BODY"')
    expect(line).toContain("'http://127.0.0.1:18790/hooks/j1'")
    // What the line signs ("<ts>.<body>") is what the listener's check computes.
    const ts = 1_800_000_000
    expect(signWebhookBody('k', ts, '{"repo":"<repo>"}')).toBe(`sha256=${createHmac('sha256', 'k').update(`${ts}.{"repo":"<repo>"}`).digest('hex')}`)
    // Without a secret on screen, it reads the secret from the environment.
    expect(curlLine({ url: 'u', fields: [] })).toContain('-hmac "$MOUSSE_SECRET"')
  })

  it('takes requests on an agent-added automation only once it is kept', () => {
    const manual = { schedule: { kind: 'manual' as const } }
    expect(requestRefusal({ ...manual, createdBy: { threadId: 't' }, expiresAt: '2026-11-15T00:00:00.000Z' })).toMatch(/^Keep it first/)
    expect(takesRequests({ createdBy: { threadId: 't' }, expiresAt: '2026-11-15T00:00:00.000Z' })).toBe(false)
    expect(requestRefusal({ ...manual, createdBy: { threadId: 't' } })).toBeNull()
    expect(takesRequests({ createdBy: { threadId: 't' } })).toBe(true)
    expect(requestRefusal({ schedule: { kind: 'once', runAt: '2026-11-15T00:00:00.000Z' } })).toMatch(/On demand/)
    // A bot's automation takes requests too: each starts the bot's run.
    expect(requestRefusal({ ...manual, bot: { botId: 'b', scheduleId: 's', createdBy: 'owner' } })).toBeNull()
    // A bot's draft gets its URL once it is on: Turn on makes the bot's own automation, which the draft's would not follow.
    expect(requestRefusal({ ...manual, draft: { who: { kind: 'bot', botId: 'b' } } })).toMatch(/Turn it on first/)
  })
})

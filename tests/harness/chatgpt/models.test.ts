import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeIssuer, guardNetwork, tempHomes } from './fakeIssuer'
import { chatgptAuth, signIn } from './signInFlow'

guardNetwork()
const homes = tempHomes()
let issuer: FakeIssuer
beforeEach(async () => {
  issuer = await new FakeIssuer().start()
})
afterEach(async () => {
  await issuer.stop()
})

describe('ChatGPT plan models', () => {
  it('lists with the active account\'s token, and follows an account switch', async () => {
    const auth = chatgptAuth(issuer, homes())
    issuer.onModels = () => ({ status: 200, body: { models: [{ slug: 'gpt-5.5', visibility: 'list' }] } })
    await signIn(issuer, auth, { subject: 'alice' })
    const alice = (await auth.access()).accessToken
    expect((await auth.listModels()).map((model) => model.id)).toEqual(['gpt-5.5'])
    await signIn(issuer, auth, { subject: 'bob' }, { method: 'chatgpt-new-account', clientId: 'oaiapp_two' })
    const bob = (await auth.access()).accessToken
    await auth.listModels()
    expect(issuer.modelRequests.map((request) => request.authorization)).toEqual([`Bearer ${alice}`, `Bearer ${bob}`])
  })

  it('a 401 fails auth_expired so the sign-in is checked again', async () => {
    const auth = chatgptAuth(issuer, homes())
    await signIn(issuer, auth, { subject: 'alice' })
    issuer.onModels = () => ({ status: 401, body: { error: { code: 'invalid_api_key' } } })
    await expect(auth.listModels()).rejects.toMatchObject({ code: 'auth_expired', failure: 'unauthorized' })
    // The tokens are kept: a 401 alone is not a revocation.
    expect(auth.status().state).toBe('signed_in')
  })
})

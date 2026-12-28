import type { RefObject } from 'react'
import type { ReviewedServer } from '../../../shared/groups'

/** What a private server that is new here answered, before the person trusts it. Trusting it is their decision alone. */
export function ServerToTrust({ server, from, message }: {
  server: ReviewedServer
  /** Where to compare the fingerprint: "Trust it only if … has the same one." */
  from: string
  message?: RefObject<HTMLParagraphElement | null>
}) {
  return (
    <>
      <p tabIndex={-1} ref={message}>
        <strong dir="ltr">{server.host}</strong> answered{' '}
        {server.network === 'private' ? 'on your own network' : 'over the internet'} with this fingerprint:
        <code dir="ltr">{server.fingerprint}</code>
      </p>
      <p>
        Trust it only if {from} has the same one. Whoever runs this server sees who is in its Groups and stores their
        messages.
      </p>
      <p>Your computer asks you to confirm. Mousse then remembers this server, and refuses it if its identity changes.</p>
    </>
  )
}

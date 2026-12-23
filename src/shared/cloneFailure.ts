/**
 * Why a clone failed, read from what Git and GitHub CLI printed, and what the person can do about it. The computer that
 * clones names the reason (`details.reason` of `clone_failed`); a window reads it from the message of an older Mousse,
 * which sends only Git's words.
 */
export const CLONE_FAILURE_REASONS = [
  'disk_full', 'network', 'busy', 'gh_missing', 'rate_limited', 'signed_out', 'ssh_key', 'no_access',
  'stalled', 'time_limit', 'older_limit', 'path_too_long', 'not_writable', 'interrupted', 'checkout', 'unknown'
] as const

export type CloneFailureReason = (typeof CLONE_FAILURE_REASONS)[number]

/**
 * In order: the first that matches is the reason. One cause often prints several of these lines, so the cause comes
 * before what follows from it: a full disk also cuts the download off, and with no network GitHub CLI also calls its
 * sign-in invalid.
 */
const PATTERNS: ReadonlyArray<readonly [CloneFailureReason, RegExp]> = [
  ['disk_full', /no space left on device|not enough space on the disk|not enough disk space|disk quota exceeded|\bENOSPC\b/i],
  ['busy', /operation is already in progress/i],
  ['gh_missing', /GitHub CLI \(gh\) was not found/i],
  ['network', /could not resolve (?:host|proxy)|no such host|error connecting to|failed to connect to|couldn'?t connect to|connection refused|connection timed out|operation timed out|network is (?:unreachable|down)|no route to host|\bdial tcp\b|proxyconnect|i\/o timeout|TLS handshake timeout|temporary failure in name resolution/i],
  ['rate_limited', /rate limit/i],
  ['ssh_key', /permission denied \(publickey|host key verification failed/i],
  ['signed_out', /gh auth login|not logged in(?:to)?|is not authenticated|bad credentials|authentication failed|could not read (?:username|password)|invalid username or (?:password|token)|HTTP 401|returned error: 401/i],
  ['no_access', /could not resolve to a repository|repository (?:'[^']*' )?not found|HTTP 40[34]|returned error: 40[34]|(?:write )?access to repository not granted|SAML/i],
  ['path_too_long', /file ?name too long/i],
  ['not_writable', /could not create (?:work tree|leading director)|cannot mkdir|unable to (?:create|write)[^\n]*(?:permission denied|read-only)|\bE(?:ACCES|PERM|ROFS)\b|read-only file system|insufficient permission/i],
  ['interrupted', /early EOF|RPC failed|unexpected disconnect|hung up unexpectedly|connection reset|connection was reset|index-pack failed|invalid index-pack output|SSL_(?:read|ERROR)/i],
  ['checkout', /unable to checkout working tree|clone succeeded, but checkout failed|smudge filter|external filter/i]
]

/** An older Mousse stops Git after a minute, which leaves only the line Git starts with. */
const CUT_OFF_SILENTLY = /^(?:GitHub clone failed: )?Cloning into '[^\n]*'\.\.\.$/

export function cloneFailureReason(text: string): CloneFailureReason {
  if (CUT_OFF_SILENTLY.test(text.trim())) return 'older_limit'
  return PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? 'unknown'
}

export const isCloneFailureReason = (value: unknown): value is CloneFailureReason => (CLONE_FAILURE_REASONS as readonly unknown[]).includes(value)

/** The line that says why, of what Git printed: GitHub CLI ends with "exit status 128", after Git's own verdict. */
export function cloneVerdict(lines: readonly string[]): string | undefined {
  return lines.filter((line) => /^(?:fatal|error): /.test(line)).at(-1) ?? lines.at(-1)
}

/** What went wrong and what to do next. `computer` is the one that cloned, when it is not the one being used. */
export function cloneFailureText(reason: CloneFailureReason, computer?: string, lastLine?: string): string {
  const on = computer ? ` on ${computer}` : ''
  const from = computer ? ` from ${computer}` : ''
  switch (reason) {
    case 'disk_full':
      return `The disk${on} is full. Free some space or choose a folder on another disk, then clone again.`
    case 'network':
      return `GitHub could not be reached${from}. Check the internet connection${computer ? ' there' : ''}, then clone again.`
    case 'busy':
      return `Another clone is already running${on}. Wait for it to finish, then clone again.`
    case 'gh_missing':
      return `GitHub CLI is not installed${on}. Connect GitHub${computer ? ' there' : ' in Settings → Source control'}, then clone again.`
    case 'rate_limited':
      return `GitHub is refusing more requests${from} for now. Try again in a few minutes.`
    case 'signed_out':
      return `GitHub is not signed in${on}. Connect GitHub${computer ? ' there' : ' in Settings → Source control'}, then clone again.`
    case 'ssh_key':
      return `GitHub did not accept the SSH key${on}. Add the key to your GitHub account, then clone again.`
    case 'no_access':
      return `GitHub could not find this repository, or the account signed in${on} has no access to it. Check the name and the account.`
    case 'stalled':
      return 'The download stopped: nothing arrived for 10 minutes. Check the internet connection, then clone again.'
    case 'time_limit':
      return 'The clone reached its time limit before it finished. Clone again on a faster connection.'
    case 'older_limit':
      return `${computer ?? 'That computer'} has an older Mousse that stops a clone after one minute. Update Mousse there, then clone again.`
    case 'path_too_long':
      return `A file in this repository has a name too long for that folder${on}. Choose a folder with a shorter path.`
    case 'not_writable':
      return `Mousse cannot write to that folder${on}. Choose another folder.`
    case 'interrupted':
      return 'The connection to GitHub dropped before the download finished. Clone again.'
    case 'checkout':
      return `The repository was downloaded, but Git could not write out its files${on}.${lastLine ? ` Git said: ${lastLine}` : ''}`
    case 'unknown':
      return lastLine ? `Git could not clone the repository${on}: ${lastLine}` : `Git could not clone the repository${on}.`
  }
}

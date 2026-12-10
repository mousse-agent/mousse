import { stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { MAX_BROWSER_UPLOAD_BYTES } from '../../../mms/browser/uploads'
import { assertOwnedPathAsync } from '../../../mms/profiles/pathSafety'
import type { BrowserResolvedArtifact } from '../../../shared/browser/types'
import type { AttachedUploadPort } from './session'

/**
 * An upload's staged copies as an in-app tab may read them, checked as the broker checks them for the managed browser
 * (`BrowserBroker.checkStagedUpload`): each a plain file of the size MMS staged, whose real path (links resolved) lies in
 * the session's uploads folder (`browserUploadsFolder`) under `sessionRoot`. Returns the copies with their real paths.
 */
export async function verifyStagedUploads(sessionRoot: string, artifacts: readonly BrowserResolvedArtifact[]): Promise<BrowserResolvedArtifact[]> {
  const folder = await assertOwnedPathAsync(sessionRoot, join(sessionRoot, 'uploads'), 'attached upload staging')
  const checked: BrowserResolvedArtifact[] = []
  for (const item of artifacts) {
    if (!item || typeof item.path !== 'string' || !isAbsolute(item.path) || !Number.isSafeInteger(item.byteLength) || item.byteLength < 0 || item.byteLength > MAX_BROWSER_UPLOAD_BYTES) throw new Error('Upload staging is invalid')
    const real = await assertOwnedPathAsync(folder, item.path, 'attached upload')
    const details = await stat(real)
    if (!details.isFile() || details.size !== item.byteLength) throw new Error('Upload staged file is unavailable')
    checked.push({ ...item, path: real })
  }
  return checked
}

/** An upload port over one artifact root, laid out `<root>/<profileId>/<sessionId>/uploads` as MMS stages it. */
export function attachedUploadPort(sessionRoot: (profileId: string, sessionId: string) => string): AttachedUploadPort {
  return { verify: (input) => verifyStagedUploads(sessionRoot(input.profileId, input.sessionId), input.artifacts) }
}

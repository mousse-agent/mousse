import { join } from 'node:path'

/** The largest file one browser upload takes. */
export const MAX_BROWSER_UPLOAD_BYTES = 100 * 1024 * 1024

/**
 * Where a session's staged upload copies live (`BrowserArtifactService.stageUpload`), inside its worker artifact folder:
 * the only place the broker lets an upload's paths come from.
 */
export function browserUploadsFolder(workerArtifactRoot: string, profileId: string, sessionId: string): string {
  return join(workerArtifactRoot, profileId, sessionId, 'uploads')
}

import { stat } from 'fs/promises'
import { AppError } from '../../shared/errors'

/** What a turn says when its project's folder is not there (#2847). */
export function projectFolderMissingText(folder: string): string {
  return `This project's folder can't be found: ${folder}. If it's on a drive, connect the drive. If the project moved, choose its new folder in Settings → Projects → Change folder. Then send the message again.`
}

/**
 * The project's folder is not there (its drive was unplugged, or it was moved or deleted). The turn ends before its
 * provider starts: an agent started in a folder that does not exist ends at once without saying why.
 */
export class ProjectFolderMissingError extends AppError {
  constructor(readonly folder: string) {
    super({ code: 'project_folder_missing', message: projectFolderMissingText(folder), errorInfo: { category: 'unavailable', retryable: false }, details: { folder } })
  }
}

/**
 * Throws {@link ProjectFolderMissingError} when `folder` does not exist or is not a folder. Any other failure to read it
 * (no permission, a volume that does not answer) is left to the turn, which reports it where it happens.
 */
export async function assertProjectFolderPresent(folder: string): Promise<void> {
  try {
    if (!(await stat(folder)).isDirectory()) throw new ProjectFolderMissingError(folder)
  } catch (error) {
    if (error instanceof ProjectFolderMissingError) throw error
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new ProjectFolderMissingError(folder)
  }
}

import type { CloneProgress, CloneStage } from '../../shared/cloneProgress'

const STAGE_OF: Readonly<Record<string, CloneStage>> = {
  'Enumerating objects': 'preparing',
  'Counting objects': 'preparing',
  'Compressing objects': 'preparing',
  'Receiving objects': 'downloading',
  'Resolving deltas': 'unpacking',
  'Updating files': 'files',
  'Checking out files': 'files',
  'Filtering content': 'large_files'
}

const BYTES: Readonly<Record<string, number>> = { byte: 1, bytes: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }

/** `Receiving objects:  27% (27392/101451), 25.48 MiB | 4.44 MiB/s`, with `remote: ` before what GitHub itself does. */
const PROGRESS = /^(?:remote:\s*)?([A-Z][a-z]+(?: [a-z]+){1,2}):\s+(?:(\d{1,3})% \(\d+\/\d+\)|\d+)(?:, ([\d.]+) (bytes?|[KMG]iB))?(?: \| ([\d.]+) (bytes?|[KMG]iB)\/s)?/

/** What a line of `git clone --progress` says about where the clone is; undefined for any other line. */
export function cloneProgressOf(line: string): CloneProgress | undefined {
  const text = line.trim()
  if (text.startsWith('Cloning into ')) return { stage: 'connecting' }
  const [, title, percent, received, unit, speed, speedUnit] = PROGRESS.exec(text) ?? []
  const stage = title === undefined ? undefined : STAGE_OF[title]
  if (!stage) return undefined
  return {
    stage,
    ...(percent === undefined ? {} : { percent: Math.min(100, Number(percent)) }),
    ...(received === undefined ? {} : { receivedBytes: Math.round(Number(received) * BYTES[unit!]!) }),
    ...(speed === undefined ? {} : { bytesPerSecond: Math.round(Number(speed) * BYTES[speedUnit!]!) })
  }
}

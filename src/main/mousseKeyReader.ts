import {
  apiKeysOf,
  MOUSSE_KEY_READER_APP_NAME_ENV,
  MOUSSE_KEY_READER_STORE_ENV,
  MOUSSE_KEY_READER_SWITCH,
  MOUSSE_KEY_READER_USER_DATA_ENV,
  type KeyReaderAnswer
} from '../shared/mousseKeyReader'

/** What the reader uses of Electron's `app`. */
export interface KeyReaderApp {
  name: string
  setPath(name: 'userData', value: string): void
  commandLine: { appendSwitch(name: string, value?: string): void }
  disableHardwareAcceleration(): void
  dock?: { hide(): void }
  whenReady(): Promise<unknown>
  exit(code: number): void
}

/** Only decryption: the reader never encrypts, which is what would make a vault entry. */
export interface KeyReaderSafeStorage {
  decryptString(encrypted: Buffer): string
}

export interface KeyReaderIo {
  argv: readonly string[]
  env: NodeJS.ProcessEnv
  /** The encrypted payload, base64, as the service writes it to stdin. */
  readInput(): Promise<string>
  /** Resolves once the line is out: the process exits right after, and a pipe on macOS writes later. */
  write(line: string): Promise<void> | void
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()))
    process.stdin.on('error', reject)
  })
}

/**
 * Turns this process into the key reader (`src/shared/mousseKeyReader.ts`) when it was started as one, before anything
 * else sets the app's name or data folder. Before Electron is ready it takes the normal app's name, the throwaway data
 * folder and, on Linux, the normal app's recorded keyring, so safeStorage opens that app's vault key and nothing of
 * this app's. Answers whether this process is the reader.
 */
export function startMousseKeyReaderInstead(app: KeyReaderApp, safeStorage: () => KeyReaderSafeStorage, io?: Partial<KeyReaderIo>): boolean {
  const argv = io?.argv ?? process.argv
  if (!argv.includes(MOUSSE_KEY_READER_SWITCH)) return false
  const env = io?.env ?? process.env
  const write = io?.write ?? ((line: string) => new Promise<void>((resolve) => process.stdout.write(line, () => resolve())))
  const answer = async (value: KeyReaderAnswer): Promise<void> => {
    await write(`${JSON.stringify(value)}\n`)
  }
  const userData = env[MOUSSE_KEY_READER_USER_DATA_ENV]
  const name = env[MOUSSE_KEY_READER_APP_NAME_ENV]
  if (!userData || !name) {
    void answer({ error: 'The key reader was started without its data folder or app name.' }).finally(() => app.exit(1))
    return true
  }
  app.setPath('userData', userData)
  app.name = name
  const store = env[MOUSSE_KEY_READER_STORE_ENV]
  if (store) app.commandLine.appendSwitch('password-store', store)
  app.dock?.hide()
  app.disableHardwareAcceleration()
  const input = (io?.readInput ?? readStdin)()
  void Promise.all([input, app.whenReady()])
    .then(async ([payload]) => {
      let plain: string
      try {
        plain = safeStorage().decryptString(Buffer.from(payload, 'base64'))
      } catch {
        // Never the vault's own message: it may name what it holds.
        await answer({ error: 'The saved keys could not be read with Mousse’s vault key.' })
        return
      }
      let credentials: unknown
      try {
        credentials = JSON.parse(plain)
      } catch {
        await answer({ error: 'The saved keys are not readable.' })
        return
      }
      await answer({ keys: apiKeysOf(credentials) })
    })
    .catch(() => answer({ error: 'The key reader could not start.' }))
    .finally(() => app.exit(0))
  return true
}

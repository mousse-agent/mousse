/**
 * A dictation paste puts back the person's clipboard as it was (src/main/clipboard/systemClipboard.ts): text, HTML,
 * RTF, a picture and, on Windows and macOS, a bookmark come back the same after the module keeps them, writes the
 * dictated text and restores: every listed type, OS formats included, and every value. A Windows clipboard marked
 * private (its text and marker written at once, as a password manager does) is never kept. A real Electron app and the real
 * system clipboard, put back after.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { OFF_THE_DESKTOP } from './support/offTheDesktop'

type Formats = { types: string[] } & Record<string, unknown>
type Case = { snapshot: boolean; ours: boolean; before: Formats; after: Formats }

/**
 * The OS formats a restore adds that the person's copy lacked. macOS makes HTML from RTF when asked for it; the
 * snapshot keeps that HTML and the restore writes it, so macOS lists its own HTML type beside it (Electron 43's restore
 * wrote the same HTML; its list of formats just never showed OS types). Every value still comes back the same.
 */
const restoreAdds: Partial<Record<NodeJS.Platform, Record<string, string[]>>> = {
  darwin: { rtf: ['electron application/osclipboard;format="Apple HTML pasteboard type"'] },
}

it('keeps, replaces and puts back the real clipboard whole, and never keeps a private one', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-clipboard-roundtrip-'))
  let child: ChildProcess | undefined
  try {
    await build({ entryPoints: [resolve('tests/fixtures/clipboard-roundtrip/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_CLIPBOARD_ROUNDTRIP_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    const code = await new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(code, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Record<string, Case> & { private?: { marked: boolean; snapshot: boolean } }
    const names = ['text', 'html', 'rtf', 'png', ...(process.platform === 'linux' ? [] : ['bookmark'])]
    // Every case at once, so one run shows every difference.
    const found = Object.fromEntries(names.map((name) => [name, evidence[name]]))
    for (const name of names) {
      const { snapshot, ours, before } = found[name]!
      expect({ name, snapshot, ours }).toEqual({ name, snapshot: true, ours: true })
      expect(before, `${name} was written`).not.toMatchObject({ types: [] })
    }
    const added = (name: string) => restoreAdds[process.platform]?.[name] ?? []
    const after = (name: string) => ({ ...found[name]!.after, types: found[name]!.after.types.filter((type) => !added(name).includes(type)) })
    expect(Object.fromEntries(names.map((name) => [name, after(name)]))).toEqual(Object.fromEntries(names.map((name) => [name, found[name]!.before])))
    if (process.platform === 'win32') expect(evidence.private).toEqual({ marked: true, snapshot: false })
  } finally {
    if (child && child.exitCode === null) child.kill()
    rmSync(directory, { recursive: true, force: true })
  }
}, 60000)

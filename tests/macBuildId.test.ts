import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import afterPack from '../scripts/after-pack.mjs'

const ARM64 = 0x0100000c
const X64 = 0x01000007
const LC_UUID = 0x1b
const UUID_AT = 32 + 16 + 8

/** A hand-authored 64-bit Mach-O: header, a 16-byte load command, the build ID command, then code. */
function launcher({ cpu = ARM64, command = LC_UUID, fill = 0x11 } = {}): Buffer {
  const file = Buffer.alloc(0x100, fill)
  file.writeUInt32LE(0xfeedfacf, 0)
  file.writeUInt32LE(cpu, 4)
  file.writeUInt32LE(2, 16)
  file.writeUInt32LE(40, 20)
  file.writeUInt32LE(0x2a, 32)
  file.writeUInt32LE(16, 36)
  file.writeUInt32LE(command, 48)
  file.writeUInt32LE(24, 52)
  return file
}

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

async function packaged(file: Buffer, appId = 'com.ryspa.mousse'): Promise<Buffer> {
  dir ??= mkdtempSync(join(tmpdir(), 'mousse-mac-build-id-'))
  const executable = join(dir, 'Mousse.app', 'Contents', 'MacOS', 'Mousse')
  mkdirSync(dirname(executable), { recursive: true })
  writeFileSync(executable, file)
  await afterPack({ electronPlatformName: 'darwin', appOutDir: dir, packager: { appInfo: { productFilename: 'Mousse', id: appId } } })
  return readFileSync(executable)
}
const buildId = (file: Buffer) => file.subarray(UUID_AT, UUID_AT + 16).toString('hex')

// On a Mac the hook also runs the real codesign, which refuses these hand-authored files.
describe.skipIf(process.platform === 'darwin')('the build ID of the packaged macOS app', () => {
  // Pinned: another value makes macOS meet a new program. From `printf 'com.ryspa.mousse\0<cpu>' | sha256sum`,
  // with the version and variant bits of a UUID set.
  it.each([
    { name: 'arm64', cpu: ARM64, id: '13318a75e6f18734aa8bf1632ac4f0eb' },
    { name: 'x64', cpu: X64, id: '6129a23b40a2850c8369b7130833d657' }
  ])('is the same for every version and Electron on $name, and nothing else in the file changes', async ({ cpu, id }) => {
    for (const fill of [0x11, 0x22]) {
      const before = launcher({ cpu, fill })
      const after = await packaged(before)
      expect(buildId(after)).toBe(id)
      before.write(id, UUID_AT, 'hex')
      expect(after.equals(before)).toBe(true)
    }
  })

  it('differs for an app with another bundle id', async () => {
    expect(buildId(await packaged(launcher(), 'com.ryspa.mousse.cli'))).not.toBe(buildId(await packaged(launcher())))
  })

  it.each([
    { name: 'no build ID', file: launcher({ command: 0x2b }) },
    { name: 'several processor types in one file', file: Buffer.concat([Buffer.from('cafebabe', 'hex'), launcher()]) }
  ])('stops the build for an executable with $name', async ({ file }) => {
    await expect(packaged(file)).rejects.toThrow()
  })
})

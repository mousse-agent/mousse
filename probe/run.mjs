// Builds the page, writes the sounds, and runs every probe in turn.
import { spawnSync } from 'node:child_process'; import { writeFileSync, mkdtempSync } from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { createRequire } from 'node:module'
const here = import.meta.dirname, dir = mkdtempSync(path.join(os.tmpdir(), 'capture-probe-')), RATE = 48_000
const wav = (name, seconds, loud) => { const data = Buffer.alloc(seconds * RATE * 2); for (let i = 0; i < seconds * RATE; i++) data.writeInt16LE(Math.round(loud(i / RATE) * 0.4 * 32767 * Math.sin(2 * Math.PI * 440 * i / RATE)), i * 2)
  const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40)
  const file = path.join(dir, name); writeFileSync(file, Buffer.concat([h, data])); return file }
const tone = wav('tone.wav', 120, () => 1), bursts = wav('bursts.wav', 120, (t) => (t % 12.8 < 12 ? 1 : 0))
const electron = createRequire(import.meta.url)('electron'), load = () => os.loadavg()[0].toFixed(1), extra = (process.env.PROBE_ARGS ?? '').split(' ').filter(Boolean)
const fake = (file) => ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${file}`]
const only = (process.env.ONLY ?? 'buffers').split(',')
let bad = 0
for (const [title, name, seconds, args] of [['one alone, window hidden', 'buffers', 12, []], ['one alone, window shown', 'buffers', 12, ['--shown']], ['a made-up microphone', 'capture', 60, fake(tone)], ['its own sound system', 'system', 30, []], ['filtered', 'filtered', 10, fake(tone)], ['pieces', 'pieces', 40, fake(bursts)], ...(process.env.CI ? [['the real microphone', 'real', 5, []]] : [])]) {
  if (only && !only.includes(name)) continue
  const { stdout, stderr, status, signal } = spawnSync(electron, [...extra, `--user-data-dir=${path.join(dir, 'data')}`, ...args, here], { encoding: 'utf8', timeout: 400_000, killSignal: 'SIGKILL', env: { ...process.env, PROBE: name, SECONDS_: String(seconds) } })
  const lines = stdout.split('\n').filter((line) => /^(RESULT|LOG) /.test(line)), result = lines.find((line) => line.startsWith('RESULT'))
  console.log(`\n=== ${process.platform}: ${title}: ${status === 0 ? 'good' : `BAD (${status ?? signal})`}, load ${load()}`); console.log(result ? JSON.stringify(JSON.parse(result.slice(7)), null, 1).replace(/\n\s{3,}/g, ' ') : `no result\n${stderr.slice(-1500)}`)
  for (const line of lines.filter((each) => each !== result)) console.log('  ' + line.slice(0, 300))
  if (status !== 0) bad++
}
process.exit(bad ? 1 : 0)

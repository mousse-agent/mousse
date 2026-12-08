// Bake the pill's pets: node source/bake-pets.mjs  (from docs/plans/mockups/pill-ui)
// Renders the shipped clay-mouse shader (assets/pet-live.js, built from src/renderer/components/bots/face and
// source/pet/pillPoses.ts) in a GPU headless Chrome at fixed time steps with seeded randomness, and writes
// assets/pets/<id>.webp (a horizontal strip of frames), assets/pets/<id>-still.webp (the settled pose, for
// reduced motion) and assets/pets.css (one class per strip, played with steps()).
import { writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './cdp.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'assets/pets')
const scratch = '/tmp/pill-ui-scratch/bake'
mkdirSync(out, { recursive: true }); mkdirSync(scratch, { recursive: true })

const PET = { colour: 'purple', accessory: 'headphones' }
const LOOP = { idle: [6, 10], working: [3.8, 12], needs_you: [3, 12], stuck: [4.5, 12], paused: [3.93, 8], happy: [3, 12], listening: [3.2, 12], hearing: [3.6, 12], thinking: [4, 12], speaking: [5.6, 12] }
const jobs = []
for (const state of Object.keys(LOOP)) jobs.push({ id: `pet-${state}`, look: PET, state, px: 144, view: 'head' })
for (const state of ['idle', 'listening', 'speaking', 'paused']) jobs.push({ id: `petfull-${state}`, look: PET, state, px: 200, view: 'full' })
// A few other looks for the "pet" choices on the directions page and the overview.
const OTHERS = [['coral', 'none'], ['teal', 'glasses'], ['yellow', 'beanie'], ['blue', 'cap'], ['pink', 'bow_tie'], ['green', 'scarf']]
for (const [colour, accessory] of OTHERS) jobs.push({ id: `alt-${colour}`, look: { colour, accessory }, state: 'idle', px: 144, view: 'head' })
jobs.push({ id: 'alt-mousse', look: { colour: 'purple', accessory: 'none', kind: 'mousse' }, state: 'idle', px: 144, view: 'head' })

writeFileSync(join(scratch, 'bake.html'), `<!doctype html><body><script src="file://${root}/assets/pet-live.js"></script></body>`)
const c = await launch({ port: 9533, flags: ['--enable-gpu', '--use-gl=angle', '--use-angle=gl-egl'] })
try {
  await c.send('Page.navigate', { url: `file://${scratch}/bake.html` })
  for (let i = 0; i < 40 && !(await c.ev('!!window.MoussePet').catch(() => false)); i++) await new Promise((r) => setTimeout(r, 150))
  console.log('renderer:', await c.ev(`MoussePet.createPetGl(document.createElement('canvas')).renderer`))
  let css = `/* Pill pets: baked frames of the shipped clay-mouse shader (source/bake-pets.mjs). Each state is a loop. */
.pet { display: block; flex-shrink: 0; background-repeat: no-repeat; background-position: 0 0; }
@keyframes pet-play { from { background-position-x: 0%; } to { background-position-x: 100%; } }
.reduced .pet, .pet.still { animation: none !important; background-size: 100% 100% !important; }
@media (prefers-reduced-motion: reduce) { .pet { animation: none !important; background-size: 100% 100% !important; } }
`
  const meta = {}
  for (const job of jobs) {
    const [secs, fps] = LOOP[job.state]
    const r = await c.ev(`(() => {
      const P = MoussePet, job = ${JSON.stringify(job)}, secs = ${secs}, fps = ${fps}
      let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
      const px = job.px, n = Math.round(secs * fps), look = P.normalizeBotLook(job.look)
      const cv = document.createElement('canvas'); cv.width = cv.height = px
      const g = P.createPetGl(cv)
      const strip = document.createElement('canvas'); strip.width = px * n; strip.height = px
      const sx = strip.getContext('2d')
      const m = new P.PillMotion(job.state, rnd, 3)
      for (let t = -2; t < 0; t += 1 / fps) m.frame(t, 1 / fps)
      for (let i = 0; i < n; i++) {
        const o = m.frame(i / fps, 1 / fps)
        g.clear(); g.draw(0, 0, px, P.faceUniforms(look, o, { view: job.view, size: px / 2, samples: 2 }))
        sx.drawImage(cv, i * px, 0)
      }
      const still = new P.PillMotion(job.state, () => 0.5, 3).frame(0.6, 0, true)
      g.clear(); g.draw(0, 0, px, P.faceUniforms(look, still, { view: job.view, size: px / 2, samples: 2 }))
      return { n, strip: strip.toDataURL('image/png'), still: cv.toDataURL('image/png') }
    })()`)
    for (const [suffix, data, q] of [['', r.strip, '80'], ['-still', r.still, '88']]) {
      const png = join(scratch, `${job.id}${suffix}.png`)
      writeFileSync(png, Buffer.from(data.split(',')[1], 'base64'))
      execFileSync('magick', [png, '-quality', q, '-define', 'webp:alpha-quality=90', '-define', 'webp:method=6', join(out, `${job.id}${suffix}.webp`)])
      rmSync(png)
    }
    css += `.pet-${job.id.replace(/^pet-/, '')} { background-image: url(pets/${job.id}.webp); background-size: ${r.n * 100}% 100%; animation: pet-play ${secs}s steps(${r.n}, jump-none) infinite; }\n`
    css += `.reduced .pet-${job.id.replace(/^pet-/, '')}, .pet-${job.id.replace(/^pet-/, '')}.still { background-image: url(pets/${job.id}-still.webp); }\n`
    css += `@media (prefers-reduced-motion: reduce) { .pet-${job.id.replace(/^pet-/, '')} { background-image: url(pets/${job.id}-still.webp); } }\n`
    meta[job.id] = { frames: r.n, secs, look: job.look, state: job.state, view: job.view }
    process.stdout.write(`${job.id}(${r.n}) `)
  }
  writeFileSync(join(root, 'assets/pets.css'), css)
  writeFileSync(join(out, 'pets.json'), JSON.stringify(meta, null, 1))
  console.log('\nbaked', jobs.length)
} finally { await c.close() }

// Bake the faces of the person's own bots for page 10: node source/bake-bots.mjs  (from docs/plans/mockups/pill-ui)
// Same renderer and timing as bake-pets.mjs (the shipped clay-mouse shader in assets/pet-live.js, GPU headless
// Chrome, seeded randomness), but it writes to assets/bots/ and assets/bots.css so pages 00–06 keep their assets.
// The default bot (Mousse, purple with headphones) is the pill's original pet: assets/pets/pet-*.webp.
import { writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './cdp.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'assets/bots')
const scratch = '/tmp/pill10-scratch/bake'
mkdirSync(out, { recursive: true }); mkdirSync(scratch, { recursive: true })

const BOTS = {
  inbox: { colour: 'teal', accessory: 'glasses' },
  chef: { colour: 'orange', accessory: 'chef_hat', kind: 'mousse', eyes: 'code' },
}
const LOOP = { idle: [6, 10], working: [3.8, 12], needs_you: [3, 12], happy: [3, 12], stuck: [4.5, 12], paused: [3.93, 8], listening: [3.2, 12], thinking: [4, 12], speaking: [5.6, 12] }
const jobs = []
for (const [bot, look] of Object.entries(BOTS)) for (const state of Object.keys(LOOP)) jobs.push({ id: `${bot}-${state}`, look, state, px: 144, view: 'head' })

writeFileSync(join(scratch, 'bake.html'), `<!doctype html><body><script src="file://${root}/assets/pet-live.js"></script></body>`)
const c = await launch({ port: 9534, flags: ['--enable-gpu', '--use-gl=angle', '--use-angle=gl-egl', '--ignore-gpu-blocklist'] })
try {
  await c.send('Page.navigate', { url: `file://${scratch}/bake.html` })
  for (let i = 0; i < 40 && !(await c.ev('!!window.MoussePet').catch(() => false)); i++) await new Promise((r) => setTimeout(r, 150))
  console.log('renderer:', await c.ev(`MoussePet.createPetGl(document.createElement('canvas')).renderer`))
  let css = `/* Page 10: faces of the person's own bots, baked from the shipped clay-mouse shader (source/bake-bots.mjs).
   Use with .pet, e.g. <span class="pet pet-inbox-idle">. */\n`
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
    const k = `.pet-${job.id}`
    css += `${k} { background-image: url(bots/${job.id}.webp); background-size: ${r.n * 100}% 100%; animation: pet-play ${secs}s steps(${r.n}, jump-none) infinite; }\n`
    css += `.reduced ${k}, ${k}.still { background-image: url(bots/${job.id}-still.webp); }\n`
    css += `@media (prefers-reduced-motion: reduce) { ${k} { background-image: url(bots/${job.id}-still.webp); } }\n`
    meta[job.id] = { frames: r.n, secs, look: job.look, state: job.state, view: job.view }
    process.stdout.write(`${job.id}(${r.n}) `)
  }
  writeFileSync(join(root, 'assets/bots.css'), css)
  writeFileSync(join(out, 'bots.json'), JSON.stringify(meta, null, 1))
  console.log('\nbaked', jobs.length)
} finally { await c.close() }

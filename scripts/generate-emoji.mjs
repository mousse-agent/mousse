#!/usr/bin/env node
// Writes src/renderer/assets/emoji.json, the emoji the composer's `:name` strip searches, from an unpacked
// `emojibase-data` package: `npm pack emojibase-data@18.0.0`, unpack it, then
// `node scripts/generate-emoji.mjs <folder>/package`.
// A row is [emoji, names, tags]: names are GitHub's shortcodes and then the emoji's own name, space separated.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Newer emoji show as an empty box on computers whose emoji font is a year or two old. */
const NEWEST_EMOJI_VERSION = 15.1
/** Skin tones and hair on their own, not emoji a person writes. */
const COMPONENT_GROUP = 2

const source = process.argv[2]
if (!source) throw new Error('Pass the unpacked emojibase-data package folder.')
const read = (file) => JSON.parse(readFileSync(join(source, 'en', file), 'utf8'))
const shortcodes = read('shortcodes/github.json')
const key = (name) => name.toLowerCase().replace(/[’'.,:“”"()!]/g, '').replace(/[\s-]+/g, '_')

const rows = read('data.json')
  .filter((entry) => entry.group !== undefined && entry.group !== COMPONENT_GROUP && entry.version <= NEWEST_EMOJI_VERSION)
  .sort((a, b) => a.order - b.order)
  .map((entry) => {
    const names = new Set([...[shortcodes[entry.hexcode] ?? []].flat(), entry.label].map(key))
    const tags = new Set((entry.tags ?? []).map(key).filter((tag) => tag && !names.has(tag)))
    return [entry.emoji, [...names].join(' '), [...tags].join(' ')]
  })

const target = new URL('../src/renderer/assets/emoji.json', import.meta.url)
writeFileSync(target, `[\n${rows.map((row) => JSON.stringify(row)).join(',\n')}\n]\n`)
console.log(`${rows.length} emoji`)

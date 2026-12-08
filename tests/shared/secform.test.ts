/**
 * `/secform` read in the composer: a count gives blank fields, a plain-words list gives named, typed fields, and
 * nothing else is taken for the command.
 *
 * Inputs: no argument, a count (0, 1, 3, past the cap), a list with commas / "and" / "&", a leading "for", a count and
 * a list, plain words (email, username), API keys typed joined, spaced or with "api", keys that are not API keys
 * (ssh key), a name typed as a key name, repeats, punctuation, case of the command, other commands and plain text.
 */
import { describe, expect, it } from 'vitest'
import { parseSecform, SECFORM_MAX_FIELDS } from '../../src/shared/secform'

const shape = (text: string) => parseSecform(text)?.fields.map((field) => [field.name, field.masked ? 'masked' : 'plain'])

describe('parseSecform', () => {
  it.each([
    ['/secform', 1],
    ['/secform 3', 3],
    ['/secform 1', 1],
    ['/secform 0', 1],
    ['/SECFORM 2', 2],
    ['/secform 500', SECFORM_MAX_FIELDS]
  ])('%s opens %i blank masked field(s)', (text, count) => {
    const fields = parseSecform(text)?.fields
    expect(fields).toHaveLength(count)
    expect(fields?.every((field) => field.name === '' && field.label === '' && field.masked)).toBe(true)
  })

  it.each([
    [
      '/secform for email, password and openrouterkey',
      [
        ['EMAIL', 'plain'],
        ['PASSWORD', 'masked'],
        ['OPENROUTER_API_KEY', 'masked']
      ]
    ],
    ['/secform email & password.', [['EMAIL', 'plain'], ['PASSWORD', 'masked']]],
    ['/secform for openrouter key', [['OPENROUTER_API_KEY', 'masked']]],
    ['/secform for OpenRouter API key', [['OPENROUTER_API_KEY', 'masked']]],
    ['/secform for github token, username', [['GITHUB_TOKEN', 'masked'], ['USERNAME', 'plain']]],
    ['/secform for ssh key', [['SSH_KEY', 'masked']]],
    ['/secform for DB_PASS', [['DB_PASS', 'masked']]],
    ['/secform for password, password', [['PASSWORD', 'masked'], ['PASSWORD_2', 'masked']]],
    ['/secform for host; port; api key', [['HOST', 'plain'], ['PORT', 'plain'], ['API_KEY', 'masked']]],
    ['/secform 3 for email', [['EMAIL', 'plain'], ['', 'masked'], ['', 'masked']]]
  ])('%s names and types each field', (text, expected) => {
    expect(shape(text)).toEqual(expected)
  })

  it('labels the fields in plain words', () => {
    expect(parseSecform('/secform for email, password and openrouterkey')?.fields.map((field) => field.label)).toEqual([
      'Email',
      'Password',
      'Openrouter API key'
    ])
  })

  it('caps a long list', () => {
    const list = Array.from({ length: 30 }, (_, i) => `field${i}`).join(', ')
    expect(parseSecform(`/secform for ${list}`)?.fields).toHaveLength(SECFORM_MAX_FIELDS)
  })

  it.each(['/secformx', '/secrets 3', 'secform 3', 'please /secform 3', ''])('%j is not the command', (text) => {
    expect(parseSecform(text)).toBeNull()
  })
})

import { describe, expect, it } from 'vitest'
import { maskEmail } from '../../src/shared/maskEmail'

describe('maskEmail', () => {
  it.each([
    ['alice@gmail.com', 'al•••@g•••.com'],
    ['alice.smith@mail.example.co.uk', 'al•••@m•••.uk'],
    ['bob@x.org', 'b•••@x•••.org'],
    ['al@gmail.com', 'a•••@g•••.com'],
    ['a@gmail.com', '•••@g•••.com'],
    ['root@localhost', 'ro•••@l•••'],
    ['zoë.müller@exämple.de', 'zo•••@e•••.de'],
    ['用户名字@例子.中国', '用户•••@例•••.中国'],
    ['a+b@c@example.com', 'a+•••@e•••.com']
  ])('masks %s as %s', (email, masked) => {
    expect(maskEmail(email)).toBe(masked)
  })

  it.each(['', 'no-at-sign', '@example.com', 'name@'])('masks %j whole', (text) => {
    expect(maskEmail(text)).toBe('•••')
  })

  it('never contains the whole local part or domain', () => {
    for (const email of ['alice@gmail.com', 'xy@ab.io', 'longname@sub.domain.example.com']) {
      const [local, domain] = email.split('@')
      const masked = maskEmail(email)
      expect(masked).not.toContain(local)
      expect(masked).not.toContain(domain)
    }
  })
})

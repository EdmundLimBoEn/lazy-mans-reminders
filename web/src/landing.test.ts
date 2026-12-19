import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const html = readFileSync(new URL('../../landing/index.html', import.meta.url), 'utf8')

it('links the landing page to the released iOS app without a coming-soon placeholder', () => {
  expect(html).toMatch(/<a\b[^>]*href="https:\/\/apps\.apple\.com\/app\/id6799138197"[^>]*>/)
  expect(html).not.toMatch(/coming\s+soon/i)
})

it('keeps the landing page link-only under its Pages policy', () => {
  const headers = readFileSync(new URL('../../landing/_headers', import.meta.url), 'utf8')
  const rule = headers.split(/\n(?=\S)/).find(block => block.startsWith('/*\n'))
  const csp = rule?.match(/^\s+Content-Security-Policy: (.+)$/mi)?.[1].split(';').map(value => value.trim())
  const permissions = rule?.match(/^\s+Permissions-Policy: (.+)$/mi)?.[1].split(',').map(value => value.trim())
  expect(csp).toEqual(expect.arrayContaining(["base-uri 'none'", "form-action 'none'", "object-src 'none'"]))
  expect(permissions).toEqual(expect.arrayContaining(['camera=()', 'geolocation=()', 'microphone=()']))
  expect(html).not.toMatch(/<(?:base|form|object|embed)\b/i)
  expect(html).toMatch(/<a\b[^>]*href="https:\/\/app\.notepads\.dev\/?"/)
})

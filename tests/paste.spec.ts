import { describe, expect, it } from 'vitest'

import { isSafeLinkDestination, sanitizePastedHtml } from '../src/adapters/milkdown/plugins'

describe('safe HTML paste', () => {
  it('keeps supported semantics and strips active or remote content', () => {
    const fragment = sanitizePastedHtml(`
      <h4 class="visual">Unsupported heading</h4>
      <p style="color:red" onclick="alert(1)"><strong>Kept</strong></p>
      <img src="https://example.com/remote.png" alt="Useful alt">
      <table><tr><th>A</th><th>B</th></tr><tr><td>one</td><td>two</td></tr></table>
      <script>alert('never')</script>
      <a href="javascript:alert(1)">unsafe</a>
      <a href="/local">safe</a>
    `)

    const host = document.createElement('div')
    host.append(fragment)
    expect(host.querySelector('h4, img, table, script, style')).toBeNull()
    expect(host.querySelector('p')?.textContent).toContain('Unsupported heading')
    expect(host.querySelector('strong')?.textContent).toBe('Kept')
    expect(host.textContent).toContain('Useful alt')
    expect(host.textContent).toContain('A\tB')
    expect(host.textContent).toContain('one\ttwo')
    expect(host.querySelector('a[href^="javascript"]')).toBeNull()
    expect(host.querySelector('a[href="/local"]')).not.toBeNull()
    expect(host.querySelector('[style], [onclick], [class]')).toBeNull()
  })
})

describe('link destination validation', () => {
  it.each([
    '/chapter.md',
    '../chapter.md',
    '#section',
    'mailto:writer@example.com',
    'https://example.com',
    'custom+scheme:value',
  ])('accepts %s', (href) => expect(isSafeLinkDestination(href)).toBe(true))

  it.each([
    '',
    '//example.com',
    'javascript:alert(1)',
    'data:text/html,unsafe',
    'with space',
    'line\nbreak',
  ])('rejects %s', (href) => expect(isSafeLinkDestination(href)).toBe(false))
})

import { describe, expect, it } from 'vitest'

import config from '../src-tauri/tauri.conf.json'

const { csp, devCsp } = config.app.security

describe('Content Security Policy', () => {
  it('lets release builds connect only to the app itself and Tauri IPC', () => {
    const connectSrc = csp.split('; ').find((directive) => directive.startsWith('connect-src '))
    expect(connectSrc).toBe("connect-src 'self' ipc: http://ipc.localhost")
    expect(csp).not.toMatch(/\bwss?:/)
  })

  // The two policies are separate strings, so a change to one is easy to miss in the other.
  it('differs in development only by the dev server websocket', () => {
    expect(devCsp.replace(/ ws:\/\/(localhost|127\.0\.0\.1):\d+/g, '')).toBe(csp)
  })
})

describe('windows', () => {
  it('starts with one, under the label by which the app knows it', () => {
    expect(config.app.windows).toHaveLength(1)
    // Tauri's default label, "main", applies.
    expect(config.app.windows[0]).not.toHaveProperty('label')
  })
})

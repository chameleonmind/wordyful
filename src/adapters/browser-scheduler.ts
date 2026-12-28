import type { Scheduler } from '../domain/contracts'

export class BrowserScheduler implements Scheduler {
  now(): number {
    return Date.now()
  }

  setTimer(callback: () => void, delay: number): unknown {
    return window.setTimeout(callback, delay)
  }

  clearTimer(handle: unknown): void {
    window.clearTimeout(handle as number)
  }

  nextFrame(callback: () => void): void {
    requestAnimationFrame(() => callback())
  }
}

import type { Scheduler } from '../../domain/contracts'

/** Time stands still until `advance` moves it, and frames wait for `runFrame`. */
export class InMemoryScheduler implements Scheduler {
  private time = 0
  private lastHandle = 0
  private readonly timers = new Map<number, { due: number; callback: () => void }>()
  private frame: (() => void)[] = []

  get pendingTimers(): number {
    return this.timers.size
  }

  now(): number {
    return this.time
  }

  setTimer(callback: () => void, delay: number): unknown {
    this.lastHandle += 1
    this.timers.set(this.lastHandle, { due: this.time + Math.max(0, delay), callback })
    return this.lastHandle
  }

  clearTimer(handle: unknown): void {
    this.timers.delete(handle as number)
  }

  nextFrame(callback: () => void): void {
    this.frame.push(callback)
  }

  /** Runs the timers that come due in order, including those set by an earlier one. */
  advance(milliseconds: number): void {
    const end = this.time + milliseconds
    for (;;) {
      const [next] = [...this.timers]
        .filter(([, { due }]) => due <= end)
        .sort(([, a], [, b]) => a.due - b.due)
      if (!next) break
      const [handle, { due, callback }] = next
      this.timers.delete(handle)
      this.time = due
      callback()
    }
    this.time = end
  }

  /** Runs the callbacks waiting for a frame. One they request waits for the frame after. */
  runFrame(): void {
    const callbacks = this.frame
    this.frame = []
    callbacks.forEach((callback) => callback())
  }
}

import type { FormatMenu, FormatMenuState, FormattingId, Unsubscribe } from '../../domain/contracts'

/** Remembers what the menu would look like, and lets tests choose from it. */
export class InMemoryFormatMenu implements FormatMenu {
  /** Everything it was asked to show, in order. */
  readonly shown: FormatMenuState[] = []
  private handler?: (id: FormattingId) => void

  async show(state: FormatMenuState): Promise<void> {
    this.shown.push(state)
  }

  onChoose(handler: (id: FormattingId) => void): Unsubscribe {
    this.handler = handler
    return () => {
      this.handler = undefined
    }
  }

  choose(id: FormattingId): void {
    this.handler?.(id)
  }
}

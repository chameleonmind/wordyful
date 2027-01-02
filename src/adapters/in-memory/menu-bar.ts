import type { MenuBar, MenuItemId, MenuState, Unsubscribe } from '../../domain/contracts'

/** Remembers what the menu would look like, and lets tests choose from it. */
export class InMemoryMenuBar implements MenuBar {
  /** Everything it was asked to show, in order. */
  readonly shown: MenuState[] = []
  private handler?: (id: MenuItemId) => void

  async show(state: MenuState): Promise<void> {
    this.shown.push(state)
  }

  onChoose(handler: (id: MenuItemId) => void): Unsubscribe {
    this.handler = handler
    return () => {
      this.handler = undefined
    }
  }

  choose(id: MenuItemId): void {
    this.handler?.(id)
  }
}

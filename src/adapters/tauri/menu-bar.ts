import { Channel, invoke } from '@tauri-apps/api/core'

import type { MenuBar, MenuItemId, MenuState, Unsubscribe } from '../../domain/contracts'

export class TauriMenuBar implements MenuBar {
  async show(items: MenuState): Promise<void> {
    await invoke('set_menu_items', { items })
  }

  onChoose(handler: (id: MenuItemId) => void): Unsubscribe {
    let disposed = false
    const onChoose = new Channel<MenuItemId>((id) => {
      if (!disposed) handler(id)
    })
    void invoke('register_menu_handler', { onChoose })
    return () => {
      disposed = true
    }
  }
}

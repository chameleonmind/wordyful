import { Channel, invoke } from '@tauri-apps/api/core'

import type {
  FormatMenu,
  FormatMenuItemId,
  FormatMenuState,
  Unsubscribe,
} from '../../domain/contracts'

export class TauriFormatMenu implements FormatMenu {
  async show(items: FormatMenuState): Promise<void> {
    await invoke('set_format_menu_items', { items })
  }

  onChoose(handler: (id: FormatMenuItemId) => void): Unsubscribe {
    let disposed = false
    const onChoose = new Channel<FormatMenuItemId>((id) => {
      if (!disposed) handler(id)
    })
    void invoke('register_format_menu_handler', { onChoose })
    return () => {
      disposed = true
    }
  }
}

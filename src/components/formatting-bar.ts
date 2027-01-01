import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { isFormattingBarShortcut } from '../domain/formatting'

import type { Ref } from 'vue'
import type { EditorPort, Unsubscribe } from '../domain/contracts'

/** What the shortcut needs of the bar on the page. */
interface Bar {
  focus: () => Promise<void>
  hasFocus: () => boolean
}

/** Shows the formatting bar when the writer asks for it, and until they go on. */
export function useFormattingBar(options: {
  editor: EditorPort
  bar: Readonly<Ref<Bar | undefined>>
  /** Whether nothing is in front of the text. The bar goes as soon as this is no longer so. */
  allowed: () => boolean
  /** Has its controls look at the text now. */
  refresh: () => void
}) {
  const { editor, bar, allowed, refresh } = options
  const shown = ref(false)
  let subscriptions: Unsubscribe[] = []

  function show() {
    if (!allowed() || !editor.acceptsCommands()) return
    refresh()
    shown.value = true
  }

  function close() {
    if (!shown.value) return
    shown.value = false
    const hadFocus = bar.value?.hasFocus()
    editor.setControlsFocused(false)
    // Whatever takes the place of the bar takes the focus from there.
    if (hadFocus) editor.focus()
  }

  async function onRequest() {
    if (bar.value?.hasFocus()) {
      close()
      return
    }
    show()
    await nextTick()
    await bar.value?.focus()
  }

  /**
   * macOS selects up to the line above with the keys of the shortcut. WebKit does so in the text
   * also when something else has the focus, and then takes the focus there.
   */
  function onKeyDown(event: KeyboardEvent) {
    if (isFormattingBarShortcut(event)) event.preventDefault()
  }

  watch(allowed, (isAllowed) => {
    if (!isAllowed) close()
  })

  onMounted(() => {
    document.addEventListener('keydown', onKeyDown)
    subscriptions = [
      editor.onPointerSelection(show),
      editor.onFormattingBarRequest(() => void onRequest()),
      editor.onSelectionDone(close),
      editor.onLinkRequest((request) => {
        if (request) close()
      }),
      // For example because something else on the page was clicked.
      editor.onCommandStateChange(() => {
        if (!editor.acceptsCommands()) close()
      }),
    ]
  })
  onBeforeUnmount(() => {
    document.removeEventListener('keydown', onKeyDown)
    subscriptions.forEach((unsubscribe) => unsubscribe())
  })

  return { shown, close }
}

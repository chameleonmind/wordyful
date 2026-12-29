import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { $prose } from '@milkdown/kit/utils'

import { isDeletionKey, isTypedCharacter, isTypewriterInsertion } from './typewriter'

/** Whether an input event is about typing or deleting. Cutting and dragging text are neither. */
function isTyping(inputType: string): boolean {
  if (inputType === 'deleteByCut' || inputType === 'deleteByDrag') return false
  return inputType.startsWith('delete') || isTypewriterInsertion(inputType)
}

/** Whether a key press deletes or breaks a line, so that ProseMirror may handle it itself. */
function isTypingKey(event: KeyboardEvent): boolean {
  return event.key === 'Enter' || isDeletionKey(event)
}

/** Calls `onTyping` when the writer types or deletes text, by whatever means. */
export function createTypingPlugin(onTyping: () => void) {
  return $prose(() => {
    /** Whether a change to the document now comes from typing. */
    let typing = false
    const expectChange = () => {
      typing = true
      window.setTimeout(() => (typing = false), 0)
    }
    return new Plugin({
      key: new PluginKey('wordyful-typing'),
      props: {
        handleDOMEvents: {
          beforeinput: (_view, event) => {
            const { inputType, isComposing } = event as InputEvent
            if (!isTyping(inputType)) return false
            // The document may only follow once the composition is over.
            if (isComposing) onTyping()
            else expectChange()
            return false
          },
          // The browser sends no `beforeinput` for what ProseMirror does itself: these keys in
          // some places, and a character that replaces a selection across blocks.
          keydown: (_view, event) => {
            if (isTypingKey(event)) expectChange()
            return false
          },
          keypress: (_view, event) => {
            if (isTypedCharacter(event)) expectChange()
            return false
          },
        },
      },
      view: () => ({
        update(view, previousState) {
          if (typing && !view.state.doc.eq(previousState.doc)) onTyping()
        },
      }),
    })
  })
}

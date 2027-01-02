// Runs in the page of the app that `save_path.rs` starts, which puts `ROUNDS` in front of this.
// It uses the interface as a person would and reports how long each round took.
;(() => {
  const DEBOUNCE_MS = 750
  const STEP_TIMEOUT_MS = 15_000

  /** Every IPC command since the last edit, in the order they were sent. */
  let commands = []

  // Tauri sends each command with `fetch`. Its own `invoke` cannot be replaced.
  const send = window.fetch
  window.fetch = async (url, options) => {
    const command = { name: String(url).split('/').pop(), startedAt: performance.now() }
    commands.push(command)
    const response = await send(url, options)
    for (const read of ['arrayBuffer', 'json', 'text']) {
      response[read] = async () => {
        const body = await Response.prototype[read].call(response)
        command.finishedAt = performance.now()
        return body
      }
    }
    return response
  }

  function withTimeout(what, start) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for ${what}.`)),
        STEP_TIMEOUT_MS,
      )
      start((value) => {
        clearTimeout(timer)
        resolve(value)
      })
    })
  }

  /** Resolves to the first truthy result of `check`, which runs after each change to the page. */
  function until(what, check) {
    return withTimeout(what, (resolve) => {
      const observer = new MutationObserver(settle)
      function settle() {
        const result = check()
        if (!result) return
        observer.disconnect()
        resolve(result)
      }
      observer.observe(document, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      })
      settle()
    })
  }

  const nextFrame = () => withTimeout('a frame; keep the window visible', requestAnimationFrame)
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const status = () => document.querySelector('.document-status')?.textContent.trim()

  /** Resolves once the document with this title can be edited, to its editor. */
  function shown(title) {
    return until(`“${title}” to open`, () => {
      const editor = document.querySelector('.ProseMirror[contenteditable="true"]')
      return status() === 'Saved' && editor?.firstElementChild?.textContent === title && editor
    })
  }

  async function open(path, title) {
    // Without an open document it is there already.
    if (!document.querySelector('.documents-screen'))
      document.querySelector('.documents-trigger').click()
    const entry = await until(`${path} on the documents screen`, () =>
      document.querySelector(`[data-entry-path="${path}"]`),
    )
    const startedAt = performance.now()
    entry.click()
    const editor = await shown(title)
    await nextFrame()
    const loadMs = performance.now() - startedAt
    // The app still restores the scroll position and stores which document is open.
    await pause(300)
    return { editor, loadMs }
  }

  async function round() {
    await open('A short note.md', 'A short note')
    const { editor, loadMs } = await open('Large.md', 'Large document benchmark')

    const paragraph = [...editor.querySelectorAll(':scope > p')].pop()
    paragraph.scrollIntoView({ block: 'center' })
    editor.focus()
    getSelection().selectAllChildren(paragraph)
    getSelection().collapseToEnd()
    await pause(300)

    commands = []
    const typedAt = performance.now()
    // Unlike a dispatched event, this edits the page the way a key press does.
    document.execCommand('insertText', false, 'Ɇ')
    // Up to the frame, like the browser benchmark, and then until that frame is laid out.
    await nextFrame()
    const inputToFrameMs = performance.now() - typedAt
    await pause(0)
    const inputToPaintMs = performance.now() - typedAt

    await until('the edit to be noticed', () => status() !== 'Saved')
    await until('the save', () => status() === 'Saved')
    const dueAt = typedAt + DEBOUNCE_MS
    const saveMs = performance.now() - dueAt

    const [draft, write, commit] = [
      'upsert_recovery_draft',
      'atomic_write',
      'commit_successful_save',
    ].map((name) => {
      const sent = commands.filter((command) => command.name === name)
      if (sent.length !== 1 || !sent[0].finishedAt)
        throw new Error(`${name} did not cross the IPC protocol exactly once.`)
      return sent[0]
    })
    if (draft.startedAt < dueAt)
      throw new Error('The save started early. Leave the window focused while it runs.')

    return {
      loadMs,
      inputToFrameMs,
      inputToPaintMs,
      saveMs,
      serializeMs: draft.startedAt - dueAt,
      recoveryDraftMs: draft.finishedAt - draft.startedAt,
      atomicWriteMs: write.finishedAt - write.startedAt,
      countWordsMs: commit.startedAt - write.finishedAt,
      commitMs: commit.finishedAt - commit.startedAt,
    }
  }

  async function run() {
    // It has no last used document, so the app starts without one.
    await until('the workspace to open', () => document.querySelector('.documents-screen'))
    await pause(300)

    const rounds = []
    while (rounds.length < ROUNDS) rounds.push(await round())
    return { rounds }
  }

  run()
    .catch((error) => ({ error: String(error) }))
    .then((payload) =>
      window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {
        event: 'benchmark-report',
        payload,
      }),
    )
})()

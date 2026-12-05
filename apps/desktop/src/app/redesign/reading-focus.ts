/**
 * Reading focus — the desktop window gets out of the way while a turn runs.
 *
 * Two inputs, one attribute:
 *
 *  - A mutation observer watches for the transcript's per-message streaming marker
 *    (`[data-message-streaming='true']`, a hidden childless span) and sets
 *    `<html data-working-focus>` while any turn in the app is running.
 *  - Ctrl/Cmd+Shift+. pins `data-reading-focus` on or off, so the same fold can be seen and
 *    held while nothing is streaming. The keybinding wins for its own toggle; the observer never
 *    clears a pinned fold.
 *
 * The stylesheet (portal-working-focus.css) keys the fold off those two attributes, so it never
 * depends on a `:has()` walk of the whole document.
 */

const STREAMING = "[data-message-streaming='true']"
const MARKER_ATTR = 'data-message-streaming'

const root = document.documentElement

let pinned: boolean | null = null
let observed = false

function sync(): void {
  const streaming = observed && document.querySelector(STREAMING) !== null

  if (pinned !== null) {
    root.toggleAttribute('data-reading-focus', pinned)
    root.toggleAttribute('data-working-focus', pinned)

    return
  }

  root.toggleAttribute('data-working-focus', streaming)
  root.removeAttribute('data-reading-focus')
}

function start(): void {
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes' || record.type === 'childList') {
        observed = true

        break
      }
    }

    sync()
  })

  observer.observe(document.body, {
    attributeFilter: [MARKER_ATTR, 'data-slot'],
    attributes: true,
    childList: true,
    subtree: true
  })

  // The marker is mounted with the message, so the first sweep has to look once.
  observed = true
  sync()

  window.addEventListener(
    'keydown',
    event => {
      const chord = (event.ctrlKey || event.metaKey) && event.shiftKey && (event.key === '.' || event.code === 'Period')

      if (!chord) {
        return
      }

      event.preventDefault()
      const streaming = document.querySelector(STREAMING) !== null
      const next = pinned === null ? !streaming : !pinned

      pinned = next
      sync()
    },
    { capture: true }
  )

  // A window reload starts unpinned.
  window.addEventListener('pagehide', () => {
    pinned = null
  })

  // Renderer console is piped to the desktop log, which forwards warnings, so a shipped bundle can
  // be identified from outside the window: `grep '[reading-focus]' ~/.hermes/logs/desktop.log`.
  // eslint-disable-next-line no-console
  console.warn('[reading-focus] bundle v2 loaded')
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', start, { once: true })
} else {
  start()
}

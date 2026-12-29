import { h } from './dom.js'

let closeOpen = null // closes the dialog that is on screen, if any
let counter = 0

/**
 * An in-app confirmation dialog, instead of the browser's own box ("localhost says").
 * Resolves true when the person confirms, false for Cancel, Escape or a click outside.
 * Use danger: true for something that cannot be undone: Cancel then has the focus.
 *
 *   if (!(await confirmDialog({ title: 'Delete call_01?', message: '…', confirmLabel: 'Delete', danger: true }))) return
 */
export function confirmDialog({ title, message = '', confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false }) {
  if (closeOpen) closeOpen(false) // one at a time
  return new Promise((resolve) => {
    const previous = document.activeElement
    const id = `dlg${++counter}`
    const scrollBefore = document.body.style.overflow
    let done = false

    const cancelBtn = h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => finish(false) }, cancelLabel)
    const okBtn = h('button', { type: 'button', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, onclick: () => finish(true) }, confirmLabel)
    const buttons = [cancelBtn, okBtn]

    const box = h('div', { class: 'modal', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': `${id}-t`, 'aria-describedby': `${id}-d` },
      h('div', { class: `modal-icon${danger ? ' danger' : ''}`, 'aria-hidden': 'true' }, '!'),
      h('h3', { id: `${id}-t`, class: 'modal-title' }, title),
      h('p', { id: `${id}-d`, class: 'modal-text' }, message),
      h('div', { class: 'modal-actions' }, buttons),
    )
    const backdrop = h('div', { class: 'modal-backdrop', onmousedown: (e) => { if (e.target === backdrop) finish(false) } }, box)

    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false) }
      else if (e.key === 'Tab') { // keep the focus inside the dialog
        e.preventDefault()
        const i = buttons.indexOf(document.activeElement)
        const next = i === -1 ? 0 : (i + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length
        buttons[next].focus()
      }
    }

    function finish(value) {
      if (done) return
      done = true
      closeOpen = null
      document.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = scrollBefore
      backdrop.classList.remove('show')
      setTimeout(() => backdrop.remove(), 160)
      if (previous && typeof previous.focus === 'function') previous.focus()
      resolve(value)
    }

    closeOpen = finish
    document.body.style.overflow = 'hidden'
    document.body.append(backdrop)
    document.addEventListener('keydown', onKey, true)
    requestAnimationFrame(() => backdrop.classList.add('show'))
    ;(danger ? cancelBtn : okBtn).focus() // a destructive action is never the one Enter triggers by accident
  })
}

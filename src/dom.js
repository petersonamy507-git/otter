// Tiny DOM builder. Strings are always appended as text nodes, never parsed as HTML.
export function h(tag, props, ...kids) {
  const el = document.createElement(tag)
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue
      if (k === 'class') el.className = v
      else if (k === 'dataset') Object.assign(el.dataset, v)
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v)
      else if (k === 'for') el.htmlFor = v
      else if (['type', 'disabled', 'title', 'value', 'checked', 'placeholder', 'name', 'href', 'target', 'rel', 'colSpan', 'textContent'].includes(k)) el[k] = v
      else el.setAttribute(k, v === true ? '' : v)
    }
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid)
  return el
}

/** The standard loading block: a spinner with a short message. */
export function loadingBlock(message = 'Loading…', { compact = false, hint = '' } = {}) {
  return h('div', { class: `loading-block${compact ? ' compact' : ''}`, role: 'status' },
    h('span', { class: 'spinner', 'aria-hidden': 'true' }),
    h('p', null, message),
    hint ? h('p', { class: 'muted small' }, hint) : null,
  )
}

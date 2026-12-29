// 本模块提供建元素、取元素和图标的基础工具。

const ICONS = {
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  folder: '<path d="M2 12V4.2c0-.4.3-.7.7-.7h3.4l1.5 1.7h5.7c.4 0 .7.3.7.7V12c0 .4-.3.7-.7.7H2.7A.7.7 0 0 1 2 12Z"/>',
  menu: '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/>',
  close: '<path d="m4 4 8 8M12 4l-8 8"/>',
  minimise: '<path d="M3.5 8h9"/>',
  maximise: '<rect x="3.75" y="3.75" width="8.5" height="8.5" rx="1"/>',
  up: '<path d="m4 10 4-4 4 4"/>',
  down: '<path d="m4 6 4 4 4-4"/>',
  copy: '<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.2"/><path d="M10.5 5.5V4.2c0-.7-.5-1.2-1.2-1.2H4.2C3.5 3 3 3.5 3 4.2v5.1c0 .7.5 1.2 1.2 1.2h1.3"/>',
  check: '<path d="m3.5 8.5 3 3 6-7"/>',
  chevron: '<path d="m4.5 6.25 3.5 3.5 3.5-3.5"/>',
  chevronRight: '<path d="m6.25 4.5 3.5 3.5-3.5 3.5"/>',
  pin: '<path d="M9.5 2.75 13.25 6.5M10.15 3.4 7.45 6.1Q6.15 5.45 5.1 5.9l5 5q.45-1.05-.2-2.35l2.7-2.7M7.6 8.4 3 13"/>',
  pen: '<path d="M11.6 2.4a1.4 1.4 0 0 1 2 2L6.2 11.8l-3 .8.8-3 7.6-7.2Z"/><path d="m9.8 4.2 2 2"/>',
}

export const icon = (name) => `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`

/** 建元素的简写：el('button', { className: 'x' }, '文字')。 */
export function el(tag, props = {}, ...children) {
  const { aria = {}, ...rest } = props
  const node = Object.assign(document.createElement(tag), rest)
  for (const [key, value] of Object.entries(aria)) node.setAttribute(`aria-${key}`, value)
  node.append(...children)
  return node
}

export const byId = (id) => document.getElementById(id)

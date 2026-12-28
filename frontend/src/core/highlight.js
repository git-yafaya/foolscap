// 本模块定义代码配色，编辑区和阅读模式共用；具体颜色在 styles/tokens.css。
import { HighlightStyle } from '@codemirror/language'
import { tags } from '@lezer/highlight'

export const highlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: 'var(--syntax-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.monospace], color: 'var(--syntax-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.escape], color: 'var(--syntax-number)' },
  { tag: [tags.function(tags.variableName), tags.propertyName, tags.labelName, tags.attributeName], color: 'var(--syntax-function)' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName, tags.special(tags.variableName)], color: 'var(--syntax-type)' },
  { tag: [tags.comment, tags.meta], color: 'var(--syntax-comment)' },
  { tag: tags.heading, color: 'var(--syntax-keyword)', fontWeight: '600' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: 'var(--syntax-function)', textDecoration: 'underline' },
  { tag: tags.invalid, color: 'var(--danger)' },
])

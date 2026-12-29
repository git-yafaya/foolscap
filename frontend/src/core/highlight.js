// 本模块定义代码与 Markdown 配色，编辑区和阅读模式共用；具体颜色在 styles/tokens.css。
import { HighlightStyle } from '@codemirror/language'
import { tags } from '@lezer/highlight'

// 靠后的规则优先级更高，确保内层强调、转义、代码、链接地址与语法符号覆盖外层容器样式。
export const highlightStyle = HighlightStyle.define([
  { tag: tags.quote, color: 'var(--md-quote)' },
  { tag: tags.heading, color: 'var(--md-table-header)', fontWeight: '600' },
  { tag: tags.heading1, color: 'var(--md-heading-1)', fontWeight: '800', fontSize: '1.65em' },
  { tag: tags.heading2, color: 'var(--md-heading-2)', fontWeight: '750', fontSize: '1.40em' },
  { tag: tags.heading3, color: 'var(--md-heading-3)', fontWeight: '700', fontSize: '1.22em' },
  { tag: tags.heading4, color: 'var(--md-heading-4)', fontWeight: '700', fontSize: '1.10em' },
  { tag: tags.heading5, color: 'var(--md-heading-5)', fontWeight: '700', fontSize: '1.02em' },
  { tag: tags.heading6, color: 'var(--md-heading-6)', fontWeight: '600', fontSize: '0.94em' },
  { tag: tags.link, color: 'var(--md-link)' },
  { tag: tags.strong, color: 'var(--md-strong)', fontWeight: '800' },
  { tag: tags.emphasis, color: 'var(--md-emphasis)', fontStyle: 'oblique 14deg' },
  { tag: tags.strikethrough, color: 'var(--md-strike)', textDecoration: 'line-through', textDecorationThickness: '1.5px' },
  { tag: tags.special(tags.content), color: 'var(--md-special)' },
  { tag: [tags.punctuation, tags.bracket], color: 'var(--syntax-punctuation)' },
  { tag: [tags.operator, tags.derefOperator], color: 'var(--syntax-operator)' },
  { tag: [tags.keyword, tags.definitionKeyword, tags.modifier, tags.operatorKeyword], color: 'var(--syntax-keyword)' },
  { tag: [tags.controlKeyword, tags.moduleKeyword], color: 'var(--syntax-control)', fontWeight: '600' },
  { tag: tags.self, color: 'var(--syntax-self)', fontStyle: 'italic' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--syntax-string)' },
  { tag: tags.regexp, color: 'var(--syntax-regexp)' },
  { tag: [tags.escape, tags.character], color: 'var(--syntax-escape)', fontWeight: '600' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--syntax-number)' },
  { tag: [tags.propertyName, tags.definition(tags.propertyName), tags.attributeName], color: 'var(--syntax-property)' },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.function(tags.variableName)),
    ],
    color: 'var(--syntax-function)',
  },
  { tag: tags.labelName, color: 'var(--md-label)' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName, tags.special(tags.variableName)], color: 'var(--syntax-type)' },
  { tag: [tags.annotation, tags.macroName], color: 'var(--syntax-macro)', fontWeight: '600' },
  { tag: tags.meta, color: 'var(--syntax-meta)' },
  { tag: tags.comment, color: 'var(--syntax-comment)', fontStyle: 'italic' },
  { tag: tags.monospace, color: 'var(--md-code)' },
  { tag: tags.url, color: 'var(--md-url)', textDecoration: 'underline', textUnderlineOffset: '2px' },
  { tag: tags.contentSeparator, color: 'var(--md-hr)', fontWeight: '600' },
  { tag: tags.processingInstruction, color: 'var(--md-mark)', fontWeight: '400', fontStyle: 'normal', textDecoration: 'none' },
  { tag: tags.invalid, color: 'var(--danger)' },
])

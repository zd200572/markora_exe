import katexCss from 'katex/dist/katex.min.css?raw'

// GitHub Dark 风格的代码高亮主题，配合导出时 pre 的深色背景
const CODE_HIGHLIGHT_CSS = `
.hljs { color: #c9d1d9; background: transparent; }
.hljs-doctag, .hljs-keyword, .hljs-meta .hljs-keyword, .hljs-template-tag, .hljs-template-variable, .hljs-type, .hljs-variable.language_ { color: #ff7b72; }
.hljs-title, .hljs-title.class_, .hljs-title.class_.inherited__, .hljs-title.function_ { color: #d2a8ff; }
.hljs-attr, .hljs-attribute, .hljs-literal, .hljs-meta, .hljs-number, .hljs-operator, .hljs-selector-attr, .hljs-selector-class, .hljs-selector-id, .hljs-variable { color: #79c0ff; }
.hljs-meta .hljs-string, .hljs-regexp, .hljs-string { color: #a5d6ff; }
.hljs-built_in, .hljs-symbol { color: #ffa657; }
.hljs-code, .hljs-comment, .hljs-formula { color: #8b949e; }
.hljs-name, .hljs-quote, .hljs-selector-pseudo, .hljs-selector-tag { color: #7ee787; }
.hljs-subst { color: #c9d1d9; }
.hljs-section { color: #1f6feb; font-weight: 700; }
.hljs-bullet { color: #f2cc60; }
.hljs-emphasis { color: #c9d1d9; font-style: italic; }
.hljs-strong { color: #c9d1d9; font-weight: 700; }
.hljs-addition { color: #aff5b4; background-color: #033a16; }
.hljs-deletion { color: #ffdcd7; background-color: #67060c; }
`

const CALLOUT_CSS = `
blockquote.callout {
  --callout-color: #0969da;
  --callout-bg: rgba(9, 105, 218, 0.06);
  margin: 1.2em 0;
  padding: 12px 16px;
  border-left: 4px solid var(--callout-color);
  background: var(--callout-bg);
  border-radius: 6px;
  color: inherit;
  font-style: normal;
}
blockquote.callout::before {
  content: attr(data-callout);
  display: block;
  margin-bottom: 6px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.05em;
  color: var(--callout-color);
}
blockquote.callout p:last-child { margin-bottom: 0; }
blockquote.callout-note { --callout-color: #0969da; --callout-bg: rgba(9, 105, 218, 0.06); }
blockquote.callout-tip { --callout-color: #1a7f37; --callout-bg: rgba(26, 127, 55, 0.06); }
blockquote.callout-important { --callout-color: #8250df; --callout-bg: rgba(130, 80, 223, 0.06); }
blockquote.callout-warning { --callout-color: #9a6700; --callout-bg: rgba(154, 103, 0, 0.08); }
blockquote.callout-caution { --callout-color: #cf222e; --callout-bg: rgba(207, 34, 46, 0.06); }
`

const MERMAID_CSS = `
.mermaid-export {
  margin: 1.2em 0;
  text-align: center;
  overflow-x: auto;
}
.mermaid-export svg {
  max-width: 100%;
  height: auto;
}
`

/** 按需内联 KaTeX 布局、代码高亮、Callout 与 Mermaid 样式，保证导出文件离线打开时排版正常。 */
export function exportStylesFor(html: string): string {
  const parts: string[] = []
  if (html.includes('class="katex')) parts.push(katexCss)
  if (html.includes('hljs')) parts.push(CODE_HIGHLIGHT_CSS)
  if (html.includes('data-callout=')) parts.push(CALLOUT_CSS)
  if (html.includes('mermaid-export')) parts.push(MERMAID_CSS)
  return parts.join('\n')
}

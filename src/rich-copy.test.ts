// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { buildWeChatRichHtml } from './rich-copy'

describe('WeChat / rich-text copy formatter', () => {
  it('applies inline styles to headings, code blocks, tables, and callouts', () => {
    const raw = `
      <h1>标题</h1>
      <p>正文 <code>inline()</code></p>
      <pre><code>const x = 1</code></pre>
      <blockquote class="callout callout-tip" data-callout="TIP"><p>提示内容</p></blockquote>
      <table><thead><tr><th>列</th></tr></thead><tbody><tr><td>值</td></tr></tbody></table>
    `
    const out = buildWeChatRichHtml(raw)
    expect(out).toContain('<section style="')
    expect(out).toContain('<h1 style="')
    expect(out).toContain('background: #0d1117')
    expect(out).toContain('background: transparent; color: inherit')
    expect(out).toContain('border-left: 4px solid #1a7f37')
    expect(out).toContain('>TIP</p>')
    expect(out).toContain('<table style="')
  })
})

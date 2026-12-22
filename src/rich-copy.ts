import { inlineMermaidDiagramsInHtml } from './mermaid-render'

const INLINE_TAG_STYLES: Record<string, string> = {
  h1: 'font-size: 24px; font-weight: 700; line-height: 1.4; margin: 24px 0 12px; color: #1a1a1a; border-bottom: 1px solid #eaeaea; padding-bottom: 6px;',
  h2: 'font-size: 20px; font-weight: 700; line-height: 1.4; margin: 22px 0 10px; color: #1a1a1a; border-bottom: 1px solid #f0f0f0; padding-bottom: 4px;',
  h3: 'font-size: 17px; font-weight: 600; line-height: 1.45; margin: 18px 0 8px; color: #222;',
  h4: 'font-size: 15px; font-weight: 600; line-height: 1.5; margin: 14px 0 6px; color: #333;',
  p: 'margin: 0 0 14px; line-height: 1.8; color: #2c2c2c;',
  a: 'color: #0969da; text-decoration: underline;',
  blockquote: 'margin: 16px 0; padding: 10px 14px; border-left: 4px solid #4a90d9; background: #f7f9fc; color: #555; border-radius: 4px;',
  ul: 'margin: 12px 0; padding-left: 24px;',
  ol: 'margin: 12px 0; padding-left: 24px;',
  li: 'margin: 5px 0; line-height: 1.75;',
  pre: 'margin: 16px 0; padding: 14px 16px; background: #0d1117; color: #e6edf3; border-radius: 6px; font-family: Menlo, Consolas, monospace; font-size: 13px; line-height: 1.6; overflow-x: auto;',
  code: 'background: #f3f4f6; color: #c7254e; padding: 2px 5px; border-radius: 3px; font-family: Menlo, Consolas, monospace; font-size: 0.88em;',
  table: 'width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px;',
  th: 'border: 1px solid #dfe2e5; padding: 8px 12px; background: #f6f8fa; font-weight: 600; text-align: left;',
  td: 'border: 1px solid #dfe2e5; padding: 8px 12px; text-align: left;',
  mark: 'background: #fffd72; padding: 1px 4px; border-radius: 2px;',
  hr: 'border: none; border-top: 1px solid #e5e7eb; margin: 20px 0;',
  img: 'max-width: 100%; height: auto; border-radius: 4px; display: block; margin: 12px auto;',
  strong: 'font-weight: 700; color: #1a1a1a;',
}

const CALLOUT_INLINE_PALETTE: Record<string, { color: string; bg: string }> = {
  NOTE: { color: '#0969da', bg: '#eff6ff' },
  TIP: { color: '#1a7f37', bg: '#f0fdf4' },
  IMPORTANT: { color: '#8250df', bg: '#faf5ff' },
  WARNING: { color: '#9a6700', bg: '#fefce8' },
  CAUTION: { color: '#cf222e', bg: '#fef2f2' },
}

function appendStyle(el: Element, style: string) {
  const existing = el.getAttribute('style')
  el.setAttribute('style', existing ? `${existing}; ${style}` : style)
}

/**
 * Convert editor HTML into self-contained HTML with inline `style` attributes
 * suitable for pasting into WeChat Official Account, Feishu, Zhihu, or Word.
 */
export function buildWeChatRichHtml(rawHtml: string): string {
  if (typeof document === 'undefined') return rawHtml
  const container = document.createElement('div')
  container.innerHTML = rawHtml

  for (const [tag, style] of Object.entries(INLINE_TAG_STYLES)) {
    for (const el of Array.from(container.querySelectorAll(tag))) {
      if (tag === 'code' && el.parentElement?.tagName.toLowerCase() === 'pre') {
        appendStyle(el, 'background: transparent; color: inherit; padding: 0; font-size: inherit;')
        continue
      }
      if (tag === 'blockquote' && el.hasAttribute('data-callout')) {
        const kind = (el.getAttribute('data-callout') ?? 'NOTE').toUpperCase()
        const palette = CALLOUT_INLINE_PALETTE[kind] ?? CALLOUT_INLINE_PALETTE.NOTE
        el.setAttribute(
          'style',
          `margin: 16px 0; padding: 12px 16px; border-left: 4px solid ${palette.color}; background: ${palette.bg}; border-radius: 6px; color: #2c2c2c;`,
        )
        const title = document.createElement('p')
        title.setAttribute('style', `margin: 0 0 6px; font-size: 12px; font-weight: 700; letter-spacing: 0.05em; color: ${palette.color};`)
        title.textContent = kind
        el.insertBefore(title, el.firstChild)
        continue
      }
      appendStyle(el, style)
    }
  }

  for (const el of Array.from(container.querySelectorAll('.mermaid-export'))) {
    appendStyle(el, 'margin: 16px 0; text-align: center;')
  }

  return `<section style="font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif; font-size: 16px; line-height: 1.8; color: #2c2c2c;">${container.innerHTML}</section>`
}

export async function copyRichTextToClipboard(rawHtml: string, plainText: string): Promise<boolean> {
  const withDiagrams = await inlineMermaidDiagramsInHtml(rawHtml)
  const richHtml = buildWeChatRichHtml(withDiagrams)

  if (typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    try {
      const item = new ClipboardItem({
        'text/html': new Blob([richHtml], { type: 'text/html' }),
        'text/plain': new Blob([plainText], { type: 'text/plain' }),
      })
      await navigator.clipboard.write([item])
      return true
    } catch {
      // Fall through to execCommand fallback
    }
  }

  if (typeof document === 'undefined') return false
  try {
    const holder = document.createElement('div')
    holder.contentEditable = 'true'
    holder.style.position = 'fixed'
    holder.style.left = '-9999px'
    holder.style.top = '0'
    holder.innerHTML = richHtml
    document.body.appendChild(holder)
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(holder)
    selection?.removeAllRanges()
    selection?.addRange(range)
    const ok = document.execCommand('copy')
    selection?.removeAllRanges()
    holder.remove()
    return ok
  } catch {
    return false
  }
}

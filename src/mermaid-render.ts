type MermaidTheme = 'default' | 'dark'

export type MermaidRenderResult =
  | { ok: true; svg: string }
  | { ok: false; error: string }

type MermaidModule = typeof import('mermaid')['default']

let mermaidPromise: Promise<MermaidModule> | null = null
let activeTheme: MermaidTheme | null = null
let renderSeq = 0
const svgCache = new Map<string, string>()

async function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((mod) => mod.default ?? (mod as unknown as MermaidModule))
  }
  return mermaidPromise
}

export function isDarkThemeActive(): boolean {
  if (typeof document === 'undefined') return false
  const themeAttr = document.documentElement.getAttribute('data-theme')
  if (themeAttr === 'night') return true
  if (themeAttr) return false
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: dark)').matches
}

export async function renderMermaidSvg(
  source: string,
  theme: MermaidTheme = isDarkThemeActive() ? 'dark' : 'default',
): Promise<MermaidRenderResult> {
  const trimmed = source.trim()
  if (!trimmed) {
    return { ok: false, error: 'Mermaid 代码为空' }
  }

  const cacheKey = `${theme}:${trimmed}`
  const cached = svgCache.get(cacheKey)
  if (cached) return { ok: true, svg: cached }

  try {
    const mermaid = await loadMermaid()
    if (activeTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme,
      })
      activeTheme = theme
    }
    const id = `markora-mermaid-${++renderSeq}`
    const { svg } = await mermaid.render(id, trimmed)
    if (svgCache.size > 100) svgCache.clear()
    svgCache.set(cacheKey, svg)
    return { ok: true, svg }
  } catch (err) {
    const stale = typeof document !== 'undefined'
      ? document.getElementById(`dmarkora-mermaid-${renderSeq}`)
      : null
    stale?.remove()
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&')
}

const MERMAID_PRE_RE = /<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/gi

/** Replace ```mermaid code blocks in exported HTML with pre-rendered inline SVG diagrams. */
export async function inlineMermaidDiagramsInHtml(html: string): Promise<string> {
  if (!html.includes('language-mermaid')) return html
  const matches = Array.from(html.matchAll(MERMAID_PRE_RE))
  if (matches.length === 0) return html

  let output = ''
  let cursor = 0
  for (const match of matches) {
    const start = match.index ?? 0
    output += html.slice(cursor, start)
    const source = decodeHtmlEntities(match[1])
    const rendered = await renderMermaidSvg(source, 'default')
    if (rendered.ok) {
      output += `<div class="mermaid-export">${rendered.svg}</div>`
    } else {
      output += match[0]
    }
    cursor = start + match[0].length
  }
  output += html.slice(cursor)
  return output
}

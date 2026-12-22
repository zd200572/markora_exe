import { Markdown } from '@tiptap/markdown'
import StarterKit from '@tiptap/starter-kit'
import { Highlight } from '@tiptap/extension-highlight'
import { Subscript } from '@tiptap/extension-subscript'
import { Superscript } from '@tiptap/extension-superscript'
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight'
import { createLowlight, common } from 'lowlight'
import Image from '@tiptap/extension-image'
import Mathematics, { migrateMathStrings } from '@tiptap/extension-mathematics'
import { Table } from '@tiptap/extension-table'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import TableRow from '@tiptap/extension-table-row'
import TaskItem from '@tiptap/extension-task-item'
import TaskList from '@tiptap/extension-task-list'
import { Extension, markInputRule } from '@tiptap/core'
import { Fragment, Slice } from '@tiptap/pm/model'
import { Plugin, TextSelection } from '@tiptap/pm/state'
import type { Editor } from '@tiptap/core'
import type { OutlineItem } from './model'
import { convertFileSrc, isTauri } from '@tauri-apps/api/core'
import { authorizeNativeImage, isDesktop, localAssetUrl } from './native'
import { MarkdownMarkers } from './mark-annotations'
import { SearchHighlight } from './search-highlight'
import { CalloutBlockquote } from './callout'
import { renderMermaidSvg } from './mermaid-render'
import { SlashCommand } from './slash-command'

export {
  beginMarkdownSourceEdit,
  cancelMarkdownSourceEdit,
  commitMarkdownSourceEdit,
  getMarkDecorations,
  getMarkdownSourceEdit,
  getVisibleMarkers,
  removeBoldRange,
  removeMarkRange,
  setMarkdownSourceEditValue,
} from './mark-annotations'
export type { InlineMarkKind, MarkRange } from './mark-annotations'
export {
  clearSearchHighlight,
  findDocumentMatches,
  findTextMatches,
  getSearchDecorations,
  getSearchHighlightState,
  searchHighlightPluginKey,
  setSearchHighlight,
} from './search-highlight'
export type { SearchHighlightState, SearchMatch, SetSearchHighlightOptions } from './search-highlight'
export {
  executeSlashCommand,
  filterSlashCommands,
  getSlashMenuState,
  SLASH_COMMANDS,
  slashCommandPluginKey,
} from './slash-command'
export type { SlashCommandItem, SlashMenuState } from './slash-command'

export function resolveLocalImagePath(documentPath: string | undefined, source: string) {
  if (!documentPath || !source) return null
  if (/^file:/i.test(source)) {
    try {
      return decodeURIComponent(new URL(source).pathname).replace(/^\/(?:([a-zA-Z]:))/, '$1')
    } catch {
      return null
    }
  }
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(source)) return null
  let decoded: string
  try {
    decoded = decodeURI(source.split(/[?#]/, 1)[0])
  } catch {
    return null
  }
  if (/^[a-zA-Z]:[\\/]/.test(decoded) || decoded.startsWith('/')) return decoded

  const separator = documentPath.includes('\\') ? '\\' : '/'
  const base = documentPath.slice(0, Math.max(documentPath.lastIndexOf('/'), documentPath.lastIndexOf('\\')))
  const prefix = base.startsWith('/') ? '/' : /^[a-zA-Z]:/.exec(base)?.[0] ?? ''
  const parts = `${base}${separator}${decoded}`.split(/[\\/]/)
  const normalized: string[] = []
  for (const part of parts) {
    if (!part || part === '.' || part === prefix) continue
    if (part === '..') normalized.pop()
    else normalized.push(part)
  }
  return prefix === '/' ? `/${normalized.join('/')}` : `${prefix}${prefix ? separator : ''}${normalized.join(separator)}`
}

const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'" }

const AutoPair = Extension.create({
  name: 'autoPair',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleTextInput(view, from, to, text) {
            const { state, dispatch } = view
            const closing = PAIRS[text]
            if (!closing || view.composing) return false
            const $from = state.doc.resolve(from)
            const $to = state.doc.resolve(to)
            if (!$from.sameParent($to)) return false
            const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 1), $from.parentOffset)
            if (before === '\\' || ((text === "'" || text === '"') && /[\p{L}\p{N}]/u.test(before))) return false
            if (from !== to) {
              const tr = state.tr.insertText(closing, to).insertText(text, from)
              tr.setSelection(TextSelection.create(tr.doc, from + 1, to + 1))
              dispatch(tr)
              return true
            }
            const tr = state.tr.insertText(text + closing, from)
            tr.setSelection(TextSelection.create(tr.doc, from + 1, from + 1))
            dispatch(tr)
            return true
          },
          handleKeyDown(view, event) {
            const { state, dispatch } = view
            const closing = event.key
            const openFor: Record<string, string> = { ')': '(', ']': '[', '}': '{', '"': '"', "'": "'" }
            const open = openFor[closing]
            if (open && !event.metaKey && !event.ctrlKey) {
              const { from } = state.selection
              if (from === state.selection.to) {
                const $from = state.selection.$from
                const after = $from.parent.textBetween($from.parentOffset, Math.min($from.parent.content.size, $from.parentOffset + 1))
                if (after === closing) {
                  const tr = state.tr.setSelection(TextSelection.create(state.doc, from + 1))
                  dispatch(tr)
                  return true
                }
              }
            }
            if (event.key === 'Backspace') {
              const { from } = state.selection
              const $from = state.selection.$from
              if (from === state.selection.to && $from.parentOffset > 0 && $from.parentOffset < $from.parent.content.size) {
                const before = state.doc.textBetween(from - 1, from, '\n')
                const after = state.doc.textBetween(from, from + 1, '\n')
                if (PAIRS[before] === after && before) {
                  const tr = state.tr.delete(from - 1, from + 1)
                  dispatch(tr)
                  return true
                }
              }
            }
            return false
          },
        },
      }),
    ]
  },
})

const MarkdownEditing = Extension.create({
  name: 'markdownEditing',
  priority: 1100,
  addInputRules() {
    const tokens: Record<string, string> = { bold: 'strong', italic: 'em', strike: 'del', code: 'codespan', highlight: 'highlight' }
    return Object.entries(tokens).map(([name, tokenType]) => markInputRule({
      type: this.editor.schema.marks[name],
      find: (text) => {
        if (!/[*_~`=]$/.test(text)) return null
        const manager = this.editor.markdown!
        const token = new manager.instance.Lexer(manager.instance.defaults).inlineTokens(text).at(-1)
        if (!token || token.type !== tokenType || !('text' in token) || !token.text || !token.raw.includes(token.text)) return null
        const index = text.length - token.raw.length
        if (text[index - 1] === token.raw[0]) return null
        return { index, text: token.raw, replaceWith: token.text }
      },
    }))
  },
  addProseMirrorPlugins() {
    return [new Plugin({
      props: {
        clipboardTextParser: (text, $context, plainText) => {
          if (plainText) {
            const content = text.split(/\r\n?|\n/).map((line) => this.editor.schema.nodes.paragraph.create(
              null, line ? this.editor.schema.text(line, $context.marks()) : null,
            ))
            return Slice.maxOpen(Fragment.fromArray(content))
          }
          const doc = this.editor.schema.nodeFromJSON(this.editor.markdown!.parse(text))
          return Slice.maxOpen(doc.content)
        },
      },
    })]
  },
})

function localImage(documentPath?: string) {
  return Image.extend({
    addNodeView() {
      return ({ node }) => {
        const image = document.createElement('img')
        let requestedSource = ''
        const render = (attrs: Record<string, unknown>) => {
          const source = String(attrs.src ?? '')
          requestedSource = source
          const localPath = resolveLocalImagePath(documentPath, source)
          image.alt = String(attrs.alt ?? '')
          image.title = String(attrs.title ?? '')
          if (localPath && isTauri()) {
            image.removeAttribute('src')
            void authorizeNativeImage(documentPath!, source).then((authorizedPath) => {
              if (requestedSource === source) image.src = convertFileSrc(authorizedPath)
            }).catch(() => image.removeAttribute('src'))
          } else if (localPath && isDesktop()) {
            // PyWebView：走本地图片代理，由桌面壳校验路径后再返回文件
            image.src = localAssetUrl(documentPath!, source)
          } else {
            image.src = source
          }
        }
        render(node.attrs)
        return {
          dom: image,
          update: (updated) => {
            if (updated.type.name !== 'image') return false
            render(updated.attrs)
            return true
          },
        }
      }
    },
  })
}

let cachedLowlight: ReturnType<typeof createLowlight> | null = null

const CODE_BLOCK_LANGUAGES = [
  { value: '', label: 'plain' },
  { value: 'bash', label: 'bash' },
  { value: 'shell', label: 'shell' },
  { value: 'powershell', label: 'powershell' },
  { value: 'python', label: 'python' },
  { value: 'javascript', label: 'javascript' },
  { value: 'typescript', label: 'typescript' },
  { value: 'tsx', label: 'tsx' },
  { value: 'jsx', label: 'jsx' },
  { value: 'json', label: 'json' },
  { value: 'yaml', label: 'yaml' },
  { value: 'toml', label: 'toml' },
  { value: 'markdown', label: 'markdown' },
  { value: 'html', label: 'html' },
  { value: 'css', label: 'css' },
  { value: 'sql', label: 'sql' },
  { value: 'rust', label: 'rust' },
  { value: 'go', label: 'go' },
  { value: 'java', label: 'java' },
  { value: 'c', label: 'c' },
  { value: 'cpp', label: 'cpp' },
  { value: 'mermaid', label: 'mermaid' },
]

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fallback below when clipboard API is blocked
    }
  }
  if (typeof document === 'undefined') return false
  try {
    const helper = document.createElement('textarea')
    helper.value = text
    helper.setAttribute('readonly', '')
    helper.style.position = 'fixed'
    helper.style.opacity = '0'
    document.body.appendChild(helper)
    helper.select()
    const ok = document.execCommand('copy')
    helper.remove()
    return ok
  } catch {
    return false
  }
}

function createEnhancedCodeBlock(lowlight: ReturnType<typeof createLowlight>) {
  return CodeBlockLowlight.extend({
    addNodeView() {
      return ({ node, getPos, editor }) => {
        let currentNode = node
        let copyResetTimer: number | undefined
        let mermaidEditing = (node.attrs.language === 'mermaid' && !node.textContent.trim())
        let mermaidRenderVersion = 0
        let lastRenderedKey = ''

        const wrap = document.createElement('div')
        wrap.className = 'code-block-wrap'

        const header = document.createElement('div')
        header.className = 'code-block-header'
        header.setAttribute('contenteditable', 'false')

        const mermaidToggle = document.createElement('button')
        mermaidToggle.type = 'button'
        mermaidToggle.className = 'code-block-mermaid-toggle'
        mermaidToggle.textContent = '编辑源码'
        mermaidToggle.hidden = true

        const langSelect = document.createElement('select')
        langSelect.className = 'code-block-lang'
        langSelect.setAttribute('aria-label', '选择代码语言')
        for (const item of CODE_BLOCK_LANGUAGES) {
          const option = document.createElement('option')
          option.value = item.value
          option.textContent = item.label
          langSelect.appendChild(option)
        }

        const copyBtn = document.createElement('button')
        copyBtn.type = 'button'
        copyBtn.className = 'code-block-copy'
        copyBtn.textContent = '复制'
        copyBtn.title = '复制代码'

        header.append(mermaidToggle, langSelect, copyBtn)

        const pre = document.createElement('pre')
        const code = document.createElement('code')
        pre.appendChild(code)

        const preview = document.createElement('div')
        preview.className = 'mermaid-preview'
        preview.setAttribute('contenteditable', 'false')
        preview.hidden = true

        wrap.append(header, pre, preview)

        const renderMermaidPreview = () => {
          const source = currentNode.textContent
          const version = ++mermaidRenderVersion
          const themeAttr = typeof document !== 'undefined'
            ? (document.documentElement.getAttribute('data-theme') ?? 'auto')
            : 'auto'
          const renderKey = `${themeAttr}:${source}`
          if (renderKey === lastRenderedKey && preview.innerHTML) return
          lastRenderedKey = renderKey
          if (!preview.innerHTML) {
            preview.innerHTML = '<div class="mermaid-loading">正在渲染 Mermaid 图表…</div>'
          }
          void renderMermaidSvg(source).then((res) => {
            if (version !== mermaidRenderVersion) return
            if (currentNode.attrs.language !== 'mermaid' || mermaidEditing) return
            if (res.ok) {
              preview.classList.remove('is-error')
              preview.innerHTML = res.svg
            } else {
              preview.classList.add('is-error')
              preview.textContent = `Mermaid 语法错误（点击编辑源码）：${res.error}`
            }
          })
        }

        const syncDisplay = () => {
          const langRaw = currentNode.attrs.language
          const lang = typeof langRaw === 'string' ? langRaw : ''
          wrap.dataset.language = lang
          code.className = lang ? `language-${lang}` : ''
          if (lang && !Array.from(langSelect.options).some((opt) => opt.value === lang)) {
            const custom = document.createElement('option')
            custom.value = lang
            custom.textContent = lang
            langSelect.appendChild(custom)
          }
          langSelect.value = lang

          const isMermaid = lang === 'mermaid'
          mermaidToggle.hidden = !isMermaid
          if (isMermaid && !mermaidEditing) {
            wrap.classList.add('is-mermaid-preview')
            pre.hidden = true
            preview.hidden = false
            mermaidToggle.textContent = '编辑源码'
            renderMermaidPreview()
          } else {
            wrap.classList.remove('is-mermaid-preview')
            pre.hidden = false
            preview.hidden = true
            if (isMermaid) mermaidToggle.textContent = '预览图表'
          }
        }
        syncDisplay()

        mermaidToggle.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          mermaidEditing = !mermaidEditing
          lastRenderedKey = ''
          syncDisplay()
          if (mermaidEditing) {
            const pos = typeof getPos === 'function' ? getPos() : undefined
            if (typeof pos === 'number' && !editor.isDestroyed) {
              editor.chain().focus().setTextSelection(pos + 1).run()
            }
          }
        })

        preview.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          mermaidEditing = true
          syncDisplay()
          const pos = typeof getPos === 'function' ? getPos() : undefined
          if (typeof pos === 'number' && !editor.isDestroyed) {
            editor.chain().focus().setTextSelection(pos + 1).run()
          }
        })

        langSelect.addEventListener('change', () => {
          const pos = typeof getPos === 'function' ? getPos() : undefined
          if (typeof pos !== 'number' || editor.isDestroyed) return
          const nextLang = langSelect.value || null
          if (nextLang === 'mermaid') {
            mermaidEditing = !currentNode.textContent.trim()
            lastRenderedKey = ''
          }
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(pos, undefined, {
              ...currentNode.attrs,
              language: nextLang,
            }),
          )
        })

        copyBtn.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          void copyTextToClipboard(currentNode.textContent).then((ok) => {
            if (!ok) return
            copyBtn.textContent = '已复制'
            copyBtn.classList.add('copied')
            if (copyResetTimer) window.clearTimeout(copyResetTimer)
            copyResetTimer = window.setTimeout(() => {
              copyBtn.textContent = '复制'
              copyBtn.classList.remove('copied')
            }, 1600)
          })
        })

        const themeObserver = typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
          ? new MutationObserver(() => {
            if (currentNode.attrs.language === 'mermaid' && !mermaidEditing) {
              lastRenderedKey = ''
              renderMermaidPreview()
            }
          })
          : null
        themeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

        return {
          dom: wrap,
          contentDOM: code,
          update: (updatedNode) => {
            if (updatedNode.type.name !== 'codeBlock') return false
            const prevLang = currentNode.attrs.language
            currentNode = updatedNode
            if (prevLang !== updatedNode.attrs.language && updatedNode.attrs.language === 'mermaid') {
              mermaidEditing = !updatedNode.textContent.trim()
              lastRenderedKey = ''
            }
            syncDisplay()
            return true
          },
          stopEvent: (event) => header.contains(event.target as Node) || preview.contains(event.target as Node),
          ignoreMutation: (mutation) => !code.contains(mutation.target) && mutation.target !== code,
          destroy: () => {
            if (copyResetTimer) window.clearTimeout(copyResetTimer)
            themeObserver?.disconnect()
          },
        }
      }
    },
  }).configure({ lowlight })
}

export function createEditorExtensions(documentPath?: string) {
  if (!cachedLowlight) {
    cachedLowlight = createLowlight(common)
  }
  return [
    StarterKit.configure({
      codeBlock: false,
      blockquote: false,
    }),
    CalloutBlockquote,
    createEnhancedCodeBlock(cachedLowlight),
    localImage(documentPath),
    Mathematics.configure({
      katexOptions: { throwOnError: false },
    }),
    Table.configure({ resizable: true }),
    TableRow,
    TableHeader,
    TableCell,
    TaskList,
    TaskItem.configure({ nested: true }),
    Markdown.configure({ markedOptions: { gfm: true, breaks: false } }),
    Highlight,
    Subscript,
    Superscript,
    AutoPair,
    MarkdownEditing,
    MarkdownMarkers,
    SearchHighlight,
    SlashCommand,
  ]
}

export function isEditorUsable(editor: Editor | null | undefined): editor is Editor {
  return Boolean(editor && !editor.isDestroyed)
}

export function getEditorOutline(editor: Editor): OutlineItem[] {
  const items: OutlineItem[] = []
  editor.state.doc.descendants((node) => {
    if (node.type.name !== 'heading') return
    items.push({
      level: Number(node.attrs.level) || 1,
      text: node.textContent,
      index: items.length,
    })
  })
  return items
}

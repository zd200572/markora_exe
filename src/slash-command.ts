import { Extension } from '@tiptap/core'
import type { Editor, Range } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { EditorState } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

export type SlashCommandItem = {
  id: string
  label: string
  hint: string
  keywords: string[]
  run: (editor: Editor, range: Range) => boolean
}

export const SLASH_COMMANDS: readonly SlashCommandItem[] = [
  {
    id: 'h1',
    label: '一级标题',
    hint: '# H1',
    keywords: ['h1', 'heading1', 'title', '标题', '一级'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run(),
  },
  {
    id: 'h2',
    label: '二级标题',
    hint: '## H2',
    keywords: ['h2', 'heading2', 'subtitle', '标题', '二级'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run(),
  },
  {
    id: 'h3',
    label: '三级标题',
    hint: '### H3',
    keywords: ['h3', 'heading3', '标题', '三级'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run(),
  },
  {
    id: 'task',
    label: '任务列表',
    hint: '- [ ]',
    keywords: ['task', 'todo', 'checklist', '任务', '清单'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleTaskList().run(),
  },
  {
    id: 'table',
    label: '表格',
    hint: '3×3',
    keywords: ['table', 'grid', '表格'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: 'code',
    label: '代码块',
    hint: '```',
    keywords: ['code', 'codeblock', 'pre', '代码', '代码块'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).setCodeBlock().run(),
  },
  {
    id: 'math',
    label: '数学公式',
    hint: '$$',
    keywords: ['math', 'latex', 'formula', 'katex', '公式', '数学'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).insertBlockMath({ latex: 'E = mc^2' }).run(),
  },
  {
    id: 'callout-note',
    label: '提示块 (Note)',
    hint: '[!NOTE]',
    keywords: ['callout', 'alert', 'note', '提示', '提示块', '信息'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).setCallout('NOTE').run(),
  },
  {
    id: 'callout-tip',
    label: '技巧块 (Tip)',
    hint: '[!TIP]',
    keywords: ['callout', 'tip', '技巧', '建议'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).setCallout('TIP').run(),
  },
  {
    id: 'callout-warning',
    label: '警告块 (Warning)',
    hint: '[!WARNING]',
    keywords: ['callout', 'warning', 'caution', '警告', '注意'],
    run: (editor, range) => editor.chain().focus().deleteRange(range).setCallout('WARNING').run(),
  },
  {
    id: 'mermaid',
    label: 'Mermaid 图表',
    hint: '```mermaid',
    keywords: ['mermaid', 'diagram', 'flowchart', 'chart', '图表', '流程图'],
    run: (editor, range) => editor
      .chain()
      .focus()
      .deleteRange(range)
      .insertContent({ type: 'codeBlock', attrs: { language: 'mermaid' } })
      .run(),
  },
]

export type SlashMenuState = {
  open: boolean
  query: string
  range: Range | null
  items: SlashCommandItem[]
  selectedIndex: number
  dismissedAt: number | null
}

type SlashMeta =
  | { type: 'select'; index: number }
  | { type: 'dismiss'; from: number | null }

export const slashCommandPluginKey = new PluginKey<SlashMenuState>('slashCommand')

const SLASH_TRIGGER_RE = /(?:^|\s)(\/([a-zA-Z0-9\u4e00-\u9fa5_-]*))$/

const CLOSED_STATE: SlashMenuState = {
  open: false,
  query: '',
  range: null,
  items: [],
  selectedIndex: 0,
  dismissedAt: null,
}

export function filterSlashCommands(query: string): SlashCommandItem[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...SLASH_COMMANDS]
  return SLASH_COMMANDS.filter((item) =>
    item.label.toLowerCase().includes(needle)
    || item.id.toLowerCase().includes(needle)
    || item.hint.toLowerCase().includes(needle)
    || item.keywords.some((kw) => kw.toLowerCase().includes(needle)),
  )
}

function detectTrigger(state: EditorState): { query: string; range: Range } | null {
  const { selection } = state
  if (!selection.empty) return null
  const { $from } = selection
  if (!$from.parent.isTextblock || $from.parent.type.spec.code) return null
  if ($from.marks().some((mark) => mark.type.name === 'code')) return null

  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc')
  const match = SLASH_TRIGGER_RE.exec(textBefore)
  if (!match) return null

  const fullSlash = match[1]
  const query = match[2] ?? ''
  const to = $from.pos
  const from = to - fullSlash.length
  return { query, range: { from, to } }
}

export function getSlashMenuState(editor: Editor | null | undefined): SlashMenuState | null {
  if (!editor || editor.isDestroyed) return null
  return slashCommandPluginKey.getState(editor.state) ?? null
}

export function executeSlashCommand(editor: Editor, index?: number): boolean {
  const menuState = getSlashMenuState(editor)
  if (!menuState || !menuState.open || !menuState.range || menuState.items.length === 0) return false
  const targetIndex = index ?? menuState.selectedIndex
  const item = menuState.items[targetIndex] ?? menuState.items[0]
  if (!item) return false
  return item.run(editor, menuState.range)
}

export const SlashCommand = Extension.create({
  name: 'slashCommand',

  addProseMirrorPlugins() {
    const editor = this.editor

    return [
      new Plugin<SlashMenuState>({
        key: slashCommandPluginKey,
        state: {
          init: () => CLOSED_STATE,
          apply: (tr, previous, _old, state) => {
            const meta = tr.getMeta(slashCommandPluginKey) as SlashMeta | undefined
            if (meta?.type === 'dismiss') {
              return { ...CLOSED_STATE, dismissedAt: meta.from }
            }
            if (meta?.type === 'select') {
              if (!previous.open || previous.items.length === 0) return previous
              const nextIndex = (meta.index + previous.items.length) % previous.items.length
              return { ...previous, selectedIndex: nextIndex }
            }

            if (editor.view && editor.view.composing) {
              return previous
            }

            const trigger = detectTrigger(state)
            if (!trigger) {
              return previous.open || previous.dismissedAt !== null ? CLOSED_STATE : previous
            }
            if (previous.dismissedAt === trigger.range.from) {
              return previous
            }
            const items = filterSlashCommands(trigger.query)
            if (items.length === 0) {
              return { ...CLOSED_STATE, dismissedAt: previous.dismissedAt }
            }
            const sameTrigger = previous.open
              && previous.range?.from === trigger.range.from
              && previous.query === trigger.query
            const selectedIndex = sameTrigger
              ? Math.min(previous.selectedIndex, items.length - 1)
              : 0

            return {
              open: true,
              query: trigger.query,
              range: trigger.range,
              items,
              selectedIndex,
              dismissedAt: null,
            }
          },
        },
        props: {
          handleKeyDown: (view, event) => {
            if (view.composing) return false
            const menuState = slashCommandPluginKey.getState(view.state)
            if (!menuState || !menuState.open || menuState.items.length === 0) return false

            if (event.key === 'ArrowDown') {
              event.preventDefault()
              view.dispatch(view.state.tr.setMeta(slashCommandPluginKey, {
                type: 'select',
                index: menuState.selectedIndex + 1,
              }))
              return true
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              view.dispatch(view.state.tr.setMeta(slashCommandPluginKey, {
                type: 'select',
                index: menuState.selectedIndex - 1,
              }))
              return true
            }
            if (event.key === 'Enter' || event.key === 'Tab') {
              event.preventDefault()
              return executeSlashCommand(editor, menuState.selectedIndex)
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              view.dispatch(view.state.tr.setMeta(slashCommandPluginKey, {
                type: 'dismiss',
                from: menuState.range?.from ?? null,
              }))
              return true
            }
            return false
          },
        },
        view: (editorView: EditorView) => {
          if (typeof document === 'undefined') return {}

          const menuEl = document.createElement('div')
          menuEl.className = 'slash-menu'
          menuEl.hidden = true
          menuEl.setAttribute('role', 'listbox')
          menuEl.setAttribute('aria-label', '斜杠插入命令')
          document.body.appendChild(menuEl)

          let lastSignature = ''

          const render = (state: EditorState) => {
            const menuState = slashCommandPluginKey.getState(state)
            if (!menuState || !menuState.open || !menuState.range || menuState.items.length === 0 || !editor.isEditable) {
              if (!menuEl.hidden) {
                menuEl.hidden = true
                menuEl.innerHTML = ''
                lastSignature = ''
              }
              return
            }

            const sig = `${menuState.query}:${menuState.selectedIndex}:${menuState.items.map((i) => i.id).join(',')}`
            if (sig !== lastSignature) {
              lastSignature = sig
              menuEl.innerHTML = ''
              menuState.items.forEach((item, index) => {
                const btn = document.createElement('button')
                btn.type = 'button'
                btn.className = `slash-menu-item${index === menuState.selectedIndex ? ' is-active' : ''}`
                btn.setAttribute('role', 'option')
                btn.setAttribute('aria-selected', index === menuState.selectedIndex ? 'true' : 'false')

                const label = document.createElement('span')
                label.className = 'slash-menu-label'
                label.textContent = item.label

                const hint = document.createElement('small')
                hint.className = 'slash-menu-hint'
                hint.textContent = item.hint

                btn.append(label, hint)
                btn.addEventListener('mousedown', (event) => {
                  event.preventDefault()
                  event.stopPropagation()
                })
                btn.addEventListener('click', (event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  executeSlashCommand(editor, index)
                })
                menuEl.appendChild(btn)
              })
            }

            menuEl.hidden = false
            try {
              const coords = editorView.coordsAtPos(menuState.range.from)
              const menuWidth = menuEl.offsetWidth || 236
              const menuHeight = menuEl.offsetHeight || 260
              const left = Math.max(8, Math.min(coords.left, window.innerWidth - menuWidth - 8))
              const spaceBelow = window.innerHeight - coords.bottom
              const top = spaceBelow >= menuHeight + 12
                ? coords.bottom + 6
                : Math.max(8, coords.top - menuHeight - 6)
              menuEl.style.left = `${left}px`
              menuEl.style.top = `${top}px`
            } catch {
              // Ignore coordinate lookup errors in headless environments (e.g. jsdom).
            }
          }

          render(editorView.state)

          const onOutsideMouseDown = (event: MouseEvent) => {
            if (menuEl.hidden) return
            const target = event.target as Node | null
            if (target && (menuEl.contains(target) || editorView.dom.contains(target))) return
            const menuState = slashCommandPluginKey.getState(editorView.state)
            if (menuState?.open) {
              editorView.dispatch(editorView.state.tr.setMeta(slashCommandPluginKey, {
                type: 'dismiss',
                from: menuState.range?.from ?? null,
              }))
            }
          }
          document.addEventListener('mousedown', onOutsideMouseDown)

          return {
            update: (view) => render(view.state),
            destroy: () => {
              document.removeEventListener('mousedown', onOutsideMouseDown)
              menuEl.remove()
            },
          }
        },
      }),
    ]
  },
})

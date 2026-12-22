// @vitest-environment jsdom
import { Editor } from '@tiptap/core'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createEditorExtensions,
  executeSlashCommand,
  filterSlashCommands,
  getSlashMenuState,
  slashCommandPluginKey,
} from './editor'

let editor: Editor | undefined
let host: HTMLDivElement | undefined

afterEach(() => {
  editor?.destroy()
  editor = undefined
  host?.remove()
  host = undefined
  document.body.innerHTML = ''
})

function open(markdown = '') {
  editor?.destroy()
  host?.remove()
  host = document.createElement('div')
  document.body.appendChild(host)
  editor = new Editor({
    element: host,
    extensions: createEditorExtensions(),
    content: markdown,
    contentType: 'markdown',
  })
  return editor
}

describe('slash command menu', () => {
  it('opens on slash at line start or after space, and ignores URLs', () => {
    const instance = open('')
    instance.commands.insertContent('/')
    expect(getSlashMenuState(instance)?.open).toBe(true)
    expect(host).toBeDefined()
    expect(document.querySelector('.slash-menu')).not.toBeNull()

    // Filtering narrows the list
    instance.commands.insertContent('table')
    const state = getSlashMenuState(instance)!
    expect(state.open).toBe(true)
    expect(state.items.map((i) => i.id)).toEqual(['table'])

    // URLs should not trigger slash menu
    const urlEditor = open('')
    urlEditor.commands.insertContent('https://example.com/path')
    expect(getSlashMenuState(urlEditor)?.open).toBe(false)
    urlEditor.destroy()
  })

  it('navigates with selection and inserts blocks cleanly without leaving slash text', () => {
    const instance = open('')
    instance.commands.insertContent('/h2')
    expect(executeSlashCommand(instance)).toBe(true)
    expect(instance.state.doc.firstChild?.type.name).toBe('heading')
    expect(instance.state.doc.firstChild?.attrs.level).toBe(2)
    expect(instance.state.doc.textContent).toBe('')

    // Insert callout via slash command
    const calloutEditor = open('')
    calloutEditor.commands.insertContent('/note')
    expect(executeSlashCommand(calloutEditor)).toBe(true)
    expect(calloutEditor.state.doc.firstChild?.type.name).toBe('blockquote')
    expect(calloutEditor.state.doc.firstChild?.attrs.callout).toBe('NOTE')
    calloutEditor.destroy()

    // Insert mermaid diagram block via slash command
    const mermaidEditor = open('')
    mermaidEditor.commands.insertContent('/mermaid')
    expect(executeSlashCommand(mermaidEditor)).toBe(true)
    expect(mermaidEditor.state.doc.firstChild?.type.name).toBe('codeBlock')
    expect(mermaidEditor.state.doc.firstChild?.attrs.language).toBe('mermaid')
    mermaidEditor.destroy()
  })

  it('dismisses on Escape and supports Arrow navigation', () => {
    const instance = open('')
    instance.commands.insertContent('/')
    const initial = getSlashMenuState(instance)!
    expect(initial.selectedIndex).toBe(0)

    instance.view.dispatch(instance.state.tr.setMeta(slashCommandPluginKey, { type: 'select', index: 2 }))
    expect(getSlashMenuState(instance)?.selectedIndex).toBe(2)

    instance.view.dispatch(instance.state.tr.setMeta(slashCommandPluginKey, {
      type: 'dismiss',
      from: initial.range!.from,
    }))
    expect(getSlashMenuState(instance)?.open).toBe(false)

    expect(filterSlashCommands('公式').map((i) => i.id)).toContain('math')
    expect(filterSlashCommands('表格').map((i) => i.id)).toContain('table')
    expect(filterSlashCommands('任务').map((i) => i.id)).toContain('task')
  })
})

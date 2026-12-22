// @vitest-environment jsdom
import { Editor } from '@tiptap/core'
import { DecorationSet } from '@tiptap/pm/view'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearSearchHighlight,
  createEditorExtensions,
  findDocumentMatches,
  getSearchDecorations,
  getSearchHighlightState,
  setSearchHighlight,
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

function open(markdown: string) {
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

function allMatchesDom() {
  return Array.from(host!.querySelectorAll<HTMLElement>('.search-match'))
}

function currentMatchesDom() {
  return Array.from(host!.querySelectorAll<HTMLElement>('.search-match-current'))
}

describe('search highlight extension', () => {
  it('finds multiple matches and respects caseSensitivity', () => {
    const instance = open('Markora alpha, markora beta, MARKORA gamma.')

    const insensitive = findDocumentMatches(instance.state.doc, 'Markora', false)
    expect(insensitive).toHaveLength(3)
    expect(insensitive.map((m) => instance.state.doc.textBetween(m.from, m.to))).toEqual([
      'Markora',
      'markora',
      'MARKORA',
    ])

    const sensitive = findDocumentMatches(instance.state.doc, 'Markora', true)
    expect(sensitive).toHaveLength(1)
    expect(instance.state.doc.textBetween(sensitive[0].from, sensitive[0].to)).toBe('Markora')

    setSearchHighlight(instance, { active: true, query: 'Markora', caseSensitive: false })
    expect(allMatchesDom()).toHaveLength(3)
    expect(currentMatchesDom()).toHaveLength(1)
    expect(currentMatchesDom()[0].textContent).toBe('Markora')

    setSearchHighlight(instance, { active: true, query: 'Markora', caseSensitive: true })
    expect(allMatchesDom()).toHaveLength(1)
    expect(currentMatchesDom()).toHaveLength(1)
    expect(instance.getMarkdown()).toBe('Markora alpha, markora beta, MARKORA gamma.')
  })

  it('matches keywords spanning across inline bold, italic, and link marks', () => {
    const markdown = '前缀 **加粗**关键词 和 *斜体*文字 以及 [链接](https://example.com)文本'
    const instance = open(markdown)

    const boldSpan = findDocumentMatches(instance.state.doc, '加粗关键词', false)
    expect(boldSpan).toHaveLength(1)
    expect(instance.state.doc.textBetween(boldSpan[0].from, boldSpan[0].to)).toBe('加粗关键词')

    const italicSpan = findDocumentMatches(instance.state.doc, '斜体文字', false)
    expect(italicSpan).toHaveLength(1)
    expect(instance.state.doc.textBetween(italicSpan[0].from, italicSpan[0].to)).toBe('斜体文字')

    const linkSpan = findDocumentMatches(instance.state.doc, '链接文本', false)
    expect(linkSpan).toHaveLength(1)
    expect(instance.state.doc.textBetween(linkSpan[0].from, linkSpan[0].to)).toBe('链接文本')

    setSearchHighlight(instance, { active: true, query: '加粗关键词' })
    expect(allMatchesDom().map((el) => el.textContent).join('')).toBe('加粗关键词')
    expect(currentMatchesDom().map((el) => el.textContent).join('')).toBe('加粗关键词')
    expect(instance.getMarkdown()).toBe(markdown)
  })

  it('does not match across separate blocks or hard breaks', () => {
    const instance = open('第一段末尾\n\n开头第二段\n\nline1  \nline2')
    expect(findDocumentMatches(instance.state.doc, '末尾开头', false)).toHaveLength(0)
    expect(findDocumentMatches(instance.state.doc, 'line1line2', false)).toHaveLength(0)
  })

  it('updates decorations automatically on document edits and clears on empty query or close', () => {
    const instance = open('hello world hello')
    setSearchHighlight(instance, { active: true, query: 'hello', caseSensitive: false })

    expect(getSearchHighlightState(instance)?.matches).toHaveLength(2)
    expect(allMatchesDom()).toHaveLength(2)

    // Edit document: replace first "hello" with "hi" and append another "hello"
    const first = getSearchHighlightState(instance)!.matches[0]
    const tr = instance.state.tr.insertText('hi', first.from, first.to)
    instance.view.dispatch(tr)

    const afterFirstEdit = getSearchHighlightState(instance)!
    expect(afterFirstEdit.matches).toHaveLength(1)
    expect(afterFirstEdit.activeIndex).toBe(0)
    expect(allMatchesDom()).toHaveLength(1)

    // Empty query clears decorations
    setSearchHighlight(instance, { active: true, query: '' })
    expect(getSearchDecorations(instance)).toBe(DecorationSet.empty)
    expect(allMatchesDom()).toHaveLength(0)

    // Re-enable then close via clearSearchHighlight
    setSearchHighlight(instance, { active: true, query: 'hello' })
    expect(allMatchesDom()).toHaveLength(1)
    clearSearchHighlight(instance)
    expect(getSearchDecorations(instance)).toBe(DecorationSet.empty)
    expect(getSearchHighlightState(instance)?.active).toBe(false)
    expect(allMatchesDom()).toHaveLength(0)
  })

  it('moves search-match-current when activeIndex changes', () => {
    const instance = open('first foo, second foo, third foo')
    setSearchHighlight(instance, { active: true, query: 'foo', activeIndex: 0 })

    const spansInitial = allMatchesDom()
    expect(spansInitial).toHaveLength(3)
    expect(spansInitial[0].classList.contains('search-match-current')).toBe(true)
    expect(spansInitial[1].classList.contains('search-match-current')).toBe(false)
    expect(spansInitial[2].classList.contains('search-match-current')).toBe(false)

    setSearchHighlight(instance, { activeIndex: 1 })
    const spansSecond = allMatchesDom()
    expect(spansSecond[0].classList.contains('search-match-current')).toBe(false)
    expect(spansSecond[1].classList.contains('search-match-current')).toBe(true)
    expect(spansSecond[2].classList.contains('search-match-current')).toBe(false)

    setSearchHighlight(instance, { activeIndex: 2 })
    const spansThird = allMatchesDom()
    expect(spansThird[0].classList.contains('search-match-current')).toBe(false)
    expect(spansThird[1].classList.contains('search-match-current')).toBe(false)
    expect(spansThird[2].classList.contains('search-match-current')).toBe(true)
  })
})

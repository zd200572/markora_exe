import { Extension } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

export type SearchMatch = {
  from: number
  to: number
}

export type SearchHighlightState = {
  active: boolean
  query: string
  caseSensitive: boolean
  activeIndex: number
  matches: SearchMatch[]
  decorations: DecorationSet
}

export type SetSearchHighlightOptions = {
  active?: boolean
  query?: string
  caseSensitive?: boolean
  activeIndex?: number
}

type SearchHighlightMeta =
  | ({ type: 'set' } & SetSearchHighlightOptions)
  | { type: 'clear' }

export const searchHighlightPluginKey = new PluginKey<SearchHighlightState>('searchHighlight')

const EMPTY_STATE: SearchHighlightState = {
  active: false,
  query: '',
  caseSensitive: false,
  activeIndex: -1,
  matches: [],
  decorations: DecorationSet.empty,
}

export function findTextMatches(text: string, query: string, caseSensitive = false): SearchMatch[] {
  if (!text || !query) return []

  const matches: SearchMatch[] = []
  if (caseSensitive) {
    let index = text.indexOf(query)
    while (index >= 0) {
      matches.push({ from: index, to: index + query.length })
      index = text.indexOf(query, index + Math.max(query.length, 1))
    }
    return matches
  }

  const needle = query.toLowerCase()
  if (!needle) return []
  const lower = text.toLowerCase()
  if (lower.length === text.length) {
    let index = lower.indexOf(needle)
    while (index >= 0) {
      matches.push({ from: index, to: index + needle.length })
      index = lower.indexOf(needle, index + Math.max(needle.length, 1))
    }
    return matches
  }

  // Fallback when Unicode case folding changes UTF-16 length (e.g. U+0130).
  let folded = ''
  const startOffsets: number[] = []
  const endOffsets: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const part = text[i].toLowerCase()
    folded += part
    for (let j = 0; j < part.length; j += 1) {
      startOffsets.push(i)
      endOffsets.push(i + 1)
    }
  }
  let index = folded.indexOf(needle)
  while (index >= 0) {
    const end = index + needle.length
    matches.push({ from: startOffsets[index], to: endOffsets[end - 1] })
    index = folded.indexOf(needle, index + Math.max(needle.length, 1))
  }
  return matches
}

/**
 * Find all occurrences of `query` within ProseMirror textblocks, including matches
 * that span across inline marks (e.g. bold, italic, link, highlight).
 */
export function findDocumentMatches(doc: PMNode, query: string, caseSensitive = false): SearchMatch[] {
  if (!query) return []
  const needle = caseSensitive ? query : query.toLowerCase()
  if (!needle) return []

  const matches: SearchMatch[] = []

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true

    const contentStart = pos + 1
    let runText = ''
    let runPositions: number[] = []

    const flushRun = () => {
      if (!runText) return
      for (const local of findTextMatches(runText, query, caseSensitive)) {
        matches.push({
          from: runPositions[local.from],
          to: runPositions[local.to - 1] + 1,
        })
      }
      runText = ''
      runPositions = []
    }

    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        const childStart = contentStart + offset
        runText += child.text
        for (let i = 0; i < child.text.length; i += 1) {
          runPositions.push(childStart + i)
        }
      } else {
        flushRun()
      }
    })
    flushRun()

    return false
  })

  return matches
}

function normalizeActiveIndex(matches: SearchMatch[], requestedIndex: number): number {
  if (matches.length === 0) return -1
  if (requestedIndex < 0) return 0
  if (requestedIndex >= matches.length) return matches.length - 1
  return requestedIndex
}

function buildSearchDecorations(doc: PMNode, matches: SearchMatch[], activeIndex: number): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty
  const decorations = matches.map((match, index) => Decoration.inline(
    match.from,
    match.to,
    { class: index === activeIndex ? 'search-match search-match-current' : 'search-match' },
  ))
  return DecorationSet.create(doc, decorations)
}

export function getSearchHighlightState(editor: Editor | null | undefined): SearchHighlightState | null {
  if (!editor || editor.isDestroyed) return null
  return searchHighlightPluginKey.getState(editor.state) ?? null
}

export function getSearchDecorations(editor: Editor | null | undefined): DecorationSet | null {
  return getSearchHighlightState(editor)?.decorations ?? null
}

export function setSearchHighlight(
  editor: Editor | null | undefined,
  options: SetSearchHighlightOptions,
): SearchHighlightState | null {
  if (!editor || editor.isDestroyed) return null
  editor.view.dispatch(editor.state.tr.setMeta(searchHighlightPluginKey, {
    type: 'set',
    ...options,
  }))
  return getSearchHighlightState(editor)
}

export function clearSearchHighlight(editor: Editor | null | undefined): void {
  if (!editor || editor.isDestroyed) return
  const current = getSearchHighlightState(editor)
  if (current && !current.active && !current.query && current.decorations === DecorationSet.empty) return
  editor.view.dispatch(editor.state.tr.setMeta(searchHighlightPluginKey, { type: 'clear' }))
}

export const SearchHighlight = Extension.create({
  name: 'searchHighlight',

  addProseMirrorPlugins() {
    return [
      new Plugin<SearchHighlightState>({
        key: searchHighlightPluginKey,
        state: {
          init: () => EMPTY_STATE,
          apply: (tr, previous, _old, state) => {
            const meta = tr.getMeta(searchHighlightPluginKey) as SearchHighlightMeta | undefined
            if (meta?.type === 'clear') {
              return previous.decorations === DecorationSet.empty && !previous.active && !previous.query
                ? previous
                : EMPTY_STATE
            }

            let active = previous.active
            let query = previous.query
            let caseSensitive = previous.caseSensitive
            let requestedIndex = previous.activeIndex
            let shouldRecompute = tr.docChanged

            if (meta?.type === 'set') {
              const nextActive = meta.active ?? previous.active
              const nextQuery = meta.query ?? previous.query
              const nextCaseSensitive = meta.caseSensitive ?? previous.caseSensitive
              const queryChanged = nextActive !== previous.active
                || nextQuery !== previous.query
                || nextCaseSensitive !== previous.caseSensitive

              active = nextActive
              query = nextQuery
              caseSensitive = nextCaseSensitive

              if (!active || !query) {
                return previous.decorations === DecorationSet.empty && !previous.active && !previous.query
                  ? previous
                  : EMPTY_STATE
              }

              if (meta.activeIndex !== undefined) {
                requestedIndex = meta.activeIndex
              } else if (queryChanged) {
                requestedIndex = 0
              }

              if (queryChanged || tr.docChanged) {
                shouldRecompute = true
              } else if (requestedIndex !== previous.activeIndex) {
                const activeIndex = normalizeActiveIndex(previous.matches, requestedIndex)
                if (activeIndex === previous.activeIndex) return previous
                return {
                  ...previous,
                  activeIndex,
                  decorations: buildSearchDecorations(state.doc, previous.matches, activeIndex),
                }
              } else {
                return previous
              }
            }

            if (!active || !query) {
              return previous.decorations === DecorationSet.empty && !previous.active && !previous.query
                ? previous
                : EMPTY_STATE
            }

            if (!shouldRecompute) return previous

            const matches = findDocumentMatches(state.doc, query, caseSensitive)
            const activeIndex = normalizeActiveIndex(matches, requestedIndex)
            return {
              active: true,
              query,
              caseSensitive,
              activeIndex,
              matches,
              decorations: buildSearchDecorations(state.doc, matches, activeIndex),
            }
          },
        },
        props: {
          decorations: (state) => searchHighlightPluginKey.getState(state)?.decorations ?? null,
        },
      }),
    ]
  },
})

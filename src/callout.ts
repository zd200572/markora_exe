import Blockquote from '@tiptap/extension-blockquote'
import { InputRule, mergeAttributes } from '@tiptap/core'

export const CALLOUT_TYPES = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'] as const
export type CalloutType = (typeof CALLOUT_TYPES)[number]

export function normalizeCalloutType(raw: unknown): CalloutType | null {
  if (typeof raw !== 'string') return null
  const upper = raw.trim().toUpperCase()
  return (CALLOUT_TYPES as readonly string[]).includes(upper) ? (upper as CalloutType) : null
}

const CALLOUT_PREFIX_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n([\s\S]*))?$/i
const CALLOUT_INPUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s$/i

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    callout: {
      setCallout: (callout: CalloutType) => ReturnType
      toggleCallout: (callout: CalloutType) => ReturnType
    }
  }
}

export const CalloutBlockquote = Blockquote.extend({
  addAttributes() {
    return {
      callout: {
        default: null,
        parseHTML: (element: HTMLElement) => normalizeCalloutType(element.getAttribute('data-callout')),
        renderHTML: (attributes: Record<string, unknown>) => {
          const kind = normalizeCalloutType(attributes.callout)
          if (!kind) return {}
          return {
            'data-callout': kind,
            class: `callout callout-${kind.toLowerCase()}`,
          }
        },
      },
    }
  },

  renderHTML({ HTMLAttributes }) {
    return ['blockquote', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0]
  },

  parseMarkdown(token, helpers) {
    const parseBlockChildren = (helpers as { parseBlockChildren?: typeof helpers.parseChildren }).parseBlockChildren
      ?? helpers.parseChildren
    const rawChildren = parseBlockChildren((token as { tokens?: never[] }).tokens || [])
    const children = [...rawChildren]

    if (
      children.length > 0
      && children[0]?.type === 'paragraph'
      && Array.isArray(children[0].content)
      && children[0].content.length > 0
    ) {
      const firstInline = children[0].content[0] as { type?: string; text?: string }
      if (firstInline?.type === 'text' && typeof firstInline.text === 'string') {
        const match = CALLOUT_PREFIX_RE.exec(firstInline.text)
        if (match) {
          const kind = normalizeCalloutType(match[1])
          const rest = match[2] ?? ''
          const nextContent = [...children[0].content]
          if (rest) {
            nextContent[0] = { ...firstInline, text: rest }
          } else {
            nextContent.shift()
            if (nextContent[0] && (nextContent[0] as { type?: string }).type === 'hardBreak') {
              nextContent.shift()
            }
          }

          if (nextContent.length > 0) {
            children[0] = { ...children[0], content: nextContent }
          } else {
            children.shift()
          }

          const body = children.length > 0 ? children : [helpers.createNode('paragraph')]
          return helpers.createNode('blockquote', kind ? { callout: kind } : undefined, body)
        }
      }
    }

    return helpers.createNode('blockquote', undefined, children)
  },

  renderMarkdown(node, h) {
    if (!node.content) return ''
    const prefix = '>'
    const result: string[] = []
    const kind = normalizeCalloutType(node.attrs?.callout)
    if (kind) {
      result.push(`${prefix} [!${kind}]`)
    }

    node.content.forEach((child, index) => {
      const renderer = h as { renderChild?: (n: typeof child, i: number) => string; renderChildren: (n: typeof child[]) => string }
      const childContent = renderer.renderChild
        ? renderer.renderChild(child, index)
        : renderer.renderChildren([child])
      const lines = childContent.split('\n')
      const linesWithPrefix = lines.map((line) => (line.trim() === '' ? prefix : `${prefix} ${line}`))
      result.push(linesWithPrefix.join('\n'))
    })

    return result.join(`\n${prefix}\n`)
  },

  addCommands() {
    return {
      ...this.parent?.(),
      setCallout: (callout: CalloutType) => ({ state, commands }) => {
        const kind = normalizeCalloutType(callout)
        if (!kind) return false
        if (state.selection.$from.node(Math.max(0, state.selection.$from.depth - 1))?.type.name === this.name) {
          return commands.updateAttributes(this.name, { callout: kind })
        }
        return commands.wrapIn(this.name, { callout: kind })
      },
      toggleCallout: (callout: CalloutType) => ({ state, commands }) => {
        const kind = normalizeCalloutType(callout)
        if (!kind) return false
        const { $from } = state.selection
        for (let d = $from.depth; d > 0; d -= 1) {
          const ancestor = $from.node(d)
          if (ancestor.type.name === this.name) {
            if (normalizeCalloutType(ancestor.attrs.callout) === kind) {
              return commands.updateAttributes(this.name, { callout: null })
            }
            return commands.updateAttributes(this.name, { callout: kind })
          }
        }
        return commands.wrapIn(this.name, { callout: kind })
      },
    }
  },

  addInputRules() {
    const parentRules = this.parent?.() ?? []
    const calloutRule = new InputRule({
      find: CALLOUT_INPUT_RE,
      handler: ({ state, range, match }) => {
        const kind = normalizeCalloutType(match[1])
        if (!kind) return null
        const $from = state.doc.resolve(range.from)
        if ($from.depth < 2) return null
        const blockquoteDepth = $from.depth - 1
        const blockquoteNode = $from.node(blockquoteDepth)
        if (blockquoteNode.type.name !== this.name) return null
        if ($from.index(blockquoteDepth) !== 0) return null

        const blockquotePos = $from.before(blockquoteDepth)
        const tr = state.tr.delete(range.from, range.to)
        tr.setNodeMarkup(blockquotePos, undefined, { ...blockquoteNode.attrs, callout: kind })
      },
    })
    return [...parentRules, calloutRule]
  },
})

import { Component, type ReactNode } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import { encodeHtmlEntities, generateHTML } from '@tiptap/core'
import {
  Bold, Braces, Code2, Code, Copy, Eye, FilePlus2, Files,
  FileText, Focus, FolderOpen, FolderTree, Heading1, Heading2, Heading3, History, Import, Info, Italic, Link, List,
  Highlighter, ListOrdered, ListTree, Minus, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Palette, Pencil, Printer, Quote, Redo2, RefreshCw, Save, Search, Sigma, Smile, Strikethrough, Subscript, Superscript, Table2, TextCursorInput, Trash2, Undo2, X,
  Settings, Underline,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildFileTree, classifyExternalChange, createNote, displayDate, flattenTree, getOutline, getReadingMinutes, getWordCount, isFileDirty, noteFromFile, titleFromPath, type Note, WELCOME_NOTE } from './model'
import { clearNativeDraft, exportHtmlFile, isDesktop, listDocumentSnapshots, loadNativeDraft, markFrontendReady, normalizeDocPath, onMenuAction, onNativeCloseRequested, onNativeDocumentOpened, onToast, openNativeDocument, openNativeWorkspace, openExportInBrowser, quitNativeApp, readDocumentSnapshot, readExternalDocument, readNativeWorkspaceDocument, refreshNativeWorkspace, revealNativeDocument, saveNativeDocument, saveNativeDraft, savePastedImage, searchNativeWorkspace, startWindowDrag, syncThemeMenu, takePendingDocuments, takeStartupDocuments, type OpenedDocument, type SnapshotDetail, type SnapshotMeta, type Workspace, type WorkspaceSearchMatch } from './native'
import {
  clearSearchHighlight,
  commitMarkdownSourceEdit,
  createEditorExtensions,
  findDocumentMatches,
  findTextMatches,
  getEditorOutline,
  getSearchHighlightState,
  isEditorUsable,
  setSearchHighlight,
} from './editor'
import { exportStylesFor } from './export-styles'
import { inlineMermaidDiagramsInHtml } from './mermaid-render'
import { copyRichTextToClipboard } from './rich-copy'

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: Error) { return { error } }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 40, fontFamily: 'monospace', color: '#c00', fontSize: 13 }}>
          <h2>页面出错</h2>
          <pre>{String(this.state.error)}</pre>
          <button onClick={() => this.setState({ error: null })}>重试</button>
        </div>
      )
    }
    return this.props.children
  }
}

const STORAGE_KEY = 'typedown.documents.v1'
const ACTIVE_KEY = 'typedown.active.v1'
const AUTOSAVE_DELAY = 1500
const AUTOSAVE_INTERVAL = 30000
function loadNotes(): Note[] {
  try {
    const value = localStorage.getItem(STORAGE_KEY)
    if (!value) return [WELCOME_NOTE]
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length === 0) return [WELCOME_NOTE]
    const notes = parsed.filter((note): note is Note => Boolean(
      note && typeof note === 'object'
      && typeof (note as Note).id === 'string'
      && typeof (note as Note).title === 'string'
      && typeof (note as Note).markdown === 'string'
      && typeof (note as Note).updatedAt === 'number',
    ))
    if (!notes.length) return [WELCOME_NOTE]
    return notes.map((note) => note.id === 'welcome'
      ? { ...note, title: note.title.replaceAll('TypeDown', 'Markora'), markdown: note.markdown.replaceAll('TypeDown', 'Markora') }
      : note)
  } catch {
    return [WELCOME_NOTE]
  }
}

function computeLineDiff(snapshotText: string, currentText: string): Array<{ type: 'same' | 'added' | 'removed'; text: string }> {
  const a = snapshotText.split('\n')
  const b = currentText.split('\n')
  const maxLines = 400
  if (a.length > maxLines || b.length > maxLines) {
    const out: Array<{ type: 'same' | 'added' | 'removed'; text: string }> = []
    for (const line of a.slice(0, 120)) out.push({ type: 'removed', text: line })
    for (const line of b.slice(0, 120)) out.push({ type: 'added', text: line })
    return out
  }
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops: Array<{ type: 'same' | 'added' | 'removed'; text: string }> = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: 'same', text: a[i] })
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'removed', text: a[i] })
      i += 1
    } else {
      ops.push({ type: 'added', text: b[j] })
      j += 1
    }
  }
  while (i < a.length) ops.push({ type: 'removed', text: a[i++] })
  while (j < b.length) ops.push({ type: 'added', text: b[j++] })
  return ops
}

// 把底层异常翻译成用户看得懂的提示，同时保留原始信息便于排查
function describeSaveError(error?: string): string {
  if (!error) return '未知错误'
  if (/WinError 5|拒绝访问|Access is denied/i.test(error)) return '文件只读或被其他程序占用，无法写入'
  if (/WinError 32|另一个程序正在使用|being used by another process/i.test(error)) return '文件正被其他程序占用，请关闭后重试'
  return error
}

function App() {
  const [notes, setNotes] = useState<Note[]>(loadNotes)
  const [activeId, setActiveId] = useState(() => localStorage.getItem(ACTIVE_KEY) ?? 'welcome')
  const [sidebar, setSidebar] = useState(true)
  const [focusMode, setFocusMode] = useState(false)
  const [typewriterMode, setTypewriterMode] = useState(false)
  const [sidebarTab, setSidebarTab] = useState<'files' | 'workspace' | 'outline'>('files')
  const [sourceMode, setSourceMode] = useState(false)
  const [search, setSearch] = useState('')
  const [findReplace, setFindReplace] = useState<{ visible: boolean; query: string; replacement: string; caseSensitive: boolean }>({ visible: false, query: '', replacement: '', caseSensitive: false })
  const [findProgress, setFindProgress] = useState<{ index: number; total: number } | null>(null)
  const [theme, setTheme] = useState(() => localStorage.getItem('typedown.theme') ?? 'auto')
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const [emojiPicker, setEmojiPicker] = useState(false)
  const [saved, setSaved] = useState(true)
  const [message, setMessage] = useState('')
  const [richOutline, setRichOutline] = useState<ReturnType<typeof getOutline>>([])
  const [activeOutlineIndex, setActiveOutlineIndex] = useState<number>(-1)
  const [selectedWords, setSelectedWords] = useState<number>(0)
  const [workspace, setWorkspace] = useState<Workspace | null>(null)
  const [workspaceSearchMode, setWorkspaceSearchMode] = useState<'filename' | 'content'>('filename')
  const [workspaceCaseSensitive, setWorkspaceCaseSensitive] = useState(false)
  const [workspaceResults, setWorkspaceResults] = useState<WorkspaceSearchMatch[]>([])
  const [workspaceSearchTruncated, setWorkspaceSearchTruncated] = useState(false)
  const [workspaceSearching, setWorkspaceSearching] = useState(false)
  const [externalConflicts, setExternalConflicts] = useState<Set<string>>(() => new Set())
  const [externalPrompt, setExternalPrompt] = useState<{ path: string; diskMarkdown: string } | null>(null)
  const externalPromptRef = useRef<{ path: string; diskMarkdown: string } | null>(null)
  const externalConflictsRef = useRef(externalConflicts)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const sidebarSearchRef = useRef<HTMLInputElement>(null)
  const pendingSearchJumpRef = useRef<{ path: string; query: string; caseSensitive: boolean } | null>(null)
  const sourceEditorRef = useRef<HTMLTextAreaElement>(null)
  const paperWrapRef = useRef<HTMLElement>(null)
  const sourceFindIndexRef = useRef<number>(-1)
  const editorRef = useRef<ReturnType<typeof useEditor> | null>(null)
  const active = notes.find((note) => note.id === activeId) ?? notes[0]
  const notesRef = useRef(notes)
  const activeRef = useRef(active)
  const activeIdRef = useRef(activeId)
  const sourceModeRef = useRef(sourceMode)
  const menuHandlerRef = useRef<(id: string) => void>(() => {})
  const lastSavedRef = useRef<string>('')
  const saveTimerRef = useRef<number | null>(null)

  useEffect(() => { notesRef.current = notes }, [notes])
  useEffect(() => { activeRef.current = active }, [active])
  useEffect(() => { activeIdRef.current = activeId }, [activeId])
  useEffect(() => { sourceModeRef.current = sourceMode }, [sourceMode])
  useEffect(() => { externalConflictsRef.current = externalConflicts }, [externalConflicts])

  const snapshot = useCallback(() => {
    let content = activeRef.current?.markdown ?? ''
    if (!sourceModeRef.current && isEditorUsable(editorRef.current)) {
      try {
        commitMarkdownSourceEdit(editorRef.current)
        content = editorRef.current.getMarkdown()
      } catch {}
    }
    return {
      content,
      path: activeRef.current?.filePath ?? null,
      ts: Date.now(),
    }
  }, [])

  const doSave = useCallback(async () => {
    const s = snapshot()
    if (!s.content || s.content === lastSavedRef.current) return
    try {
      const ok = await saveNativeDraft(s)
      if (ok) {
        lastSavedRef.current = s.content
        setSaved(true)
      }
    } catch (e) {
      console.error('autosave failed', e)
    }
  }, [snapshot])

  const scheduleSave = useCallback(() => {
    setSaved(false)
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current)
    }
    saveTimerRef.current = window.setTimeout(() => {
      void doSave()
    }, AUTOSAVE_DELAY)
  }, [doSave])

  useEffect(() => {
    const interval = window.setInterval(() => { void doSave() }, AUTOSAVE_INTERVAL)
    const flush = () => { void doSave() }
    window.addEventListener('blur', flush)
    window.addEventListener('beforeunload', flush)
    window.addEventListener('pagehide', flush)
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('blur', flush)
      window.removeEventListener('beforeunload', flush)
      window.removeEventListener('pagehide', flush)
    }
  }, [doSave])

  useEffect(() => {
    ;(window as any).__getDraft = () => snapshot()
    return () => {
      delete (window as any).__getDraft
    }
  }, [snapshot])

  // 草稿恢复只在初始化流程的最后一步执行，避免旧草稿覆盖刚通过双击打开的文件
  const restoreDraftIfAppropriate = useCallback(async (hadExternalDocument: boolean) => {
    const draft = await loadNativeDraft()
    if (!draft || typeof draft.content !== 'string' || !draft.content) return

    const currentNotes = notesRef.current
    const currentNote = currentNotes.find((note) => note.id === activeIdRef.current) ?? currentNotes[0]
    const draftPath = normalizeDocPath(draft.path)
    const currentPath = normalizeDocPath(currentNote?.filePath)

    if (hadExternalDocument) {
      // 刚打开了外部文件：只有“同一文件的较新草稿”才允许覆盖
      if (!draftPath || draftPath !== currentPath) return
      if (draft.content === currentNote?.markdown) return
      if (draft.stale) return
    } else if (currentPath && draftPath && currentPath !== draftPath) {
      // 当前文稿指向另一个文件，不要用旧草稿覆盖它
      return
    }

    lastSavedRef.current = draft.content
    const next = currentNotes.map((note) => note.id === currentNote?.id
      ? {
          ...note,
          title: draft.path ? titleFromPath(draft.path) : (note.title || '未命名文稿'),
          markdown: draft.content,
          filePath: draft.path || note.filePath,
          updatedAt: draft.ts || Date.now(),
        }
      : note)
    notesRef.current = next
    setNotes(next)
    setMessage('已恢复上次未保存的内容')
  }, [])

  const [quickOpen, setQuickOpen] = useState(false)
  const [quickOpenQuery, setQuickOpenQuery] = useState('')
  const [quickOpenIndex, setQuickOpenIndex] = useState(0)
 const [zoom, setZoom] = useState(() => parseFloat(localStorage.getItem('typedown.zoom') ?? '1') || 1)

  const [settingsOpen, setSettingsOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historySnapshots, setHistorySnapshots] = useState<SnapshotMeta[]>([])
  const [selectedSnapshot, setSelectedSnapshot] = useState<SnapshotDetail | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [closeConfirmationOpen, setCloseConfirmationOpen] = useState(false)
  const [moreMenu, setMoreMenu] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
 const [fontFamily, setFontFamily] = useState(() => localStorage.getItem('typedown.fontFamily') ?? 'serif')
  const [fontSize, setFontSize] = useState(() => parseInt(localStorage.getItem('typedown.fontSize') ?? '16', 10) || 16)
 const [lineHeight, setLineHeight] = useState(() => parseFloat(localStorage.getItem('typedown.lineHeight') ?? '1.85') || 1.85)
  const [letterSpacing, setLetterSpacing] = useState(() => parseFloat(localStorage.getItem('typedown.letterSpacing') ?? '0') || 0)

  const FONT_FAMILIES: Record<string, string> = {
    serif: "'Noto Serif SC', Georgia, serif",
    sans: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, 'PingFang SC', sans-serif",
    mono: "'DM Mono', 'SFMono-Regular', Menlo, monospace",
  }

  useEffect(() => {
    document.documentElement.style.setProperty('--editor-font-family', FONT_FAMILIES[fontFamily] ?? FONT_FAMILIES.serif)
    document.documentElement.style.setProperty('--editor-font-size', `${fontSize}px`)
    document.documentElement.style.setProperty('--editor-line-height', String(lineHeight))
    document.documentElement.style.setProperty('--editor-letter-spacing', letterSpacing ? `${letterSpacing}px` : 'normal')
    localStorage.setItem('typedown.fontFamily', fontFamily)
    localStorage.setItem('typedown.fontSize', String(fontSize))
    localStorage.setItem('typedown.lineHeight', String(lineHeight))
    localStorage.setItem('typedown.letterSpacing', String(letterSpacing))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fontFamily, fontSize, lineHeight, letterSpacing])

  useEffect(() => { setQuickOpenIndex(0) }, [quickOpenQuery])
  useEffect(() => { setEditingTitle(false) }, [activeId])

  useEffect(() => {
    document.documentElement.style.setProperty('--zoom', String(zoom))
    localStorage.setItem('typedown.zoom', String(zoom))
  }, [zoom])

  const quickOpenItems = useMemo(() => {
    const q = quickOpenQuery.toLowerCase()
    const fromNotes = notes.map((n) => ({ id: n.id, title: n.title, type: 'note' as const }))
    const fromWorkspace = workspace?.files.map((f) => ({ id: f.path, title: f.title, type: 'file' as const, path: f.path })) ?? []
    return [...fromNotes, ...fromWorkspace]
      .filter((item) => item.title.toLowerCase().includes(q))
      .slice(0, 12)
  }, [notes, workspace, quickOpenQuery])

  const updateActive = useCallback((patch: Partial<Note>) => {
    setSaved(false)
    setNotes((current) => current.map((note) => note.id === active?.id
      ? { ...note, ...patch, updatedAt: Date.now() }
      : note))
    scheduleSave()
  }, [active?.id, scheduleSave])

  const extensions = useMemo(() => createEditorExtensions(active?.filePath), [active?.filePath])
  const editor = useEditor({
    extensions,
    content: active?.markdown ?? '',
    contentType: 'markdown',
    enablePasteRules: false,
    editorProps: {
      attributes: { class: 'rich-editor', spellcheck: 'true' },
      handleKeyDown: (_view, event) => {
        if (event.key !== 'Tab') return false
        const editor = editorRef.current
        if (!isEditorUsable(editor)) return false
        event.preventDefault()
        const listType = editor.isActive('taskItem') ? 'taskItem' : 'listItem'
        if (event.shiftKey) {
          return editor.chain().focus().liftListItem(listType).run()
        }
        return editor.chain().focus().sinkListItem(listType).run()
      },
    },
    onCreate: ({ editor }) => setRichOutline(getEditorOutline(editor)),
    onUpdate: ({ editor }) => {
      if (!editor.isEditable || sourceModeRef.current) return
      setRichOutline(getEditorOutline(editor))
      updateActive({ markdown: editor.getMarkdown() })
    },
    immediatelyRender: false,
  }, [active?.filePath])

  useEffect(() => { editorRef.current = editor }, [editor])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(notes))
      localStorage.setItem(ACTIVE_KEY, activeId)
      setSaved(true)
    }, 350)
    return () => window.clearTimeout(timer)
  }, [notes, activeId])

  useEffect(() => {
    if (!isEditorUsable(editor)) return
    editor.setEditable(!sourceMode, false)
    if (!active || sourceMode) return
    if (editor.getMarkdown() !== active.markdown) {
      editor.commands.setContent(active.markdown, { contentType: 'markdown', emitUpdate: false })
      setRichOutline(getEditorOutline(editor))
    }
  }, [active?.markdown, editor, sourceMode])

  const filteredNotes = useMemo(() => notes
    .filter((note) => note.title.toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => b.updatedAt - a.updatedAt), [notes, search])
  const filteredWorkspaceFiles = useMemo(() => workspace?.files.filter((file) =>
    (file.relativePath ?? '').toLowerCase().includes(search.toLowerCase())) ?? [], [search, workspace])
  const workspaceTree = useMemo(() => buildFileTree(filteredWorkspaceFiles), [filteredWorkspaceFiles])
  const flattenedTree = useMemo(() => flattenTree(workspaceTree), [workspaceTree])
  const outline = useMemo(() => (sourceMode ? getOutline(active?.markdown ?? '') : richOutline)
    .filter((item) => item.text.toLowerCase().includes(search.toLowerCase())), [active?.markdown, richOutline, search, sourceMode])

  useEffect(() => {
    if (!isEditorUsable(editor)) return
    let isMouseDown = false
    let lastActiveBlock: Element | null = null
    let scrollTimer: number | null = null

    const onMouseDown = () => {
      isMouseDown = true
    }

    const onMouseUp = () => {
      isMouseDown = false
      // Only sync if selection is collapsed (not dragging a range)
      if (editor.state.selection.empty) {
        syncActiveBlock()
      }
    }

    const dom = editor.view.dom
    dom.addEventListener('mousedown', onMouseDown)
    window.addEventListener('mouseup', onMouseUp)

    function syncActiveBlock() {
      if (!isEditorUsable(editor)) return

      // Freeze during mouse drag or non-empty selection range
      if (isMouseDown || !editor.state.selection.empty) {
        return
      }

      const selection = editor.state.selection
      let block: Element | null = null
      try {
        const targetDom = editor.view.domAtPos(selection.anchor).node
        const element = (targetDom.nodeType === Node.TEXT_NODE ? targetDom.parentElement : targetDom) as HTMLElement | null
        block = element?.closest('p,h1,h2,h3,h4,h5,h6,blockquote,pre,li') ?? null
      } catch {
        return
      }

      // Update class ONLY when block actually changes
      if (block !== lastActiveBlock) {
        if (lastActiveBlock && lastActiveBlock.isConnected) {
          lastActiveBlock.classList.remove('active-block')
        }
        if (block) {
          block.classList.add('active-block')
        }
        lastActiveBlock = block
      }

      if (typewriterMode && block) {
        if (scrollTimer !== null) window.clearTimeout(scrollTimer)
        scrollTimer = window.setTimeout(() => {
          block?.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }, 50)
      }
    }

    editor.on('selectionUpdate', syncActiveBlock)
    editor.on('update', syncActiveBlock)
    syncActiveBlock()

    return () => {
      if (scrollTimer !== null) window.clearTimeout(scrollTimer)
      dom.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('mouseup', onMouseUp)
      editor.off('selectionUpdate', syncActiveBlock)
      editor.off('update', syncActiveBlock)
      if (lastActiveBlock && lastActiveBlock.isConnected) {
        lastActiveBlock.classList.remove('active-block')
      }
    }
  }, [editor, typewriterMode])

  useEffect(() => {
    if (sourceMode || !isEditorUsable(editor)) {
      if (!sourceMode) setSelectedWords(0)
      return
    }
    const syncSelectionWords = () => {
      if (!isEditorUsable(editor)) return
      const { selection } = editor.state
      if (!selection || selection.empty) {
        setSelectedWords(0)
        return
      }
      const text = editor.state.doc.textBetween(selection.from, selection.to, '\n')
      setSelectedWords(getWordCount(text))
    }
    syncSelectionWords()
    editor.on('selectionUpdate', syncSelectionWords)
    editor.on('update', syncSelectionWords)
    return () => {
      editor.off('selectionUpdate', syncSelectionWords)
      editor.off('update', syncSelectionWords)
    }
  }, [editor, sourceMode])

  useEffect(() => {
    const container = paperWrapRef.current
    if (!container || sourceMode || !isEditorUsable(editor)) {
      if (sourceMode) setActiveOutlineIndex(-1)
      return
    }
    let rafId = 0
    const computeActiveOutline = () => {
      rafId = 0
      if (!isEditorUsable(editor) || !paperWrapRef.current) return
      const headings = Array.from(editor.view.dom.querySelectorAll('h1,h2,h3,h4,h5,h6'))
      if (headings.length === 0) {
        setActiveOutlineIndex(-1)
        return
      }
      const threshold = paperWrapRef.current.getBoundingClientRect().top + 110
      let current = 0
      for (let i = 0; i < headings.length; i += 1) {
        if (headings[i].getBoundingClientRect().top <= threshold) {
          current = i
        } else {
          break
        }
      }
      setActiveOutlineIndex(current)
    }
    const onScroll = () => {
      if (rafId) return
      rafId = window.requestAnimationFrame(computeActiveOutline)
    }
    computeActiveOutline()
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      container.removeEventListener('scroll', onScroll)
    }
  }, [active?.id, editor, richOutline, sourceMode])

  function jumpToHeading(index: number) {
    if (!isEditorUsable(editor)) return
    setActiveOutlineIndex(index)
    const heading = editor.view.dom.querySelectorAll('h1,h2,h3,h4,h5,h6').item(index)
    heading?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  function addNote() {
    const note = createNote(notes.length + 1)
    setNotes((current) => [...current, note])
    setActiveId(note.id)
    setSourceMode(false)
    lastSavedRef.current = note.markdown
    void clearNativeDraft()
  }

  function acceptOpenedDocument(opened: OpenedDocument) {
    const current = notesRef.current
    const openedKey = normalizeDocPath(opened.path)
    const existing = current.find((note) => normalizeDocPath(note.filePath) === openedKey)
    if (existing) {
      const sameContent = existing.markdown === opened.contents
      // 有未保存修改且磁盘内容不同：不弹同步 confirm（会阻塞 WebView2 主线程），
      // 只切到该标签并标记冲突，把“是否重新载入”交给外部修改弹窗或用户保存时决定。
      if (isFileDirty(existing) && !sameContent) {
        setActiveId(existing.id)
        setExternalConflicts((conflicts) => conflicts.has(opened.path) ? conflicts : new Set(conflicts).add(opened.path))
        setMessage('该文件有未保存修改，已保留本地内容')
        return false
      }
      // 同一个文件可能同时通过实时推送和队列到达：内容一致时只切换标签，避免重复载入
      if (sameContent) {
        setActiveId(existing.id)
        return true
      }
      const next = current.map((note) => note.id === existing.id
        ? { ...note, title: opened.title, markdown: opened.contents, diskMarkdown: opened.contents, updatedAt: Date.now() }
        : note)
      notesRef.current = next
      setNotes(next)
      setActiveId(existing.id)
    } else {
      const note = noteFromFile(opened.path, opened.title, opened.contents)
      const isOnlyUntouchedWelcome = current.length === 1 && current[0].id === 'welcome' && !isFileDirty(current[0])
      const next = isOnlyUntouchedWelcome ? [note] : [...current, note]
      notesRef.current = next
      setNotes(next)
      setActiveId(note.id)
    }
    setSourceMode(false)
    setExternalConflicts((current) => {
      if (!current.has(opened.path)) return current
      const next = new Set(current)
      next.delete(opened.path)
      return next
    })
    setMessage('已打开文件')
    return true
  }

  function removeNote(id: string) {
    if (notes.length === 1) return
    const target = notes.find((note) => note.id === id)
    if (!target) return
    const warning = isFileDirty(target)
      ? `“${target.title}”有尚未写入磁盘的修改，仍要从文稿库移除吗？`
      : `要从文稿库移除“${target.title}”吗？磁盘文件不会被删除。`
    if (!window.confirm(warning)) return
    const next = notes.filter((note) => note.id !== id)
    setNotes(next)
    if (activeId === id) setActiveId(next[0].id)
  }

  function format(command: string, value?: string) {
    if (!isEditorUsable(editor)) return
    const chain = editor.chain().focus()
    if (command === 'undo') chain.undo().run()
    else if (command === 'redo') chain.redo().run()
    else if (command === 'formatBlock' && value === 'h1') chain.toggleHeading({ level: 1 }).run()
    else if (command === 'formatBlock' && value === 'h2') chain.toggleHeading({ level: 2 }).run()
    else if (command === 'formatBlock' && value === 'h3') chain.toggleHeading({ level: 3 }).run()
    else if (command === 'formatBlock' && value === 'blockquote') chain.toggleBlockquote().run()
    else if (command === 'formatBlock' && value === 'pre') chain.toggleCodeBlock().run()
    else if (command === 'bold') chain.toggleBold().run()
    else if (command === 'italic') chain.toggleItalic().run()
    else if (command === 'strikeThrough') chain.toggleStrike().run()
    else if (command === 'insertUnorderedList') chain.toggleBulletList().run()
    else if (command === 'insertOrderedList') chain.toggleOrderedList().run()
  }

  function addLink() {
    if (!isEditorUsable(editor)) return
    const previous = editor.getAttributes('link').href as string | undefined
    const url = window.prompt('链接地址', previous ?? 'https://')
    if (url === null) return
    if (!url) editor.chain().focus().extendMarkRange('link').unsetLink().run()
    else editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run()
  }

  function downloadNote() {
    if (!active) return
    const blob = new Blob([currentMarkdown()], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${active.title.replace(/[\\/:*?"<>|]/g, '-')}.md`
    link.click()
    URL.revokeObjectURL(url)
  }

  async function openDocument() {
    if (!isDesktop()) {
      fileInputRef.current?.click()
      return
    }
    try {
      const result = await openNativeDocument()
      if (result.cancelled) return
      if (!result.ok || !result.document) {
        setMessage(`打开失败：${result.error ?? '未知错误'}`)
        return
      }
      acceptOpenedDocument(result.document)
    } catch (error) {
      setMessage(`打开失败：${String(error)}`)
    }
  }

  async function chooseWorkspace() {
    if (!isDesktop()) {
      setMessage('文件夹工作区仅在桌面应用中可用')
      return
    }
    try {
      const selected = await openNativeWorkspace()
      if (!selected) return
      setWorkspace(selected)
      setSidebarTab('workspace')
      setSearch('')
      setMessage(`已打开工作区“${selected.name}”`)
    } catch (error) {
      setMessage(`打开文件夹失败：${String(error)}`)
    }
  }

  async function refreshWorkspace() {
    if (!workspace) return
    try {
      setWorkspace(await refreshNativeWorkspace(workspace.root))
      setMessage('工作区已刷新')
    } catch (error) {
      setMessage(`刷新失败：${String(error)}`)
    }
  }

  async function openWorkspaceFile(path: string) {
    try {
      acceptOpenedDocument(await readNativeWorkspaceDocument(path))
    } catch (error) {
      setMessage(`读取文稿失败：${String(error)}`)
    }
  }

  async function openWorkspaceSearchMatch(match: WorkspaceSearchMatch) {
    pendingSearchJumpRef.current = {
      path: match.path,
      query: search,
      caseSensitive: workspaceCaseSensitive,
    }
    await openWorkspaceFile(match.path)
  }

  useEffect(() => {
    if (sidebarTab !== 'workspace' || workspaceSearchMode !== 'content' || !workspace) {
      setWorkspaceResults([])
      setWorkspaceSearchTruncated(false)
      setWorkspaceSearching(false)
      return
    }
    const query = search.trim()
    if (!query) {
      setWorkspaceResults([])
      setWorkspaceSearchTruncated(false)
      setWorkspaceSearching(false)
      return
    }
    let cancelled = false
    setWorkspaceSearching(true)
    const timer = window.setTimeout(() => {
      void searchNativeWorkspace(workspace.root, search, workspaceCaseSensitive, 200).then((res) => {
        if (cancelled) return
        setWorkspaceSearching(false)
        if (!res.ok) {
          setWorkspaceResults([])
          setWorkspaceSearchTruncated(false)
          if (res.error) setMessage(res.error)
          return
        }
        setWorkspaceResults(res.matches)
        setWorkspaceSearchTruncated(res.truncated)
      })
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [search, sidebarTab, workspace, workspaceCaseSensitive, workspaceSearchMode])

  useEffect(() => {
    const pending = pendingSearchJumpRef.current
    if (!pending || !active?.filePath) return
    if (normalizeDocPath(active.filePath) !== normalizeDocPath(pending.path)) return
    pendingSearchJumpRef.current = null
    setFindReplace((prev) => ({
      ...prev,
      visible: true,
      query: pending.query,
      caseSensitive: pending.caseSensitive,
    }))
  }, [active?.filePath, active?.markdown])

  function currentMarkdown() {
    const instance = editorRef.current
    if (!sourceMode && isEditorUsable(instance)) {
      try {
        commitMarkdownSourceEdit(instance)
        return instance.getMarkdown()
      } catch {}
    }
    return active?.markdown ?? ''
  }

  function toggleSourceMode() {
    if (!sourceMode) currentMarkdown()
    setSourceMode((value) => !value)
  }

  async function saveDocument(saveAs = false) {
    if (!active) return
    if (!isDesktop()) {
      downloadNote()
      return
    }
    let force = false
    if (!saveAs && active.filePath && externalConflicts.has(active.filePath)) {
      if (!window.confirm('磁盘版本在你编辑期间发生了变化，或文件已被移动/删除。继续保存会覆盖或重建它，确定吗？')) return
      force = true
    }
    const markdown = currentMarkdown()
    try {
      const previousPath = active.filePath
      let result = await saveNativeDocument(
        saveAs ? undefined : active.filePath,
        active.title,
        markdown,
        saveAs ? undefined : active.diskMarkdown,
        force,
      )

      // 磁盘版本已变化：交给用户明确决定是否覆盖，而不是静默失败
      if (!result.ok && result.error === 'EXTERNAL_DOCUMENT_CHANGED' && !saveAs && active.filePath) {
        setExternalConflicts((current) => new Set(current).add(active.filePath!))
        if (!window.confirm('文件刚刚被其他程序修改、移动或删除。仍要用当前内容覆盖或重建它吗？')) return
        result = await saveNativeDocument(active.filePath, active.title, markdown, active.diskMarkdown, true)
      }

      // 用户在系统保存框点了取消：保持安静
      if (result.cancelled) return
      if (!result.ok || !result.path) {
        setMessage(`保存失败：${describeSaveError(result.error)}`)
        return
      }

      const path = result.path
      updateActive({ filePath: path, title: titleFromPath(path), diskMarkdown: markdown })
      setExternalConflicts((current) => {
        const next = new Set(current)
        if (previousPath) next.delete(previousPath)
        next.delete(path)
        return next
      })
      setMessage(saveAs ? '副本已保存' : '文件已保存')
      lastSavedRef.current = markdown
      void clearNativeDraft()
    } catch (error) {
      setMessage(`保存失败：${String(error)}`)
    }
  }

  function closeExternalPrompt() {
    externalPromptRef.current = null
    setExternalPrompt(null)
  }

  async function resolveExternalPrompt(action: 'reload' | 'keep' | 'overwrite') {
    const prompt = externalPromptRef.current
    if (!prompt) return
    const { path, diskMarkdown } = prompt
    closeExternalPrompt()

    const matches = (candidate: Note) => normalizeDocPath(candidate.filePath) === normalizeDocPath(path)
    const clearConflict = () => setExternalConflicts((current) => {
      const updated = new Set(current)
      updated.delete(path)
      return updated
    })

    if (action === 'reload') {
      const next = notesRef.current.map((note) => matches(note)
        ? { ...note, markdown: diskMarkdown, diskMarkdown, updatedAt: Date.now() }
        : note)
      notesRef.current = next
      setNotes(next)
      clearConflict()
      setMessage('已载入磁盘上的最新修改')
      return
    }

    if (action === 'keep') {
      // 保留本地内容：只标记冲突，绝不写盘
      setExternalConflicts((current) => current.has(path) ? current : new Set(current).add(path))
      setMessage('已保留本地内容；保存前会再次确认')
      return
    }

    const note = notesRef.current.find(matches)
    if (!note) return
    const result = await saveNativeDocument(path, note.title, note.markdown, note.diskMarkdown, true)
    if (!result.ok) {
      setMessage(`覆盖失败：${describeSaveError(result.error)}`)
      return
    }
    const next = notesRef.current.map((candidate) => matches(candidate)
      ? { ...candidate, diskMarkdown: note.markdown, updatedAt: Date.now() }
      : candidate)
    notesRef.current = next
    setNotes(next)
    clearConflict()
    setMessage('已用当前内容覆盖磁盘文件')
  }

  function importNote(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const note: Note = {
        id: crypto.randomUUID(),
        title: file.name.replace(/\.md$/i, ''),
        markdown: String(reader.result),
        updatedAt: Date.now(),
      }
      setNotes((current) => [...current, note])
      setActiveId(note.id)
    }
    reader.readAsText(file)
    event.target.value = ''
  }

  async function openHistoryPanel() {
    if (!active?.filePath || !isDesktop()) {
      setMessage('请先将文稿保存到本地文件后查看历史快照')
      return
    }
    setMoreMenu(false)
    setHistoryOpen(true)
    setHistoryLoading(true)
    setSelectedSnapshot(null)
    const list = await listDocumentSnapshots(active.filePath)
    setHistorySnapshots(list)
    if (list.length > 0) {
      const detail = await readDocumentSnapshot(active.filePath, list[0].id)
      setSelectedSnapshot(detail)
    }
    setHistoryLoading(false)
  }

  async function selectHistorySnapshot(snapshotId: string) {
    if (!active?.filePath) return
    const detail = await readDocumentSnapshot(active.filePath, snapshotId)
    if (detail) setSelectedSnapshot(detail)
  }

  function restoreHistorySnapshot() {
    if (!selectedSnapshot || !active) return
    const content = selectedSnapshot.contents
    if (!sourceMode && isEditorUsable(editor)) {
      editor.commands.setContent(content, { contentType: 'markdown', emitUpdate: false })
      setRichOutline(getEditorOutline(editor))
    }
    updateActive({ markdown: content })
    setHistoryOpen(false)
    setMessage('已恢复所选历史快照，保存后将写入文件')
  }

  async function exportPdf() {
    if (!active) return
    const rawHtml = renderMarkdownToHtml(currentMarkdown())
    const html = await inlineMermaidDiagramsInHtml(rawHtml)
    const document_ = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${encodeHtmlEntities(active.title)}</title><style>body{max-width:780px;margin:40px auto;padding:0 24px;font-family:"Noto Serif SC",Georgia,serif;font-size:16px;line-height:1.85;color:#333}h1{font-size:2em;border-bottom:1px solid #eee;padding-bottom:.3em}h2{font-size:1.4em;border-bottom:1px solid #eee;padding-bottom:.25em}a{color:#b65b3e}blockquote{border-left:4px solid #b65b3e;padding-left:1.2em;color:#666;font-style:italic}code{background:#f6f6f6;padding:.2em .4em;border-radius:3px;color:#c7254e;font-family:"DM Mono",monospace;font-size:.85em}pre{background:#0d1117;color:#e6edf3;border-radius:6px;padding:16px;overflow:auto}img{max-width:100%}table{border-collapse:collapse}th,td{border:1px solid #ddd;padding:.5em .7em}th{background:#f7f7f7}mark{background:#fffd72;padding:.1em .2em;border-radius:2px}sub,sup{font-size:.75em}
@media print {
  body { max-width: 100%; margin: 0; padding: 20px; }
  pre { white-space: pre-wrap; word-break: break-all; }
}
${exportStylesFor(html)}
</style>
<script>
window.addEventListener('load', function() {
  setTimeout(function() { window.print(); }, 400);
});
</script>
</head><body>${html}</body></html>`
    void openExportInBrowser(active.title || '未命名文稿', document_).then(
      () => setMessage('已在浏览器打开，按 Ctrl+P 或使用打印对话框另存为 PDF'),
      (error) => setMessage(`导出失败：${String(error)}`),
    )
  }

  async function exportHtml() {
    if (!active) return
    const rawHtml = renderMarkdownToHtml(currentMarkdown())
    const html = await inlineMermaidDiagramsInHtml(rawHtml)
    const full = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${encodeHtmlEntities(active.title)}</title>
<style>
body { max-width: 780px; margin: 40px auto; padding: 0 24px; font-family: "Noto Serif SC", Georgia, serif; font-size: 17px; line-height: 1.9; color: #333; }
h1 { font-size: 2.1em; } h2 { font-size: 1.45em; } h3 { font-size: 1.15em; }
a { color: #b65b3e; } blockquote { border-left: 3px solid #d7a28f; margin-left: 0; padding-left: 1.2em; color: #777; }
code { background: #f0ede8; padding: .15em .35em; border-radius: 3px; font-family: "DM Mono", monospace; font-size: .85em; }
pre { background: #2e2c2a; color: #eee; border-radius: 8px; padding: 16px; overflow: auto; }
pre code { background: none; } img { max-width: 100%; } table { border-collapse: collapse; } th, td { border: 1px solid #ddd; padding: .5em .7em; }
${exportStylesFor(html)}
</style>
</head>
<body>
${html}
</body>
</html>`
    void exportHtmlFile(active.title || '未命名文稿', full).then(
      (path) => path && setMessage(`已导出 HTML 文件${typeof path === 'string' && path.includes('.') ? '：' + path.split(/[/\\\\]/).pop() : ''}`),
      (error) => setMessage(`导出失败：${String(error)}`),
    )
  }

  async function copyRichText() {
    if (!active) return
    const md = currentMarkdown()
    const rawHtml = renderMarkdownToHtml(md)
    if (!rawHtml) {
      setMessage('当前环境无法生成富文本')
      return
    }
    const ok = await copyRichTextToClipboard(rawHtml, md)
    setMessage(ok ? '已复制为富文本（可直接粘贴至公众号/飞书/知乎）' : '复制富文本失败')
  }

  function renderMarkdownToHtml(markdown: string): string {
    if (!isEditorUsable(editor) || !editor.markdown) return ''
    return sourceMode
      ? generateHTML(editor.markdown.parse(markdown), extensions)
      : editor.getHTML()
  }

  function insertTable() {
    if (!isEditorUsable(editor)) return
    editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
  }

  function insertHorizontalRule() {
    if (!isEditorUsable(editor)) return
    editor.chain().focus().setHorizontalRule().run()
  }

  function insertInlineCode() {
    if (!isEditorUsable(editor)) return
    editor.chain().focus().toggleCode().run()
  }

  function toggleHighlight() {
    if (!isEditorUsable(editor)) return
    editor.chain().focus().toggleHighlight().run()
  }

  function toggleSubscript() {
    if (!isEditorUsable(editor)) return
    editor.chain().focus().toggleSubscript().run()
  }

  function toggleSuperscript() {
    if (!isEditorUsable(editor)) return
    editor.chain().focus().toggleSuperscript().run()
  }

  function clearFormat() {
    if (!isEditorUsable(editor)) return
    editor.chain().focus().unsetAllMarks().clearNodes().setParagraph().run()
  }

  function insertMath() {
    if (!isEditorUsable(editor)) return
    const latex = window.prompt('LaTeX 公式', 'E = mc^2')
    if (latex === null || !latex) return
    editor.chain().focus().insertBlockMath({ latex }).run()
  }

  function insertImageDialog() {
    imageInputRef.current?.click()
  }

  function insertImageFile(file: File, alt?: string) {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '')
      if (!dataUrl) return
      const docPath = activeRef.current?.filePath
      if (docPath && isDesktop()) {
        const hint = file.name || `image.${file.type.split('/')[1]?.replace('svg+xml', 'svg') || 'png'}`
        void savePastedImage(docPath, hint, dataUrl).then((res) => {
          const currentEditor = editorRef.current
          if (!isEditorUsable(currentEditor)) return
          if (res.ok && res.relativePath) {
            currentEditor.chain().focus().setImage({ src: res.relativePath, ...(alt ? { alt } : {}) }).run()
            setMessage('图片已保存至 ./assets/')
            return
          }
          currentEditor.chain().focus().setImage({ src: dataUrl, ...(alt ? { alt } : {}) }).run()
          if (res.error && res.error !== 'UNSUPPORTED') setMessage(`本地保存图片失败，已内嵌：${res.error}`)
        })
        return
      }
      const currentEditor = editorRef.current
      if (!isEditorUsable(currentEditor)) return
      currentEditor.chain().focus().setImage({ src: dataUrl, ...(alt ? { alt } : {}) }).run()
      if (isDesktop() && !docPath) {
        setMessage('文稿未保存，图片暂以内嵌方式插入')
      }
    }
    reader.readAsDataURL(file)
  }

  function insertImageFromFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (!file || !editor) return
    insertImageFile(file, file.name)
    event.target.value = ''
  }

  function insertEmoji(emoji: string) {
    if (!isEditorUsable(editor)) return
    editor.chain().focus().insertContent(emoji).run()
    setEmojiPicker(false)
  }

  const EMOJIS = ['😀','😎','🤔','👍','👏','🙏','💪','🎉','🔥','✨','📚','✏️','📝','💡','⚠️','✅','❌','❤️','🧠','🚀','⭐','📝','📌','🏷️','🎯','🔧','⚙️','📊','📈','💡','🔍','📋','💻','🖥️','⌨️','🖱️','🗑️','📁','📂','🔗','📎','✂️','📋','📌','📍','🔴','🟠','🟡','🟢','🔵','🟣','⚫','⚪','🟤']

  function applyTheme(next: string) {
    setTheme(next)
    localStorage.setItem('typedown.theme', next)
  }

  function closeContextMenu() { setContextMenu(null) }

  function handleTitlebarDrag(event: React.MouseEvent) {
    if (event.button !== 0) return
    const target = event.target as Element
    if (target?.closest?.('button, input, textarea, select, a, [contenteditable="true"], .more-menu, .settings-panel')) return
    void startWindowDrag()
  }

  function handleContextMenu(event: React.MouseEvent) {
    event.preventDefault()
    setContextMenu({ x: event.clientX, y: event.clientY })
  }

  function pasteImage(event: React.ClipboardEvent) {
    const items = event.clipboardData?.items
    if (!items) return
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        event.preventDefault()
        const file = item.getAsFile()
        if (!file || !editor) return
        insertImageFile(file)
        return
      }
    }
  }

  function handleDrop(event: React.DragEvent) {
    const files = event.dataTransfer?.files
    if (!files || files.length === 0) return
    for (const file of Array.from(files)) {
      if (file.type.startsWith('image/')) {
        event.preventDefault()
        if (!isEditorUsable(editor)) return
        insertImageFile(file, file.name)
        return
      }
    }
  }

  function scrollMatchIntoView(targetEditor: ReturnType<typeof useEditor>, pos: number) {
    if (!isEditorUsable(targetEditor)) return
    try {
      const currentEl = targetEditor.view.dom.querySelector('.search-match-current') as HTMLElement | null
      if (currentEl) {
        currentEl.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
        return
      }
      const dom = targetEditor.view.domAtPos(pos).node
      const el = (dom.nodeType === Node.TEXT_NODE ? dom.parentElement : dom) as HTMLElement | null
      el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    } catch {
      // 切换文档或快速编辑期间 DOM 位置可能暂未对齐
    }
  }

  function openFindBar() {
    setFindReplace((prev) => ({ ...prev, visible: true }))
    window.setTimeout(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    }, 0)
  }

  function closeFindBar() {
    setFindReplace((prev) => (prev.visible ? { ...prev, visible: false } : prev))
    setFindProgress(null)
    sourceFindIndexRef.current = -1
    if (isEditorUsable(editorRef.current)) {
      clearSearchHighlight(editorRef.current)
    }
  }

  const prevActiveIdRef = useRef(activeId)
  useEffect(() => {
    if (prevActiveIdRef.current === activeId) return
    prevActiveIdRef.current = activeId
    sourceFindIndexRef.current = -1
    setFindProgress(null)
    setFindReplace((prev) => (prev.visible ? { ...prev, visible: false } : prev))
    if (isEditorUsable(editorRef.current)) {
      clearSearchHighlight(editorRef.current)
    }
  }, [activeId])

  useEffect(() => {
    if (!isEditorUsable(editor)) return
    const onTransaction = ({ transaction }: { transaction: { docChanged: boolean } }) => {
      if (!transaction.docChanged) return
      const searchState = getSearchHighlightState(editor)
      if (!searchState || !searchState.active || !searchState.query) return
      setFindProgress(searchState.matches.length > 0
        ? { index: searchState.activeIndex + 1, total: searchState.matches.length }
        : { index: 0, total: 0 })
    }
    editor.on('transaction', onTransaction)
    return () => {
      editor.off('transaction', onTransaction)
    }
  }, [editor])

  useEffect(() => {
    if (sourceMode) {
      if (isEditorUsable(editor)) clearSearchHighlight(editor)
      return
    }
    if (!isEditorUsable(editor)) return
    if (!findReplace.visible || !findReplace.query) {
      clearSearchHighlight(editor)
      setFindProgress(null)
      return
    }
    const matches = findDocumentMatches(editor.state.doc, findReplace.query, findReplace.caseSensitive)
    const cursor = editor.state.selection.from
    const nearest = matches.findIndex((match) => match.from >= cursor)
    const activeIndex = matches.length === 0 ? -1 : (nearest >= 0 ? nearest : 0)
    const nextState = setSearchHighlight(editor, {
      active: true,
      query: findReplace.query,
      caseSensitive: findReplace.caseSensitive,
      activeIndex,
    })
    const resolvedIndex = nextState?.activeIndex ?? activeIndex
    setFindProgress(matches.length > 0
      ? { index: resolvedIndex + 1, total: matches.length }
      : { index: 0, total: 0 })
    if (matches.length > 0 && resolvedIndex >= 0) {
      scrollMatchIntoView(editor, matches[resolvedIndex].from)
    }
  }, [editor, findReplace.caseSensitive, findReplace.query, findReplace.visible, sourceMode])

  useEffect(() => {
    if (!sourceMode) return
    if (!findReplace.visible || !findReplace.query) {
      sourceFindIndexRef.current = -1
      setFindProgress(null)
      return
    }
    const matches = findTextMatches(active?.markdown ?? '', findReplace.query, findReplace.caseSensitive)
    if (matches.length === 0) {
      sourceFindIndexRef.current = -1
      setFindProgress({ index: 0, total: 0 })
      return
    }
    const clamped = sourceFindIndexRef.current >= 0 && sourceFindIndexRef.current < matches.length
      ? sourceFindIndexRef.current
      : 0
    sourceFindIndexRef.current = clamped
    setFindProgress({ index: clamped + 1, total: matches.length })
  }, [active?.markdown, findReplace.caseSensitive, findReplace.query, findReplace.visible, sourceMode])

  function findInDocument(direction: 1 | -1 = 1) {
    if (!findReplace.query) return

    if (sourceMode) {
      const text = active?.markdown ?? ''
      const matches = findTextMatches(text, findReplace.query, findReplace.caseSensitive)
      if (matches.length === 0) {
        sourceFindIndexRef.current = -1
        setFindProgress({ index: 0, total: 0 })
        setMessage('未找到匹配内容')
        return
      }
      const currentIndex = sourceFindIndexRef.current
      const nextIndex = currentIndex >= 0 && currentIndex < matches.length
        ? (currentIndex + direction + matches.length) % matches.length
        : (direction > 0 ? 0 : matches.length - 1)
      sourceFindIndexRef.current = nextIndex
      const target = matches[nextIndex]
      setFindProgress({ index: nextIndex + 1, total: matches.length })
      const textarea = sourceEditorRef.current
      if (textarea) {
        textarea.focus()
        textarea.setSelectionRange(target.from, target.to)
      }
      return
    }

    if (!isEditorUsable(editor)) return
    const currentState = getSearchHighlightState(editor)
    const matches = currentState?.active && currentState.query === findReplace.query && currentState.caseSensitive === findReplace.caseSensitive
      ? currentState.matches
      : findDocumentMatches(editor.state.doc, findReplace.query, findReplace.caseSensitive)

    if (matches.length === 0) {
      setSearchHighlight(editor, {
        active: true,
        query: findReplace.query,
        caseSensitive: findReplace.caseSensitive,
        activeIndex: -1,
      })
      setFindProgress({ index: 0, total: 0 })
      setMessage('未找到匹配内容')
      return
    }

    const currentIndex = currentState?.activeIndex ?? -1
    const nextIndex = currentIndex >= 0 && currentIndex < matches.length
      ? (currentIndex + direction + matches.length) % matches.length
      : (direction > 0 ? 0 : matches.length - 1)
    const nextState = setSearchHighlight(editor, {
      active: true,
      query: findReplace.query,
      caseSensitive: findReplace.caseSensitive,
      activeIndex: nextIndex,
    })
    const resolvedIndex = nextState?.activeIndex ?? nextIndex
    const target = matches[resolvedIndex] ?? matches[0]
    setFindProgress({ index: resolvedIndex + 1, total: matches.length })
    if (target) scrollMatchIntoView(editor, target.from)
  }

  function replaceInDocument() {
    if (!findReplace.query) return

    if (sourceMode) {
      const text = active?.markdown ?? ''
      const matches = findTextMatches(text, findReplace.query, findReplace.caseSensitive)
      if (matches.length === 0) {
        sourceFindIndexRef.current = -1
        setFindProgress({ index: 0, total: 0 })
        setMessage('未找到匹配内容')
        return
      }
      const currentIndex = sourceFindIndexRef.current >= 0 && sourceFindIndexRef.current < matches.length
        ? sourceFindIndexRef.current
        : 0
      const target = matches[currentIndex]
      const updatedText = text.slice(0, target.from) + findReplace.replacement + text.slice(target.to)
      const afterPos = target.from + findReplace.replacement.length
      updateActive({ markdown: updatedText })
      const nextMatches = findTextMatches(updatedText, findReplace.query, findReplace.caseSensitive)
      if (nextMatches.length === 0) {
        sourceFindIndexRef.current = -1
        setFindProgress({ index: 0, total: 0 })
        return
      }
      const foundNext = nextMatches.findIndex((match) => match.from >= afterPos)
      const nextIndex = foundNext >= 0 ? foundNext : 0
      sourceFindIndexRef.current = nextIndex
      setFindProgress({ index: nextIndex + 1, total: nextMatches.length })
      const nextTarget = nextMatches[nextIndex]
      window.setTimeout(() => {
        const textarea = sourceEditorRef.current
        if (textarea) {
          textarea.focus()
          textarea.setSelectionRange(nextTarget.from, nextTarget.to)
        }
      }, 0)
      return
    }

    if (!isEditorUsable(editor)) return
    const currentState = getSearchHighlightState(editor)
    const matches = currentState?.active && currentState.query === findReplace.query && currentState.caseSensitive === findReplace.caseSensitive
      ? currentState.matches
      : findDocumentMatches(editor.state.doc, findReplace.query, findReplace.caseSensitive)

    if (matches.length === 0) {
      setFindProgress({ index: 0, total: 0 })
      setMessage('未找到匹配内容')
      return
    }

    const currentIndex = currentState && currentState.activeIndex >= 0 && currentState.activeIndex < matches.length
      ? currentState.activeIndex
      : 0
    const target = matches[currentIndex]
    const replacement = findReplace.replacement

    const tr = editor.state.tr
    if (replacement) tr.insertText(replacement, target.from, target.to)
    else tr.delete(target.from, target.to)
    editor.view.dispatch(tr)

    const afterPos = target.from + replacement.length
    const updatedMatches = getSearchHighlightState(editor)?.matches
      ?? findDocumentMatches(editor.state.doc, findReplace.query, findReplace.caseSensitive)
    if (updatedMatches.length === 0) {
      setSearchHighlight(editor, {
        active: true,
        query: findReplace.query,
        caseSensitive: findReplace.caseSensitive,
        activeIndex: -1,
      })
      setFindProgress({ index: 0, total: 0 })
      return
    }

    const foundNext = updatedMatches.findIndex((match) => match.from >= afterPos)
    const nextIndex = foundNext >= 0 ? foundNext : 0
    setSearchHighlight(editor, {
      active: true,
      query: findReplace.query,
      caseSensitive: findReplace.caseSensitive,
      activeIndex: nextIndex,
    })
    setFindProgress({ index: nextIndex + 1, total: updatedMatches.length })
    scrollMatchIntoView(editor, updatedMatches[nextIndex].from)
  }

  function replaceAllInDocument() {
    if (!findReplace.query) return

    if (sourceMode) {
      const text = active?.markdown ?? ''
      const matches = findTextMatches(text, findReplace.query, findReplace.caseSensitive)
      if (matches.length === 0) {
        sourceFindIndexRef.current = -1
        setFindProgress({ index: 0, total: 0 })
        setMessage('未找到匹配内容')
        return
      }
      let result = ''
      let cursor = 0
      for (const match of matches) {
        result += text.slice(cursor, match.from) + findReplace.replacement
        cursor = match.to
      }
      result += text.slice(cursor)
      updateActive({ markdown: result })
      const remaining = findTextMatches(result, findReplace.query, findReplace.caseSensitive)
      sourceFindIndexRef.current = remaining.length > 0 ? 0 : -1
      setFindProgress(remaining.length > 0 ? { index: 1, total: remaining.length } : { index: 0, total: 0 })
      setMessage(`已替换 ${matches.length} 处匹配`)
      return
    }

    if (!isEditorUsable(editor)) return
    const ranges = findDocumentMatches(editor.state.doc, findReplace.query, findReplace.caseSensitive)

    if (ranges.length === 0) {
      setFindProgress({ index: 0, total: 0 })
      setMessage('未找到匹配内容')
      return
    }

    // 单个事务内从后往前替换：只产生一步撤销，也不会误伤链接地址或代码块内容
    const tr = editor.state.tr
    const replacement = findReplace.replacement
    for (let i = ranges.length - 1; i >= 0; i -= 1) {
      const { from, to } = ranges[i]
      if (replacement) tr.insertText(replacement, from, to)
      else tr.delete(from, to)
    }
    editor.view.dispatch(tr)

    const remaining = getSearchHighlightState(editor)?.matches ?? []
    setFindProgress(remaining.length > 0 ? { index: 1, total: remaining.length } : { index: 0, total: 0 })
    setMessage(`已替换 ${ranges.length} 处匹配`)
  }

  // 用 ref 持有最新处理函数：监听器只绑定一次，不再随每次渲染解绑/重绑
  const shortcutsRef = useRef<(event: KeyboardEvent) => void>(() => {})

  useEffect(() => {
    const handler = (event: KeyboardEvent) => shortcutsRef.current(event)
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  shortcutsRef.current = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void saveDocument(event.shiftKey)
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') {
        event.preventDefault()
        addNote()
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'o') {
        event.preventDefault()
        void openDocument()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        setSidebar(true)
        setSidebarTab('workspace')
        setWorkspaceSearchMode('content')
        if (!workspace) {
          setMessage('请先打开文件夹工作区以进行全文搜索')
        }
        window.setTimeout(() => {
          sidebarSearchRef.current?.focus()
          sidebarSearchRef.current?.select()
        }, 0)
        return
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        openFindBar()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'h') {
        event.preventDefault()
        openFindBar()
      }
      if (event.key === 'Escape' && findReplace.visible) {
        closeFindBar()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '1') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 1 }).run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '2') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 2 }).run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '3') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 3 }).run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '4') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 4 }).run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '5') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 5 }).run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '6') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 6 }).run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '0') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().setParagraph().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'b' && !event.shiftKey) {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleBold().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'i' && !event.shiftKey) {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleItalic().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'u' && !event.shiftKey) {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleUnderline().run()
      }
      // 删除线改用 Alt+Shift+5（与 Typora 一致），把 Ctrl+Shift+S 让给“另存为”
      if (event.altKey && event.shiftKey && (event.key === '5' || event.key === '%')) {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleStrike().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && (event.key === '8' || event.key === '*')) {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleBulletList().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && (event.key === '9' || event.key === '(')) {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleOrderedList().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'b') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleTaskList().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'c') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleCodeBlock().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '`') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleCode().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '/') {
        event.preventDefault()
        toggleSourceMode()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'j') {
        event.preventDefault()
        void exportHtml()
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !event.shiftKey) {
        event.preventDefault()
        addLink()
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault()
        setQuickOpen(true)
        setQuickOpenQuery('')
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 't' && !event.shiftKey) {
        event.preventDefault()
        insertTable()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'm') {
        event.preventDefault()
        insertMath()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'i') {
        event.preventDefault()
        insertImageDialog()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'h') {
        event.preventDefault()
        toggleHighlight()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().toggleCodeBlock().run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === ']') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().sinkListItem('listItem').run()
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '[') {
        event.preventDefault()
        if (isEditorUsable(editor)) editor.chain().focus().liftListItem('listItem').run()
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        setSidebar((v) => !v)
      }
      if (event.key === 'F8') {
        event.preventDefault()
        setFocusMode((v) => !v)
      }
      if (event.key === 'F9') {
        event.preventDefault()
        setTypewriterMode((v) => !v)
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '=') {
        event.preventDefault()
        setZoom((z) => Math.min(z + 0.1, 2))
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '-') {
        event.preventDefault()
        setZoom((z) => Math.max(z - 0.1, 0.5))
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '\\') {
        event.preventDefault()
        setZoom(1)
      }
      if (event.key === 'Escape' && quickOpen) {
        setQuickOpen(false)
      }
  };

  useEffect(() => {
    if (theme === 'auto') document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  useEffect(() => {
    if (!contextMenu) return
    function close() { setContextMenu(null) }
    window.addEventListener('click', close)
    window.addEventListener('contextmenu', close)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('contextmenu', close)
    }
 }, [contextMenu])

  useEffect(() => {
    if (!moreMenu) return
    function close(event: MouseEvent) {
      const target = event.target as Element | null
      if (target && !target.closest?.('.more-wrap')) setMoreMenu(false)
    }
    function onKey(event: KeyboardEvent) { if (event.key === 'Escape') setMoreMenu(false) }
    document.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [moreMenu])

 const fileDirty = active ? isFileDirty(active) : false
  const hasDirtyFiles = notes.some(isFileDirty)
  const desktop = isDesktop()

  useEffect(() => {
    function preventAccidentalClose(event: BeforeUnloadEvent) {
      if (!hasDirtyFiles) return
      event.preventDefault()
    }
    window.addEventListener('beforeunload', preventAccidentalClose)
    return () => window.removeEventListener('beforeunload', preventAccidentalClose)
  }, [hasDirtyFiles])

  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => setMessage(''), 2800)
    return () => window.clearTimeout(timer)
  }, [message])

  useEffect(() => {
    if (!isDesktop()) return
    let disposed = false
    let stopListening: (() => void) | undefined
    let stopCloseListener: (() => void) | undefined
    let pendingRetryTimer: number | undefined

    void (async () => {
      // 顺序很重要：先注册实时推送入口，再通知后端就绪，最后依次消费
      // 启动文档、加载期队列、草稿，任何一步都不会覆盖前一步打开的文件。
      const unlisten = await onNativeDocumentOpened((document) => acceptOpenedDocument(document))
      if (disposed) {
        unlisten()
        return
      }
      stopListening = unlisten

      await markFrontendReady()
      if (disposed) return

      const startupDocuments = await takeStartupDocuments()
      if (disposed) return
      startupDocuments.forEach(acceptOpenedDocument)

      const queuedDocuments = await takePendingDocuments()
      if (disposed) return
      queuedDocuments.forEach(acceptOpenedDocument)

      await restoreDraftIfAppropriate(startupDocuments.length > 0 || queuedDocuments.length > 0)
      if (disposed) return

      // 兜底：极少数情况下后端在取队列之后才完成入队
      pendingRetryTimer = window.setTimeout(() => {
        void takePendingDocuments(true).then((documents) => {
          if (!disposed) documents.forEach(acceptOpenedDocument)
        })
      }, 1500)
    })()

    void onNativeCloseRequested(() => {
      if (!notesRef.current.some(isFileDirty)) return true
      setCloseConfirmationOpen(true)
      return false
    }).then((unlisten) => {
      if (disposed) unlisten()
      else stopCloseListener = unlisten
    })
    return () => {
      disposed = true
      if (pendingRetryTimer) window.clearTimeout(pendingRetryTimer)
      stopListening?.()
      stopCloseListener?.()
    }
  }, [])

  menuHandlerRef.current = (id: string) => {
    switch (id) {
      case 'settings': setSettingsOpen(true); break
      case 'quit':
        if (notesRef.current.some(isFileDirty)) setCloseConfirmationOpen(true)
        else void quitNativeApp()
        break
      case 'new': addNote(); break
      case 'open': void openDocument(); break
      case 'save': void saveDocument(false); break
      case 'save_as': void saveDocument(true); break
      case 'import': fileInputRef.current?.click(); break
      case 'export_html': void exportHtml(); break
      case 'export_pdf': void exportPdf(); break
      case 'open_workspace': void chooseWorkspace(); break
      case 'reveal':
        if (active?.filePath) void revealNativeDocument(active.filePath)
        else setMessage('当前文稿未保存到磁盘')
        break
      case 'undo': if (isEditorUsable(editor)) editor.chain().focus().undo().run(); break
      case 'redo': if (isEditorUsable(editor)) editor.chain().focus().redo().run(); break
      case 'find': openFindBar(); break
      case 'replace': openFindBar(); break
      case 'clear_format': clearFormat(); break
      case 'h1': if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 1 }).run(); break
      case 'h2': if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 2 }).run(); break
      case 'h3': if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 3 }).run(); break
      case 'h4': if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 4 }).run(); break
      case 'h5': if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 5 }).run(); break
      case 'h6': if (isEditorUsable(editor)) editor.chain().focus().toggleHeading({ level: 6 }).run(); break
      case 'paragraph': if (isEditorUsable(editor)) editor.chain().focus().setParagraph().run(); break
      case 'blockquote': if (isEditorUsable(editor)) editor.chain().focus().toggleBlockquote().run(); break
      case 'codeblock': if (isEditorUsable(editor)) editor.chain().focus().toggleCodeBlock().run(); break
      case 'bullet_list': if (isEditorUsable(editor)) editor.chain().focus().toggleBulletList().run(); break
      case 'ordered_list': if (isEditorUsable(editor)) editor.chain().focus().toggleOrderedList().run(); break
      case 'task_list': if (isEditorUsable(editor)) editor.chain().focus().toggleTaskList().run(); break
      case 'hr': insertHorizontalRule(); break
      case 'table': insertTable(); break
      case 'math': insertMath(); break
      case 'bold': if (isEditorUsable(editor)) editor.chain().focus().toggleBold().run(); break
      case 'italic': if (isEditorUsable(editor)) editor.chain().focus().toggleItalic().run(); break
      case 'underline': if (isEditorUsable(editor)) editor.chain().focus().toggleUnderline().run(); break
      case 'strike': if (isEditorUsable(editor)) editor.chain().focus().toggleStrike().run(); break
      case 'code': insertInlineCode(); break
      case 'highlight': toggleHighlight(); break
      case 'superscript': toggleSuperscript(); break
      case 'subscript': toggleSubscript(); break
      case 'link': addLink(); break
      case 'image': insertImageDialog(); break
      case 'emoji': setEmojiPicker((v) => !v); break
      case 'focus': setFocusMode((v) => !v); break
      case 'typewriter': setTypewriterMode((v) => !v); break
      case 'source': toggleSourceMode(); break
      case 'sidebar': setSidebar((v) => !v); break
      case 'outline': setSidebarTab('outline'); setSidebar(true); break
      case 'files': setSidebarTab('files'); setSidebar(true); break
      case 'workspace': setSidebarTab('workspace'); setSidebar(true); break
      case 'zoom_in': setZoom((z) => Math.min(+(z + 0.1).toFixed(1), 2)); break
      case 'zoom_out': setZoom((z) => Math.max(+(z - 0.1).toFixed(1), 0.5)); break
      case 'zoom_reset': setZoom(1); break
      case 'help': setMessage('Markora - 宁静的本地优先 Markdown 编辑器'); break
      case 'about': setMessage('Markora - 宁静的本地优先 Markdown 编辑器'); break
      default:
        if (id.startsWith('theme:')) applyTheme(id.slice(6))
    }
  }

  useEffect(() => {
    if (!isDesktop()) return
    let disposed = false
    let stopMenu: (() => void) | undefined
    let stopToast: (() => void) | undefined
    void onMenuAction((id) => menuHandlerRef.current(id)).then((unlisten) => {
      if (disposed) unlisten()
      else stopMenu = unlisten
    })
    void onToast((message) => setMessage(message)).then((unlisten) => {
      if (disposed) unlisten()
      else stopToast = unlisten
    })
    return () => {
      disposed = true
      stopMenu?.()
      stopToast?.()
    }
  }, [])

  useEffect(() => {
    if (!isDesktop()) return
    void syncThemeMenu(theme)
  }, [theme])

  useEffect(() => {
    if (!isDesktop() || !active?.filePath) return
    const path = active.filePath
    let disposed = false
    let checking = false
    let reportedReadFailure = false
    async function checkDisk() {
      if (checking) return
      checking = true
      try {
        const diskMarkdown = await readExternalDocument(path)
        if (disposed) return
        reportedReadFailure = false
        const note = notesRef.current.find((candidate) => normalizeDocPath(candidate.filePath) === normalizeDocPath(path))
        if (!note) return
        const change = classifyExternalChange(note, diskMarkdown)
        if (change === 'reload') {
          // 已经由用户明确选择“保留本地内容”的，不再反复弹窗打断
          if (externalConflictsRef.current.has(path)) return
          if (externalPromptRef.current?.path === path) return
          externalPromptRef.current = { path, diskMarkdown }
          setExternalPrompt({ path, diskMarkdown })
          return
        } else if (change === 'conflict') {
          setExternalConflicts((current) => current.has(path) ? current : new Set(current).add(path))
        } else {
          setExternalConflicts((current) => {
            if (!current.has(path)) return current
            const updated = new Set(current)
            updated.delete(path)
            return updated
          })
        }
      } catch {
        if (disposed) return
        setExternalConflicts((current) => current.has(path) ? current : new Set(current).add(path))
        if (!reportedReadFailure) {
          reportedReadFailure = true
          setMessage('文件已被移动、删除或暂时无法读取；保存前将再次确认')
        }
      } finally {
        checking = false
      }
    }
    const timer = window.setInterval(() => void checkDisk(), 2500)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [active?.filePath])

  if (!active) return null

  const words = getWordCount(active.markdown)
  const readingMinutes = getReadingMinutes(words)
  const externalConflict = Boolean(active.filePath && externalConflicts.has(active.filePath))
  const saveLabel = externalConflict ? '磁盘与本地均有修改' : fileDirty ? '有未保存修改' : active.filePath ? '文件已保存' : saved ? '已存入文稿库' : '正在保存…'

  return (
    <div className={`app ${focusMode ? 'is-focus' : ''} ${desktop ? 'is-desktop' : ''}`}>
      <header className="titlebar" data-tauri-drag-region onMouseDown={handleTitlebarDrag}>
        <div className="traffic-lights" aria-hidden="true" data-tauri-drag-region><i /><i /><i /></div>
        <div className="document-title" data-tauri-drag-region>
          {editingTitle && !active.filePath ? (
            <input
              value={active.title}
              onChange={(event) => updateActive({ title: event.target.value })}
              onBlur={() => setEditingTitle(false)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur()
              }}
              title="文稿标题"
              aria-label="文稿标题"
              autoFocus
            />
          ) : (
            <div className="document-title-line" data-tauri-drag-region>
              <strong data-tauri-drag-region title={active.filePath ?? active.title}>{active.title || '未命名文稿'}</strong>
              {!active.filePath && <button className="rename-document" title="重命名文稿" onClick={() => setEditingTitle(true)}><Pencil /></button>}
            </div>
          )}
          <span data-tauri-drag-region>{saveLabel}</span>
        </div>
        <div className="window-actions" data-tauri-drag-region>
          <button title="专注模式" onClick={() => setFocusMode((value) => !value)} className={focusMode ? 'active' : ''}><Focus /></button>
          <button title="主题" onClick={() => {
            const themes = ['auto', 'github', 'newsprint', 'night', 'pixyll']
            const idx = themes.indexOf(theme)
            applyTheme(themes[(idx + 1) % themes.length])
            setMessage(`主题：${themes[(idx + 1) % themes.length]}`)
         }}><Palette /></button>
          <div className="more-wrap">
            <button title="更多" onClick={() => setMoreMenu((v) => !v)} className={moreMenu ? 'active' : ''}><MoreHorizontal /></button>
            {moreMenu && (
              <div className="more-menu" onClick={(e) => e.stopPropagation()}>
                <button onClick={() => { setSettingsOpen(true); setMoreMenu(false) }}><Settings />偏好设置…</button>
                <button onClick={() => {
                  const themes = ['auto', 'github', 'newsprint', 'night', 'pixyll']
                  const idx = themes.indexOf(theme)
                  applyTheme(themes[(idx + 1) % themes.length])
                  setMessage(`主题：${themes[(idx + 1) % themes.length]}`)
                  setMoreMenu(false)
                }}><Palette />切换主题</button>
                <button onClick={() => { setFocusMode((v) => !v); setMoreMenu(false) }}><Focus />{focusMode ? '退出专注' : '专注模式'}</button>
                <button onClick={() => { setTypewriterMode((v) => !v); setMoreMenu(false) }}><TextCursorInput />打字机模式</button>
                <button onClick={() => { toggleSourceMode(); setMoreMenu(false) }}>{sourceMode ? <Eye /> : <Braces />}{sourceMode ? '退出源码' : '源码模式'}</button>
                <div className="more-separator" />
                <button onClick={() => void openDocument()}><FolderOpen />打开文件</button>
                <button onClick={() => void saveDocument()}><Save />保存</button>
                <button onClick={() => void exportHtml()}><Braces />导出 HTML</button>
                <button onClick={() => void exportPdf()}><Printer />导出 PDF</button>
                <button onClick={() => { void copyRichText(); setMoreMenu(false) }}><Copy />复制为富文本（公众号）</button>
                <button onClick={() => void openHistoryPanel()}><History />历史快照…</button>
                <div className="more-separator" />
                <button onClick={() => { setMessage('Markora — 宁静的本地优先 Markdown 编辑器'); setMoreMenu(false) }}><Info />关于 Markora</button>
              </div>
            )}
          </div>
         </div>
        </header>

      <aside className={`sidebar ${sidebar ? '' : 'closed'}`}>
        <div className="sidebar-top">
          <div className="sidebar-tabs">
            <button className={sidebarTab === 'files' ? 'active' : ''} onClick={() => setSidebarTab('files')}><Files />文稿</button>
            <button className={sidebarTab === 'workspace' ? 'active' : ''} onClick={() => workspace ? setSidebarTab('workspace') : void chooseWorkspace()}><FolderTree />文件夹</button>
            <button className={sidebarTab === 'outline' ? 'active' : ''} onClick={() => setSidebarTab('outline')}><ListTree />大纲</button>
          </div>
          <button title="新建文稿" onClick={addNote}><FilePlus2 /></button>
        </div>
        <label className="search"><Search /><input ref={sidebarSearchRef} value={search} onChange={(event) => setSearch(event.target.value)} placeholder={sidebarTab === 'files' ? '搜索文稿' : sidebarTab === 'workspace' ? (workspaceSearchMode === 'content' ? '全文搜索工作区 (Ctrl+Shift+F)' : '搜索工作区文件名') : '筛选标题'} />{search && <button onClick={() => setSearch('')}><X /></button>}</label>
        {sidebarTab === 'files' ? <div className="note-list">
          {filteredNotes.map((note) => (
            <article key={note.id} className={note.id === active.id ? 'selected' : ''} onClick={() => { currentMarkdown(); setActiveId(note.id) }}>
              <div className="note-heading"><strong>{note.title || '未命名文稿'}</strong><span>{displayDate(note.updatedAt)}</span></div>
              <p>{note.markdown.replace(/[#>*_`~\-[\]()!]/g, '').replace(/\s+/g, ' ').slice(0, 72) || '空文稿'}</p>
              <button title="删除" onClick={(event) => { event.stopPropagation(); removeNote(note.id) }}><Trash2 /></button>
            </article>
          ))}
        </div> : sidebarTab === 'workspace' ? <div className="workspace-files">
          <div className="workspace-heading">
            <strong>{workspace?.name ?? '未打开文件夹'}</strong>
            <div className="workspace-actions">
              <div className="workspace-mode-toggle" role="group" aria-label="工作区搜索模式">
                <button className={workspaceSearchMode === 'filename' ? 'active' : ''} onClick={() => setWorkspaceSearchMode('filename')} title="按文件名过滤">文件名</button>
                <button className={workspaceSearchMode === 'content' ? 'active' : ''} onClick={() => setWorkspaceSearchMode('content')} title="全文搜索 (Ctrl+Shift+F)">全文</button>
              </div>
              {workspaceSearchMode === 'content' && (
                <button className={workspaceCaseSensitive ? 'active' : ''} title="区分大小写" onClick={() => setWorkspaceCaseSensitive((v) => !v)}>Aa</button>
              )}
              <button title="刷新工作区" onClick={() => void refreshWorkspace()}><RefreshCw /></button>
            </div>
          </div>
          {workspaceSearchMode === 'content' ? (
            !workspace ? (
              <p>选择一个文件夹作为工作区</p>
            ) : !search.trim() ? (
              <p>输入关键词在工作区内全文搜索（Ctrl+Shift+F）</p>
            ) : workspaceSearching ? (
              <p>正在搜索工作区…</p>
            ) : workspaceResults.length ? (
              <>
                {workspaceResults.map((match, idx) => (
                  <button
                    key={`${match.path}:${match.line}:${match.column}:${idx}`}
                    className={`workspace-search-hit ${active.filePath === match.path ? 'selected' : ''}`}
                    onClick={() => void openWorkspaceSearchMatch(match)}
                  >
                    <FileText />
                    <span>
                      <strong>{match.title} <small>L{match.line}</small></strong>
                      <small className="hit-path">{match.relativePath}</small>
                      <small className="hit-preview">{match.preview}</small>
                    </span>
                  </button>
                ))}
                {workspaceSearchTruncated && <p className="workspace-search-note">仅显示前 {workspaceResults.length} 条匹配结果</p>}
              </>
            ) : (
              <p>工作区内未找到匹配内容</p>
            )
          ) : (
            flattenedTree.length ? flattenedTree.map(({ node, depth }) => {
              if (node.file) {
                return <button key={node.file.path} className={active.filePath === node.file.path ? 'selected' : ''} style={{ paddingLeft: `${12 + depth * 16}px` }} onClick={() => void openWorkspaceFile(node.file!.path)}>
                  <FileText /><span><strong>{node.file.title}</strong></span>
                </button>
              } else {
                return <div key={`dir-${node.name}-${depth}`} className="workspace-folder" style={{ paddingLeft: `${12 + depth * 16}px` }}>
                  <FolderTree /><strong>{node.name}</strong>
                </div>
              }
            }) : <p>{workspace ? '没有匹配的 Markdown 文稿' : '选择一个文件夹作为工作区'}</p>
          )}
        </div> : <div className="outline-list">
          {outline.length ? outline.map((item) => (
            <button key={`${item.index}-${item.text}`} className={item.index === activeOutlineIndex ? 'active' : ''} style={{ paddingLeft: `${12 + (item.level - 1) * 14}px` }} onClick={() => jumpToHeading(item.index)}>
              <span>{item.text}</span><small>H{item.level}</small>
            </button>
          )) : <p>当前文稿没有标题</p>}
        </div>}
        <div className="sidebar-footer">
          <button onClick={() => void chooseWorkspace()}><FolderTree />文件夹</button>
          <button onClick={() => void openDocument()}><Import />打开</button>
          <button onClick={() => void saveDocument()}><Save />保存</button>
          <input ref={fileInputRef} type="file" accept=".md,.markdown,text/markdown,text/plain" onChange={importNote} hidden />
          <input ref={imageInputRef} type="file" accept="image/*" onChange={insertImageFromFile} hidden />
        </div>
      </aside>

      <main className="workspace">
        <nav className="toolbar">
          <button title={sidebar ? '收起侧栏' : '展开侧栏'} onClick={() => setSidebar((value) => !value)}>{sidebar ? <PanelLeftClose /> : <PanelLeftOpen />}</button>
          <div className="separator" />
          <button disabled={sourceMode} title="撤销" onClick={() => format('undo')}><Undo2 /></button>
          <button disabled={sourceMode} title="重做" onClick={() => format('redo')}><Redo2 /></button>
          <div className="separator" />
          <button disabled={sourceMode} title="一级标题" onClick={() => format('formatBlock', 'h1')}><Heading1 /></button>
          <button disabled={sourceMode} title="二级标题" onClick={() => format('formatBlock', 'h2')}><Heading2 /></button>
          <button disabled={sourceMode} title="三级标题" onClick={() => format('formatBlock', 'h3')}><Heading3 /></button>
          <button disabled={sourceMode} title="加粗" onClick={() => format('bold')}><Bold /></button>
          <button disabled={sourceMode} title="斜体" onClick={() => format('italic')}><Italic /></button>
          <button disabled={sourceMode} title="下划线 ⌘U" onClick={() => { if (isEditorUsable(editor)) editor.chain().focus().toggleUnderline().run() }}><Underline /></button>
          <button disabled={sourceMode} title="删除线" onClick={() => format('strikeThrough')}><Strikethrough /></button>
          <button disabled={sourceMode} title="高亮" onClick={toggleHighlight}><Highlighter /></button>
          <button disabled={sourceMode} title="下标" onClick={toggleSubscript}><Subscript /></button>
          <button disabled={sourceMode} title="上标" onClick={toggleSuperscript}><Superscript /></button>
          <button disabled={sourceMode} title="行内代码" onClick={insertInlineCode}><Code /></button>
          <button disabled={sourceMode} title="链接" onClick={addLink}><Link /></button>
          <div className="separator optional" />
          <button disabled={sourceMode} className="optional" title="无序列表" onClick={() => format('insertUnorderedList')}><List /></button>
          <button disabled={sourceMode} className="optional" title="有序列表" onClick={() => format('insertOrderedList')}><ListOrdered /></button>
          <button disabled={sourceMode} className="optional" title="引用" onClick={() => format('formatBlock', 'blockquote')}><Quote /></button>
          <button disabled={sourceMode} className="optional" title="代码块" onClick={() => format('formatBlock', 'pre')}><Code2 /></button>
          <button disabled={sourceMode} className="optional" title="表格" onClick={insertTable}><Table2 /></button>
          <button disabled={sourceMode} className="optional" title="分隔线" onClick={insertHorizontalRule}><Minus /></button>
          <button disabled={sourceMode} className="optional" title="数学公式" onClick={insertMath}><Sigma /></button>
          <button disabled={sourceMode} className={`optional ${emojiPicker ? 'active' : ''}`} title="表情" onClick={() => setEmojiPicker((v) => !v)}><Smile /></button>
          <span className="toolbar-spacer" />
          <button title="切换 Markdown 源码" onClick={toggleSourceMode} className={sourceMode ? 'active' : ''}>{sourceMode ? <Eye /> : <Braces />}</button>
          <button title="打开 Markdown 文件" onClick={() => void openDocument()}><FolderOpen /></button>
          <button title="保存 Markdown 文件" onClick={() => void saveDocument()} className={fileDirty || externalConflict ? 'save-dirty' : ''}><Save /></button>
          <button title="导出 HTML" onClick={() => void exportHtml()}><Braces /></button>
          <button title="导出 PDF" onClick={() => void exportPdf()}><Printer /></button>
        </nav>

        <section ref={paperWrapRef} className="paper-wrap">
          <div className="paper">
            {sourceMode ? (
              <textarea
                ref={sourceEditorRef}
                className="source-editor"
                value={active.markdown}
                onChange={(event) => updateActive({ markdown: event.target.value })}
                onSelect={(event) => {
                  const el = event.currentTarget
                  if (el.selectionStart !== el.selectionEnd) {
                    setSelectedWords(getWordCount(el.value.slice(el.selectionStart, el.selectionEnd)))
                  } else {
                    setSelectedWords(0)
                  }
                }}
                spellCheck={false}
              />
            ) : (
              <div onContextMenu={handleContextMenu} onPaste={pasteImage} onDrop={handleDrop}>
                <EditorContent editor={editor} />
              </div>
            )}
          </div>
        </section>

        <footer className="statusbar">
          <div className="status-modes">
            <button onClick={() => setFocusMode((value) => !value)} className={focusMode ? 'active' : ''}><Focus />{focusMode ? '退出专注' : '专注模式'}</button>
            <button onClick={() => setTypewriterMode((value) => !value)} className={typewriterMode ? 'active' : ''}><TextCursorInput />打字机</button>
          </div>
          {active.filePath && <button className="file-path" title={active.filePath} onClick={() => void revealNativeDocument(active.filePath!)}>{active.filePath}</button>}
          <span>{selectedWords > 0 ? `已选 ${selectedWords} 字 / 共 ${words} 字` : `${words} 字`}</span><i />
          <span>{active.markdown.length} 字符</span><i />
          <span>{readingMinutes > 0 ? `预计阅读 ${readingMinutes} 分钟` : '预计阅读 < 1 分钟'}</span><i />
          <span>Markdown</span>
          {zoom !== 1 && <><i /><span>{Math.round(zoom * 100)}%</span></>}
        </footer>
      </main>
      {findReplace.visible && (
        <div className="find-replace">
          <div className="find-row">
            <input
              ref={findInputRef}
              type="text"
              placeholder="查找"
              value={findReplace.query}
              onChange={(e) => setFindReplace((p) => ({ ...p, query: e.target.value }))}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); findInDocument(e.shiftKey ? -1 : 1) } }}
              autoFocus
            />
            <button title="查找上一个 (Shift+Enter)" onClick={() => findInDocument(-1)}>上一个</button>
            <button title="查找下一个 (Enter)" onClick={() => findInDocument(1)}>下一个</button>
            {findProgress && (
              <span className="find-progress">{`${findProgress.index} / ${findProgress.total}`}</span>
            )}
            <button title="关闭" onClick={closeFindBar}><X /></button>
          </div>
          <div className="replace-row">
            <input
              type="text"
              placeholder="替换"
              value={findReplace.replacement}
              onChange={(e) => setFindReplace((p) => ({ ...p, replacement: e.target.value }))}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); replaceInDocument() } }}
            />
            <button title="替换" onClick={replaceInDocument}>替换</button>
            <button title="全部替换" onClick={replaceAllInDocument}>全部</button>
            <label><input type="checkbox" checked={findReplace.caseSensitive} onChange={(e) => setFindReplace((p) => ({ ...p, caseSensitive: e.target.checked }))} />区分大小写</label>
          </div>
        </div>
      )}
      {contextMenu && isEditorUsable(editor) && (
        <div className="context-menu" style={{ left: contextMenu.x, top: contextMenu.y }} onClick={closeContextMenu}>
          <button onClick={() => { editor?.chain().focus().undo().run() }} disabled={!editor?.can().undo()}>撤销</button>
          <button onClick={() => { editor?.chain().focus().redo().run() }} disabled={!editor?.can().redo()}>重做</button>
          <div className="context-separator" />
          <button onClick={() => { document.execCommand('cut') }} disabled={editor?.state.selection.empty}>剪切</button>
          <button onClick={() => { document.execCommand('copy') }} disabled={editor?.state.selection.empty}>复制</button>
          <button onClick={() => { document.execCommand('paste') }}>粘贴</button>
          <div className="context-separator" />
          <button onClick={() => { editor?.chain().focus().toggleBold().run() }} className={editor?.isActive('bold') ? 'active' : ''}>加粗</button>
          <button onClick={() => { editor?.chain().focus().toggleItalic().run() }} className={editor?.isActive('italic') ? 'active' : ''}>斜体</button>
          <button onClick={() => { editor?.chain().focus().toggleUnderline().run() }} className={editor?.isActive('underline') ? 'active' : ''}>下划线</button>
          <button onClick={() => { editor?.chain().focus().toggleStrike().run() }} className={editor?.isActive('strike') ? 'active' : ''}>删除线</button>
          <button onClick={() => { editor?.chain().focus().toggleHighlight().run() }} className={editor?.isActive('highlight') ? 'active' : ''}>高亮</button>
          <button onClick={() => { editor?.chain().focus().toggleCode().run() }} className={editor?.isActive('code') ? 'active' : ''}>行内代码</button>
          <div className="context-separator" />
          <button onClick={addLink}>插入链接</button>
          <button onClick={insertTable}>插入表格</button>
          <button onClick={insertHorizontalRule}>插入分隔线</button>
        </div>
      )}
      {emojiPicker && (
        <div className="emoji-picker" onClick={(e) => e.stopPropagation()}>
          {EMOJIS.map((emoji) => (
            <button key={emoji} onClick={() => insertEmoji(emoji)}>{emoji}</button>
          ))}
        </div>
      )}
      {message && <button className="toast" onClick={() => setMessage('')}>{message}</button>}
      {quickOpen && (
        <div className="quick-open-overlay" onClick={() => setQuickOpen(false)}>
          <div className="quick-open" onClick={(e) => e.stopPropagation()}>
            <input
              type="text"
              placeholder="快速打开…"
              value={quickOpenQuery}
              onChange={(e) => setQuickOpenQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') { setQuickOpen(false); return }
                if (e.key === 'ArrowDown') { e.preventDefault(); setQuickOpenIndex((i) => Math.min(i + 1, quickOpenItems.length - 1)); return }
                if (e.key === 'ArrowUp') { e.preventDefault(); setQuickOpenIndex((i) => Math.max(i - 1, 0)); return }
                if (e.key === 'Enter' && quickOpenItems.length > 0) {
                  const item = quickOpenItems[quickOpenIndex] ?? quickOpenItems[0]
                  if (item.type === 'note') setActiveId(item.id)
                  else if (item.path) void openWorkspaceFile(item.path)
                  setQuickOpen(false)
                }
              }}
              autoFocus
            />
            {quickOpenItems.length > 0 ? (
              <ul>
                {quickOpenItems.map((item, idx) => (
                  <li key={item.id} className={idx === quickOpenIndex ? 'selected' : ''} onMouseEnter={() => setQuickOpenIndex(idx)} onClick={() => {
                    if (item.type === 'note') setActiveId(item.id)
                    else if (item.path) void openWorkspaceFile(item.path)
                    setQuickOpen(false)
                  }}>
                    {item.type === 'note' ? <FileText /> : <FolderTree />}
                    <span>{item.title || '未命名文稿'}</span>
                    <small>{item.type === 'note' ? '文稿库' : '工作区'}</small>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="quick-open-empty">没有匹配的文稿</p>
            )}
          </div>
        </div>
      )}
      {historyOpen && (
        <div className="modal-backdrop" onClick={() => setHistoryOpen(false)}>
          <div className="modal history-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>历史快照时间轴</h2>
              <button onClick={() => setHistoryOpen(false)}><X /></button>
            </div>
            <div className="modal-body history-body">
              {historyLoading ? (
                <p className="history-empty">正在加载历史快照…</p>
              ) : historySnapshots.length === 0 ? (
                <p className="history-empty">暂无历史快照（每次修改并保存文件时自动保留上一版本）</p>
              ) : (
                <div className="history-layout">
                  <div className="history-list">
                    {historySnapshots.map((snap) => (
                      <button
                        key={snap.id}
                        className={selectedSnapshot?.id === snap.id ? 'active' : ''}
                        onClick={() => void selectHistorySnapshot(snap.id)}
                      >
                        <strong>{new Date(snap.ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</strong>
                        <small>{snap.chars} 字符 · {snap.preview || '空行'}</small>
                      </button>
                    ))}
                  </div>
                  <div className="history-diff">
                    {selectedSnapshot ? (
                      <>
                        <div className="history-diff-header">
                          <span>快照对比（绿：当前新增 / 红：快照旧内容）</span>
                          <button className="primary" onClick={restoreHistorySnapshot}>恢复此快照</button>
                        </div>
                        <div className="history-diff-lines">
                          {computeLineDiff(selectedSnapshot.contents, currentMarkdown()).map((line, index) => (
                            <div key={index} className={`diff-line ${line.type}`}>
                              <span>{line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}</span>
                              <code>{line.text || ' '}</code>
                            </div>
                          ))}
                        </div>
                      </>
                    ) : (
                      <p className="history-empty">选择左侧快照查看差异</p>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {settingsOpen && (
        <div className="settings-overlay" onClick={() => setSettingsOpen(false)}>
          <div className="settings-panel" onClick={(e) => e.stopPropagation()}>
            <div className="settings-header">
              <h2>偏好设置</h2>
              <button title="关闭" onClick={() => setSettingsOpen(false)}><X /></button>
            </div>
            <div className="settings-body">
              <section className="settings-group">
                <label className="settings-label">字体</label>
                <div className="settings-fonts">
                  <button className={fontFamily === 'serif' ? 'selected' : ''} onClick={() => setFontFamily('serif')} style={{ fontFamily: FONT_FAMILIES.serif }}>衬线</button>
                  <button className={fontFamily === 'sans' ? 'selected' : ''} onClick={() => setFontFamily('sans')} style={{ fontFamily: FONT_FAMILIES.sans }}>无衬线</button>
                  <button className={fontFamily === 'mono' ? 'selected' : ''} onClick={() => setFontFamily('mono')} style={{ fontFamily: FONT_FAMILIES.mono }}>等宽</button>
                </div>
              </section>
              <section className="settings-group">
                <label className="settings-label">字号 <span>{fontSize}px</span></label>
                <div className="settings-stepper">
                  <button onClick={() => setFontSize((s) => Math.max(12, s - 1))}>－</button>
                  <input type="range" min={12} max={26} value={fontSize} onChange={(e) => setFontSize(parseInt(e.target.value, 10))} />
                  <button onClick={() => setFontSize((s) => Math.min(26, s + 1))}>＋</button>
                </div>
              </section>
              <section className="settings-group">
                <label className="settings-label">行距 <span>{lineHeight.toFixed(2)}</span></label>
                <div className="settings-stepper">
                  <button onClick={() => setLineHeight((l) => Math.round(Math.max(1.2, l - 0.05) * 100) / 100)}>－</button>
                  <input type="range" min={1.2} max={2.4} step={0.05} value={lineHeight} onChange={(e) => setLineHeight(parseFloat(e.target.value))} />
                  <button onClick={() => setLineHeight((l) => Math.round(Math.min(2.4, l + 0.05) * 100) / 100)}>＋</button>
                </div>
              </section>
              <section className="settings-group">
                <label className="settings-label">字间距 <span>{letterSpacing ? `${letterSpacing.toFixed(1)}px` : '默认'}</span></label>
                <div className="settings-stepper">
                  <button onClick={() => setLetterSpacing((s) => Math.round(Math.max(0, s - 0.1) * 10) / 10)}>－</button>
                  <input type="range" min={0} max={3} step={0.1} value={letterSpacing} onChange={(e) => setLetterSpacing(parseFloat(e.target.value))} />
                  <button onClick={() => setLetterSpacing((s) => Math.round(Math.min(3, s + 0.1) * 10) / 10)}>＋</button>
                </div>
              </section>
              <section className="settings-group">
                <label className="settings-label">整体缩放 <span>{Math.round(zoom * 100)}%</span></label>
                <div className="settings-stepper">
                  <button onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.1).toFixed(1)))}>－</button>
                  <input type="range" min={0.5} max={2} step={0.1} value={zoom} onChange={(e) => setZoom(parseFloat(e.target.value))} />
                  <button onClick={() => setZoom((z) => Math.min(2, +(z + 0.1).toFixed(1)))}>＋</button>
                  <button className="reset" onClick={() => setZoom(1)}>重置</button>
                </div>
              </section>
              <section className="settings-group">
                <label className="settings-label">主题</label>
                <div className="settings-themes">
                  {[
                    { id: 'auto', name: '自动' },
                    { id: 'github', name: 'GitHub' },
                    { id: 'newsprint', name: '新闻纸' },
                    { id: 'night', name: '夜间' },
                    { id: 'pixyll', name: 'Pixyll' },
                  ].map((t) => (
                    <button key={t.id} className={theme === t.id ? 'selected' : ''} onClick={() => applyTheme(t.id)}>{t.name}</button>
                  ))}
                </div>
              </section>
            </div>
            <div className="settings-footer">
              <button className="reset" onClick={() => { setFontFamily('serif'); setFontSize(16); setLineHeight(1.85); setLetterSpacing(0); setZoom(1) }}>恢复默认</button>
              <button className="primary" onClick={() => setSettingsOpen(false)}>完成</button>
            </div>
          </div>
        </div>
      )}
      {closeConfirmationOpen && (
        <div className="settings-overlay close-confirmation-overlay" onClick={() => setCloseConfirmationOpen(false)}>
          <div className="close-confirmation" role="dialog" aria-modal="true" aria-labelledby="close-confirmation-title" onClick={(event) => event.stopPropagation()}>
            <h2 id="close-confirmation-title">有未保存的修改</h2>
            <p>仍有文件尚未写入磁盘。直接退出会丢失这些修改。</p>
            <div className="close-confirmation-actions">
              <button onClick={() => setCloseConfirmationOpen(false)}>取消</button>
              <button className="danger" onClick={() => void quitNativeApp()}>退出 Markora</button>
            </div>
          </div>
        </div>
      )}
      {externalPrompt && (
        <div className="settings-overlay close-confirmation-overlay" onClick={closeExternalPrompt}>
          <div className="close-confirmation external-conflict-dialog" role="dialog" aria-modal="true" aria-labelledby="external-conflict-title" onClick={(event) => event.stopPropagation()}>
            <h2 id="external-conflict-title">文件已被外部修改</h2>
            <p>
              「{titleFromPath(externalPrompt.path)}」在磁盘上发生了变化。请选择如何处理，点“保留本地内容”不会写入磁盘。
            </p>
            <div className="close-confirmation-actions external-conflict-actions">
              <button onClick={() => void resolveExternalPrompt('keep')}>保留本地内容</button>
              <button onClick={() => void resolveExternalPrompt('reload')}>重新加载磁盘版本</button>
              <button className="danger" onClick={() => void resolveExternalPrompt('overwrite')}>用本地覆盖磁盘</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default function AppWithBoundary() {
  return <ErrorBoundary><App /></ErrorBoundary>
}

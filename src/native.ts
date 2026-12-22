import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'

export interface OpenedDocument {
  path: string
  title: string
  contents: string
}

export interface WorkspaceFile {
  path: string
  relativePath: string
  title: string
}

export interface Workspace {
  root: string
  name: string
  files: WorkspaceFile[]
}

export interface WorkspaceSearchMatch {
  path: string
  relativePath: string
  title: string
  line: number
  column: number
  preview: string
}

export interface WorkspaceSearchResult {
  ok: boolean
  matches: WorkspaceSearchMatch[]
  truncated: boolean
  error?: string
}

export interface DraftData {
  content: string
  path: string | null
  ts: number
  /** 磁盘文件比草稿更新时为 true，此时不应拿草稿覆盖磁盘内容 */
  stale?: boolean
}

export function isDesktop(): boolean {
  if (isTauri()) return true
  if (typeof window !== 'undefined') {
    if ((window as any).pywebview !== undefined) return true
    if (window.location.search.includes('mode=desktop')) return true
  }
  return false
}

export function isPyWebView(): boolean {
  return typeof window !== 'undefined' && (window as any).pywebview !== undefined
}

export async function startWindowDrag() {
  if (!isTauri()) return
  try {
    await getCurrentWindow().startDragging()
  } catch (error) {
    console.error('Markora could not start window dragging', error)
  }
}

export async function quitNativeApp() {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.quit) {
    await pywebview.api.quit()
    return
  }
  if (!isTauri()) return
  await getCurrentWindow().destroy()
}

export async function saveNativeDraft(draft: DraftData): Promise<boolean> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.save_draft) {
    try {
      return Boolean(await pywebview.api.save_draft(draft))
    } catch (e) {
      console.error('save_draft failed', e)
    }
  }
  return false
}

export async function loadNativeDraft(): Promise<DraftData | null> {
  await whenPyWebViewReady()
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.load_draft) {
    try {
      const data = await pywebview.api.load_draft()
      if (data && typeof data === 'object' && typeof data.content === 'string') {
        return {
          content: data.content,
          path: typeof data.path === 'string' ? data.path : null,
          ts: typeof data.ts === 'number' ? data.ts : Date.now(),
          stale: data.stale === true,
        }
      }
    } catch (e) {
      console.error('load_draft failed', e)
    }
  }
  return null
}

export async function clearNativeDraft(): Promise<boolean> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.clear_draft) {
    try {
      return Boolean(await pywebview.api.clear_draft())
    } catch (e) {
      console.error('clear_draft failed', e)
    }
  }
  return false
}

export interface OpenResult {
  ok: boolean
  document?: OpenedDocument
  cancelled?: boolean
  error?: string
}

export interface SaveResult {
  ok: boolean
  path?: string
  cancelled?: boolean
  error?: string
}

const IS_WINDOWS = typeof navigator !== 'undefined' && /^win/i.test(navigator.platform ?? '')

/** Canonical form for comparing the same file written two different ways. */
export function normalizeDocPath(path: string | null | undefined): string {
  if (!path) return ''
  const unified = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  return IS_WINDOWS ? unified.toLowerCase() : unified
}

export async function markFrontendReady(): Promise<void> {
  if (!isDesktop() || isTauri()) return
  const api = (window as any).pywebview?.api
  if (api && typeof api.mark_frontend_ready === 'function') {
    try {
      await api.mark_frontend_ready()
    } catch (e) {
      console.error('mark_frontend_ready failed', e)
    }
  }
}

export async function openNativeDocument(): Promise<OpenResult> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.open_markdown) {
    const result = await pywebview.api.open_markdown()
    if (result && typeof result === 'object' && 'ok' in result) {
      return {
        ok: Boolean(result.ok),
        document: result.document ?? undefined,
        cancelled: Boolean(result.cancelled),
        error: result.error ?? undefined,
      }
    }
    // 兼容旧版后端：直接返回文档对象或 null
    return result ? { ok: true, document: result as OpenedDocument } : { ok: false, cancelled: true }
  }
  if (isTauri()) {
    const document = await invoke<OpenedDocument | null>('open_markdown')
    return document ? { ok: true, document } : { ok: false, cancelled: true }
  }
  return { ok: false, cancelled: true }
}

export async function saveNativeDocument(
  path: string | undefined,
  suggestedName: string,
  contents: string,
  expectedContents?: string,
  force = false,
): Promise<SaveResult> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.save_markdown) {
    const result = await pywebview.api.save_markdown(
      path ?? null,
      suggestedName,
      contents,
      expectedContents ?? null,
      force,
    )
    if (result && typeof result === 'object' && 'ok' in result) {
      return {
        ok: Boolean(result.ok),
        path: result.path ?? undefined,
        cancelled: Boolean(result.cancelled),
        error: result.error ?? undefined,
      }
    }
    // 兼容旧版后端：返回路径字符串或 null
    return result ? { ok: true, path: String(result) } : { ok: false, cancelled: true }
  }
  if (isTauri()) {
    const saved = await invoke<string | null>('save_markdown', {
      path: path ?? null,
      suggestedName,
      contents,
      expectedContents: expectedContents ?? null,
      force,
    })
    return saved ? { ok: true, path: saved } : { ok: false, cancelled: true }
  }
  return { ok: false, error: '当前环境不支持保存文件' }
}

export async function revealNativeDocument(path: string) {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.reveal_in_folder) {
    await pywebview.api.reveal_in_folder(path)
    return
  }
  if (!isTauri()) return
  return invoke<void>('reveal_in_folder', { path })
}

export async function exportHtmlFile(suggestedName: string, contents: string): Promise<string | null> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.export_html_file) {
    return await pywebview.api.export_html_file(suggestedName, contents)
  }
  if (isTauri()) {
    return invoke<string | null>('export_html_file', { suggestedName, contents })
  }
  const blob = new Blob([contents], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = (suggestedName.replace(/[\\/:*?"<>|]/g, '-')) + '.html'
  a.click()
  URL.revokeObjectURL(url)
  return suggestedName + '.html'
}

export async function openExportInBrowser(title: string, contents: string): Promise<void> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.open_export_in_browser) {
    await pywebview.api.open_export_in_browser(title, contents)
    return
  }
  if (isTauri()) {
    return invoke<void>('open_export_in_browser', { title, contents })
  }
  const blob = new Blob([contents], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const win = window.open(url, '_blank')
  if (!win) {
    const a = document.createElement('a')
    a.href = url
    a.target = '_blank'
    a.click()
  }
}

function whenPyWebViewReady(timeoutMs = 8000): Promise<boolean> {
  return new Promise((resolve) => {
    // pywebview 是分两步注入的：先写入 window.pywebview（此时 api 只是一个空对象占位），
    // 随后 finish.js 才调用 _createApi 把方法挂到 api 上并派发 pywebviewready。
    // 只判断 api 是否存在，会在占位阶段就误判为“就绪”，从而取不到启动文档。
    const check = () => {
      const api = (window as any).pywebview?.api
      return Boolean(api) && Object.keys(api).length > 0
    }
    if (check()) {
      resolve(true)
      return
    }

    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      window.clearInterval(interval)
      window.clearTimeout(timer)
      resolve(ok)
    }

    const timer = window.setTimeout(() => finish(check()), timeoutMs)

    const interval = window.setInterval(() => {
      if (check()) finish(true)
    }, 30)

    window.addEventListener('pywebviewready', () => {
      if (check()) finish(true)
    }, { once: true })
  })
}

// Memoized so a remount (e.g. React StrictMode double-mount) shares one call:
// the Python-side startup document is consumed on first read.
let startupDocumentsPromise: Promise<OpenedDocument[]> | null = null

export async function takeStartupDocuments(): Promise<OpenedDocument[]> {
  if (isTauri()) {
    return invoke<OpenedDocument[]>('take_pending_documents')
  }
  if (!isDesktop()) {
    return []
  }
  startupDocumentsPromise ??= (async () => {
    await whenPyWebViewReady()
    const w = window as any
    // 即便等到 pywebviewready，极端情况下方法也可能还没挂上；没取到文档时重试是安全的。
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const api = w.pywebview?.api
      if (api && typeof api.take_startup_document === 'function') {
        const doc = await api.take_startup_document()
        if (doc) return [doc]
      }
      if (attempt < 3) await new Promise((r) => window.setTimeout(r, 120))
    }
    return []
  })()
  return startupDocumentsPromise
}

// 外部打开请求在前端就绪前由 Python 端暂存，这里主动取走（消耗型）。
// 首次拉取做 memoize：React StrictMode 双挂载时两次调用共享同一结果，不会丢掉队列。
let pendingDocumentsPromise: Promise<OpenedDocument[]> | null = null

async function fetchPendingDocuments(): Promise<OpenedDocument[]> {
  await whenPyWebViewReady()
  const w = window as any
  const api = w.pywebview?.api
  if (api && typeof api.take_pending_documents === 'function') {
    try {
      const docs = await api.take_pending_documents()
      if (Array.isArray(docs)) return docs.filter((doc) => doc && doc.path)
    } catch (e) {
      console.error('take_pending_documents failed', e)
    }
  }
  return []
}

export async function takePendingDocuments(fresh = false): Promise<OpenedDocument[]> {
  if (isTauri() || !isDesktop()) return []
  if (!fresh && pendingDocumentsPromise) return pendingDocumentsPromise
  const promise = fetchPendingDocuments()
  if (!fresh) pendingDocumentsPromise = promise
  return promise
}

export async function onNativeDocumentOpened(handler: (document: OpenedDocument) => void): Promise<UnlistenFn> {
  if (isDesktop() && !isTauri()) {
    const fn = (doc: OpenedDocument) => {
      if (doc && doc.path) handler(doc)
    }
    ;(window as any).__markoraOpenFile = fn
    return () => {
      if ((window as any).__markoraOpenFile === fn) {
        delete (window as any).__markoraOpenFile
      }
    }
  }
  if (!isTauri()) return () => {}
  return listen<OpenedDocument>('open-document', (event) => handler(event.payload))
}

export async function onNativeCloseRequested(shouldAllowClose: () => boolean): Promise<UnlistenFn> {
  if (!isTauri()) return () => {}
  return getCurrentWindow().onCloseRequested(async (event) => {
    event.preventDefault()
    if (shouldAllowClose()) await quitNativeApp()
  })
}

export async function authorizeNativeImage(documentPath: string, source: string) {
  if (!isTauri()) return source
  return invoke<string>('authorize_local_image', { documentPath, source })
}

export async function openNativeWorkspace(): Promise<Workspace | null> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.open_workspace) {
    return await pywebview.api.open_workspace()
  }
  if (!isTauri()) return null
  return invoke<Workspace | null>('open_workspace')
}

export async function refreshNativeWorkspace(root: string): Promise<Workspace> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.refresh_workspace) {
    return await pywebview.api.refresh_workspace(root)
  }
  if (!isTauri()) return { root, name: '', files: [] }
  return invoke<Workspace>('refresh_workspace', { root })
}

export async function searchNativeWorkspace(
  root: string,
  query: string,
  caseSensitive = false,
  limit = 200,
): Promise<WorkspaceSearchResult> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.search_workspace) {
    const res = await pywebview.api.search_workspace(root, query, caseSensitive, limit)
    if (res && typeof res === 'object') {
      return {
        ok: Boolean(res.ok),
        matches: Array.isArray(res.matches) ? res.matches : [],
        truncated: Boolean(res.truncated),
        error: typeof res.error === 'string' ? res.error : undefined,
      }
    }
  }
  return { ok: false, matches: [], truncated: false, error: '当前环境不支持工作区全文搜索' }
}

export async function readNativeWorkspaceDocument(path: string): Promise<OpenedDocument> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.read_workspace_document) {
    const result = await pywebview.api.read_workspace_document(path)
    if (result && typeof result === 'object' && 'ok' in result) {
      if (!result.ok || !result.document) throw new Error(result.error ?? `Cannot read ${path}`)
      return result.document as OpenedDocument
    }
    if (result) return result as OpenedDocument
    throw new Error(`Cannot read ${path}`)
  }
  if (!isTauri()) throw new Error('Not in desktop environment')
  return invoke<OpenedDocument>('read_workspace_document', { path })
}

export interface SaveImageResult {
  ok: boolean
  relativePath?: string
  path?: string
  error?: string
}

export async function savePastedImage(
  documentPath: string | undefined,
  filenameHint: string,
  base64Data: string,
): Promise<SaveImageResult> {
  if (!documentPath) return { ok: false, error: 'UNSAVED_DOCUMENT' }
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.save_pasted_image) {
    try {
      const result = await pywebview.api.save_pasted_image(documentPath, filenameHint, base64Data)
      if (result && typeof result === 'object') {
        return {
          ok: Boolean(result.ok),
          relativePath: typeof result.relativePath === 'string' ? result.relativePath : undefined,
          path: typeof result.path === 'string' ? result.path : undefined,
          error: typeof result.error === 'string' ? result.error : undefined,
        }
      }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  }
  return { ok: false, error: 'UNSUPPORTED' }
}

export interface SnapshotMeta {
  id: string
  ts: number
  chars: number
  preview: string
}

export interface SnapshotDetail {
  id: string
  ts: number
  chars: number
  contents: string
}

export async function listDocumentSnapshots(documentPath: string): Promise<SnapshotMeta[]> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.list_snapshots) {
    try {
      const res = await pywebview.api.list_snapshots(documentPath)
      if (res && res.ok && Array.isArray(res.snapshots)) return res.snapshots
    } catch (e) {
      console.error('list_snapshots failed', e)
    }
  }
  return []
}

export async function readDocumentSnapshot(documentPath: string, snapshotId: string): Promise<SnapshotDetail | null> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.read_snapshot) {
    try {
      const res = await pywebview.api.read_snapshot(documentPath, snapshotId)
      if (res && res.ok && res.snapshot) return res.snapshot as SnapshotDetail
    } catch (e) {
      console.error('read_snapshot failed', e)
    }
  }
  return null
}

/** URL for the local image proxy, which only serves assets next to an opened document. */
export function localAssetUrl(documentPath: string, source: string): string {
  const params = new URLSearchParams({ doc: documentPath, src: source })
  return `/__markora_asset?${params.toString()}`
}

export async function readExternalDocument(path: string): Promise<string> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.read_markdown_file) {
    const contents = await pywebview.api.read_markdown_file(path)
    if (typeof contents !== 'string') throw new Error(`Cannot read ${path}`)
    return contents
  }
  if (isTauri()) return invoke<string>('read_external_document', { path })
  throw new Error('Not in desktop environment')
}

export async function onMenuAction(handler: (id: string) => void): Promise<UnlistenFn> {
  if (!isTauri()) return () => {}
  return listen<string>('menu', (event) => handler(event.payload))
}

export async function onToast(handler: (message: string) => void): Promise<UnlistenFn> {
  if (!isTauri()) return () => {}
  return listen<string>('toast', (event) => handler(event.payload))
}

export async function syncThemeMenu(theme: string): Promise<void> {
  if (!isTauri()) return
  return invoke<void>('sync_theme_menu', { theme })
}

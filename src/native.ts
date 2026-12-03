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

export interface DraftData {
  content: string
  path: string | null
  ts: number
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

export async function openNativeDocument(): Promise<OpenedDocument | null> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.open_markdown) {
    return await pywebview.api.open_markdown()
  }
  if (isTauri()) {
    return invoke<OpenedDocument | null>('open_markdown')
  }
  return null
}

export async function saveNativeDocument(
  path: string | undefined,
  suggestedName: string,
  contents: string,
  expectedContents?: string,
  force = false,
): Promise<string | null> {
  const pywebview = (window as any).pywebview
  if (pywebview?.api?.save_markdown) {
    return await pywebview.api.save_markdown(path ?? null, suggestedName, contents)
  }
  if (isTauri()) {
    return invoke<string | null>('save_markdown', {
      path: path ?? null,
      suggestedName,
      contents,
      expectedContents: expectedContents ?? null,
      force,
    })
  }
  return null
}

export async function revealNativeDocument(path: string) {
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

// 外部打开请求在前端就绪前由 Python 端暂存，这里主动取走（消耗型，重复调用返回空数组）
export async function takePendingDocuments(): Promise<OpenedDocument[]> {
  if (isTauri()) return []
  if (!isDesktop()) return []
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
  if (!isTauri()) return null
  return invoke<Workspace | null>('open_workspace')
}

export async function refreshNativeWorkspace(root: string): Promise<Workspace> {
  if (!isTauri()) return { root, name: '', files: [] }
  return invoke<Workspace>('refresh_workspace', { root })
}

export async function readNativeWorkspaceDocument(path: string): Promise<OpenedDocument> {
  if (!isTauri()) throw new Error('Not in desktop environment')
  return invoke<OpenedDocument>('read_workspace_document', { path })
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

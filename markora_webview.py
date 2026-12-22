"""Markora desktop wrapper.

Serves the built frontend from an ephemeral localhost port, then opens it in a
native window (Edge/WebView2 via pywebview). Packaged with PyInstaller.
"""

from __future__ import annotations

import atexit
import base64
import hashlib
import json
import mimetypes
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import http.server
import socketserver
import webview

# Theme colour shared by the app chrome and the splash, so window creation
# does not flash white before the page paints.
BG = "#f7f5f2"
INSTANCE_PORT_FILE = os.path.join(tempfile.gettempdir(), "markora_instance.port")
APPDATA_DIR = os.path.join(os.environ.get("APPDATA", os.path.expanduser("~")), "Markora")
os.makedirs(APPDATA_DIR, exist_ok=True)
DRAFT_FILE = os.path.join(APPDATA_DIR, "draft.json")
WEBVIEW_STORAGE_DIR = os.path.join(APPDATA_DIR, "webview")
SNAPSHOT_LIMIT = 15
APP_PORT = 18742


def _snapshots_root() -> str:
    return os.path.join(APPDATA_DIR, "snapshots")


def _snapshot_dir_for(document_path: str) -> str:
    key = hashlib.sha1(normalize_path(document_path).encode("utf-8")).hexdigest()[:16]
    return os.path.join(_snapshots_root(), key)


def _save_snapshot(document_path: str, previous_contents: str) -> None:
    if not document_path or not previous_contents:
        return
    snap_dir = _snapshot_dir_for(document_path)
    os.makedirs(snap_dir, exist_ok=True)
    existing = sorted(
        (name for name in os.listdir(snap_dir) if name.endswith(".json")),
        reverse=True,
    )
    if existing:
        try:
            with open(os.path.join(snap_dir, existing[0]), "r", encoding="utf-8") as f:
                latest = json.load(f)
            if isinstance(latest, dict) and latest.get("contents") == previous_contents:
                return
        except Exception:
            pass

    ts = int(time.time() * 1000)
    # 保证同一毫秒内连续保存也有严格递增的唯一编号
    while os.path.exists(os.path.join(snap_dir, f"{ts}.json")):
        ts += 1
    snap_id = str(ts)
    payload = {
        "id": snap_id,
        "ts": ts,
        "path": document_path,
        "chars": len(previous_contents),
        "preview": previous_contents.strip().splitlines()[0][:80] if previous_contents.strip() else "",
        "contents": previous_contents,
    }
    _atomic_write_text(os.path.join(snap_dir, f"{snap_id}.json"), json.dumps(payload, ensure_ascii=False))

    all_snaps = sorted((name for name in os.listdir(snap_dir) if name.endswith(".json")), reverse=True)
    for stale in all_snaps[SNAPSHOT_LIMIT:]:
        try:
            os.remove(os.path.join(snap_dir, stale))
        except Exception:
            pass


def _read_file_text(path: str) -> str | None:
    encodings = ("utf-8-sig", "utf-8", "gb18030", "gbk", "utf-16", "latin-1")
    for enc in encodings:
        try:
            with open(path, "r", encoding=enc) as f:
                return f.read()
        except (UnicodeDecodeError, LookupError):
            continue
        except Exception:
            return None
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    except Exception:
        return None


def _atomic_write_bytes(path: str, data: bytes) -> None:
    """Write binary data through a sibling temp file + os.replace."""
    directory = os.path.dirname(os.path.abspath(path)) or "."
    fd, temp_path = tempfile.mkstemp(prefix=".markora-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(temp_path, path)
    except Exception:
        try:
            os.remove(temp_path)
        except Exception:
            pass
        raise


def _atomic_write_text(path: str, contents: str) -> None:
    """Write text through a sibling temp file + os.replace so a crash never truncates it."""
    directory = os.path.dirname(os.path.abspath(path)) or "."
    fd, temp_path = tempfile.mkstemp(prefix=".markora-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(contents)
        os.replace(temp_path, path)
    except Exception:
        try:
            os.remove(temp_path)
        except Exception:
            pass
        raise


def cleanup_export_temp_files(temp_dir: str | None = None):
    """Remove export snapshots older than a day so %TEMP% does not grow forever."""
    try:
        directory = temp_dir or tempfile.gettempdir()
        cutoff = time.time() - 24 * 3600
        for name in os.listdir(directory):
            if not name.startswith("markora_") or not name.endswith(".html"):
                continue
            full = os.path.join(directory, name)
            try:
                if os.path.getmtime(full) < cutoff:
                    os.remove(full)
            except Exception:
                continue
    except Exception:
        pass


def resolve_dist() -> str:
    """Locate the bundled `dist` directory (PyInstaller one-file, one-dir or source)."""
    if getattr(sys, "frozen", False):
        base = getattr(sys, "_MEIPASS", os.path.dirname(sys.executable))
    else:
        base = os.path.dirname(os.path.abspath(__file__))
    dist = os.path.join(base, "dist")
    if not os.path.isdir(dist):
        raise SystemExit(f"dist not found: {dist}")
    return dist


def write_instance_port(port: int):
    try:
        with open(INSTANCE_PORT_FILE, "w", encoding="ascii") as f:
            f.write(str(port))
    except Exception:
        pass


def remove_instance_port(port: int):
    """Remove the instance port file only when it still points at this instance.

    Two instances can coexist after a failed IPC handoff; a stale process must not
    delete the port file that the live instance published.
    """
    try:
        if not os.path.isfile(INSTANCE_PORT_FILE):
            return
        with open(INSTANCE_PORT_FILE, "r", encoding="ascii") as f:
            owner = f.read().strip()
        if owner == str(port):
            os.remove(INSTANCE_PORT_FILE)
    except Exception:
        pass


IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"}
WORKSPACE_DOC_EXTENSIONS = {".md", ".markdown", ".txt"}
WORKSPACE_SKIP_DIRS = {
    ".git", ".hg", ".svn", ".obsidian", ".trash", ".idea", ".vscode",
    "node_modules", "__pycache__", "dist", "build", "target",
}
WORKSPACE_FILE_LIMIT = 2000
WORKSPACE_DEPTH_LIMIT = 8
EXTERNAL_URL_RE = re.compile(r"^(?:[a-z][a-z0-9+.-]*:)?//", re.I)


class AssetScope:
    """Tracks which documents / workspaces the renderer may load local assets from.

    Everything is compared through normalize_path so Windows case and separator
    differences cannot be used to slip past the check.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._documents: set[str] = set()
        self._roots: set[str] = set()

    def allow_document(self, path: str | None):
        if not path:
            return
        with self._lock:
            self._documents.add(normalize_path(path))

    def allow_root(self, path: str | None):
        if not path:
            return
        with self._lock:
            self._roots.add(normalize_path(path))

    def is_workspace_root(self, path: str | None) -> bool:
        if not path:
            return False
        with self._lock:
            return normalize_path(path) in self._roots

    def is_in_workspace(self, path: str | None) -> bool:
        if not path:
            return False
        key = normalize_path(path)
        with self._lock:
            roots = tuple(self._roots)
        for root in roots:
            if key == root or key.startswith(root + os.sep):
                return True
        return False

    def is_known_document(self, path: str | None) -> bool:
        if not path:
            return False
        key = normalize_path(path)
        with self._lock:
            if key in self._documents:
                return True
        return self.is_in_workspace(path)

    def resolve_asset(self, document_path: str, source: str) -> str | None:
        """Map a relative image reference to a real file, or None when not allowed."""
        if not document_path or not source:
            return None
        cleaned = source.split("?")[0].split("#")[0]
        if EXTERNAL_URL_RE.match(cleaned):
            return None
        if os.path.splitext(cleaned)[1].lower() not in IMAGE_EXTENSIONS:
            return None

        with self._lock:
            known_document = normalize_path(document_path) in self._documents
            roots = tuple(self._roots)
        if not known_document:
            return None

        try:
            document_dir = os.path.dirname(os.path.realpath(document_path))
            candidate = os.path.realpath(os.path.join(document_dir, cleaned.replace("/", os.sep)))
        except Exception:
            return None

        if not os.path.isfile(candidate):
            return None
        if os.path.splitext(candidate)[1].lower() not in IMAGE_EXTENSIONS:
            return None

        target_key = normalize_path(candidate)
        dir_key = normalize_path(document_dir)
        if target_key == dir_key or target_key.startswith(dir_key + os.sep):
            return candidate
        for root in roots:
            if target_key == root or target_key.startswith(root + os.sep):
                return candidate
        return None


ASSET_SCOPE = AssetScope()


class Handler(http.server.SimpleHTTPRequestHandler):
    directory = ""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=self.directory, **kwargs)

    def log_message(self, fmt, *args):  # keep the console quiet
        return

    def end_headers(self):
        # Local-only asset server: never let a proxy cache stale bundles.
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/__markora_asset":
            self._serve_local_asset(parsed.query)
            return
        super().do_GET()

    def _serve_local_asset(self, query: str):
        params = urllib.parse.parse_qs(query)
        document_path = (params.get("doc") or [""])[0]
        source = (params.get("src") or [""])[0]
        target = ASSET_SCOPE.resolve_asset(document_path, source)
        if not target:
            self.send_error(403, "Asset not allowed")
            return
        try:
            with open(target, "rb") as handle:
                data = handle.read()
        except Exception:
            self.send_error(404, "Asset not found")
            return
        content_type = mimetypes.guess_type(target)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def startup_document_path(argv: list[str]) -> str | None:
    """First existing file passed on the command line (e.g. via Windows "Open with")."""
    for arg in argv:
        if not arg or arg.startswith("-"):
            continue
        candidate = arg.strip().strip('"').strip("'")
        if candidate and os.path.isfile(candidate):
            return os.path.abspath(candidate)
    return None


def normalize_path(path: str | None) -> str:
    """Canonical form for comparing paths (Windows: separators + case)."""
    if not path:
        return ""
    try:
        return os.path.normcase(os.path.normpath(os.path.abspath(path)))
    except Exception:
        return os.path.normcase(path)


def try_send_to_running_instance(file_path: str | None) -> bool:
    """If another Markora instance is running, notify it to open file_path (or focus) and return True."""
    if not os.path.isfile(INSTANCE_PORT_FILE):
        return False
    try:
        with open(INSTANCE_PORT_FILE, "r", encoding="ascii") as f:
            port = int(f.read().strip())
    except Exception:
        return False

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            # 对端要先读文件、再尝试推送到前端，留足处理时间
            s.settimeout(2.5)
            s.connect(("127.0.0.1", port))
            msg = json.dumps({"action": "open", "path": file_path}) + "\n"
            s.sendall(msg.encode("utf-8"))
            resp = b""
            while not resp.endswith(b"\n") and len(resp) < 1024:
                chunk = s.recv(256)
                if not chunk:
                    break
                resp += chunk
            # 只有对端确认“文件已读入并已推送/入队”才算成功
            if resp.strip().startswith(b"OK"):
                return True
            return False
    except ConnectionRefusedError:
        # 只有“连接被拒绝”才能确定对端进程已退出，此时清理失效端口文件是安全的
        remove_instance_port(port)
        return False
    except Exception:
        # socket.timeout / 读超时等瞬时异常：活实例可能只是忙，绝不能删它的端口文件
        return False


def start_ipc_server(on_open_file) -> int:
    """Start local socket server to listen for commands from second instances.

    `on_open_file(path)` returns `(ok, message)`. The reply is only sent after the
    handler has finished, so a second instance never sees a false success.
    """
    ipc_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    ipc_sock.bind(("127.0.0.1", 0))
    ipc_sock.listen(5)
    port = ipc_sock.getsockname()[1]

    def loop():
        while True:
            try:
                conn, _ = ipc_sock.accept()
                with conn:
                    conn.settimeout(3.0)
                    data = b""
                    while not data.endswith(b"\n") and len(data) < 65536:
                        chunk = conn.recv(1024)
                        if not chunk:
                            break
                        data += chunk
                    if not data:
                        continue
                    try:
                        req = json.loads(data.decode("utf-8").strip())
                    except Exception:
                        conn.sendall(b"ERR:bad request\n")
                        continue
                    if req.get("action") != "open":
                        conn.sendall(b"ERR:unknown action\n")
                        continue
                    ok, message = on_open_file(req.get("path"))
                    # 带上具体状态，便于区分“已实时推送”与“已入队等待前端就绪”
                    reply = f"OK:{message}" if ok else f"ERR:{message}"
                    conn.sendall((reply + "\n").encode("utf-8"))
            except Exception:
                continue

    threading.Thread(target=loop, daemon=True).start()
    return port



def serve(dist: str) -> tuple[socketserver.TCPServer, int]:
    handler = type("BoundHandler", (Handler,), {"directory": dist})
    socketserver.TCPServer.allow_reuse_address = True
    try:
        port = APP_PORT
        httpd = socketserver.TCPServer(("127.0.0.1", port), handler)
    except OSError:
        port = free_port()
        httpd = socketserver.TCPServer(("127.0.0.1", port), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, port


class DesktopAPI:
    """Exposed to JavaScript as window.pywebview.api."""

    def __init__(self):
        self._window = None
        self._pending_document: str | None = None
        # 外部打开请求在前端尚未就绪时的暂存队列
        self._queue_lock = threading.Lock()
        self._pending_documents: list[dict] = []
        # 前端完成初始化（开始消费启动文档/队列）后才允许直接 evaluate_js 推送
        self._frontend_ready = False
        self._draft_lock = threading.Lock()

    def _get_window(self):
        return self._window or webview.active_window()

    def mark_frontend_ready(self):
        """Called by the frontend once its document listeners are registered."""
        self._frontend_ready = True
        return True

    def push_document(self, doc: dict, timeout: float = 0.8) -> bool:
        """Push a document to the live frontend, bounded in time.

        pywebview 的 evaluate_js 在页面未完成加载时会一直等回调；这里放到独立线程里
        限时等待，避免把 IPC 线程一起拖死。超时即视为“未就绪”，由队列兜底。
        """
        win = self._window
        if not win:
            return False
        script = (
            "(function(){"
            "  if (typeof window.__markoraOpenFile !== 'function') return false;"
            f"  try {{ window.__markoraOpenFile({json.dumps(doc)}); return true; }}"
            "  catch (e) { return false; }"
            "})()"
        )
        outcome: dict[str, bool] = {}

        def worker():
            try:
                outcome["ok"] = win.evaluate_js(script) is True
            except Exception:
                outcome["ok"] = False

        thread = threading.Thread(target=worker, daemon=True)
        thread.start()
        thread.join(timeout)
        return bool(outcome.get("ok"))

    def queue_document(self, doc: dict):
        """Hold a document until the frontend asks for it (same path replaces the old entry)."""
        key = normalize_path(doc.get("path"))
        with self._queue_lock:
            self._pending_documents = [
                item for item in self._pending_documents if normalize_path(item.get("path")) != key
            ]
            self._pending_documents.append(doc)

    def take_pending_documents(self):
        """Documents queued while the frontend was still loading; consumed on read."""
        self._frontend_ready = True
        with self._queue_lock:
            docs = self._pending_documents
            self._pending_documents = []
        return docs

    def save_draft(self, data):
        temp_path = None
        try:
            draft = json.loads(data) if isinstance(data, str) else data
            if not isinstance(draft, dict):
                return False
            os.makedirs(APPDATA_DIR, exist_ok=True)
            with self._draft_lock:
                fd, temp_path = tempfile.mkstemp(prefix="draft-", suffix=".tmp", dir=APPDATA_DIR)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    json.dump(draft, f, ensure_ascii=False)
                os.replace(temp_path, DRAFT_FILE)
            return True
        except Exception:
            if temp_path and os.path.exists(temp_path):
                try:
                    os.remove(temp_path)
                except Exception:
                    pass
            return False

    def load_draft(self):
        if not os.path.exists(DRAFT_FILE):
            return None
        try:
            with open(DRAFT_FILE, "r", encoding="utf-8") as f:
                draft = json.load(f)
            if not isinstance(draft, dict):
                return None
            # 标记草稿是否已经比磁盘文件旧：旧草稿不应该盖掉刚打开的文件
            path = draft.get("path")
            ts = draft.get("ts")
            draft["stale"] = False
            if isinstance(path, str) and isinstance(ts, (int, float)) and os.path.isfile(path):
                try:
                    draft["stale"] = os.path.getmtime(path) * 1000 > float(ts)
                except Exception:
                    draft["stale"] = False
            return draft
        except Exception:
            try:
                os.replace(DRAFT_FILE, DRAFT_FILE + ".bad")
            except Exception:
                pass
            return None

    def clear_draft(self):
        try:
            if os.path.exists(DRAFT_FILE):
                os.remove(DRAFT_FILE)
            return True
        except Exception:
            return False

    def export_html_file(self, suggested_name: str, contents: str):
        try:
            if not suggested_name.lower().endswith(".html") and not suggested_name.lower().endswith(".htm"):
                suggested_name += ".html"
            file_types = ("HTML Files (*.html;*.htm)", "All Files (*.*)")
            win = self._get_window()
            res = win.create_file_dialog(
                webview.SAVE_DIALOG,
                save_filename=suggested_name,
                file_types=file_types,
            )
            if not res:
                return None
            path = res if isinstance(res, str) else res[0]
            _atomic_write_text(path, contents)
            return os.path.basename(path)
        except Exception as e:
            return f"error: {e}"

    def open_export_in_browser(self, title: str, contents: str):
        try:
            safe_title = "".join(c for c in title if c.isalnum() or c in (" ", "-", "_")).strip() or "export"
            # 唯一文件名，避免同一标题的导出互相覆盖，也便于后续清理
            fd, temp_path = tempfile.mkstemp(prefix=f"markora_{safe_title}_", suffix=".html")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(contents)
            os.startfile(temp_path)
            return True
        except Exception as e:
            return f"error: {e}"

    def open_markdown(self):
        try:
            win = self._get_window()
            res = win.create_file_dialog(
                webview.OPEN_DIALOG,
                file_types=("Markdown Files (*.md;*.markdown;*.txt)", "All Files (*.*)"),
            )
            if not res:
                return {"ok": False, "cancelled": True}
            path = res if isinstance(res, str) else res[0]
            contents = _read_file_text(path)
            if contents is None:
                return {"ok": False, "error": f"无法读取文件：{path}"}
            ASSET_SCOPE.allow_document(path)
            title = os.path.splitext(os.path.basename(path))[0]
            return {"ok": True, "document": {"path": path, "title": title, "contents": contents}}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def take_startup_document(self):
        """Document requested on the command line, consumed on first read."""
        self._frontend_ready = True
        path = self._pending_document
        self._pending_document = None
        if not path:
            return None
        contents = _read_file_text(path)
        if contents is None:
            return None
        ASSET_SCOPE.allow_document(path)
        title = os.path.splitext(os.path.basename(path))[0]
        return {"path": path, "title": title, "contents": contents}

    def read_markdown_file(self, path: str):
        """Contents of the given file, or None if it cannot be read."""
        contents = _read_file_text(path)
        if contents is not None:
            # 允许该文档引用自己目录下的本地图片
            ASSET_SCOPE.allow_document(path)
        return contents

    def save_markdown(self, path: str | None, suggested_name: str, contents: str,
                      expected_contents: str | None = None, force: bool = False):
        """Save a document atomically.

        Returns a structured result so the frontend can tell "user cancelled" apart from
        "the write actually failed": {"ok": True, "path": ...} / {"ok": False, "cancelled": True}
        / {"ok": False, "error": "..."}.
        """
        try:
            if not path:
                if not suggested_name.lower().endswith(".md"):
                    suggested_name += ".md"
                win = self._get_window()
                res = win.create_file_dialog(
                    webview.SAVE_DIALOG,
                    save_filename=suggested_name,
                    file_types=("Markdown Files (*.md;*.markdown;*.txt)", "All Files (*.*)"),
                )
                if not res:
                    return {"ok": False, "cancelled": True}
                path = res if isinstance(res, str) else res[0]

            # 覆盖前校验磁盘版本，避免静默覆盖外部修改
            if not force and expected_contents is not None and os.path.isfile(path):
                current = _read_file_text(path)
                if current is not None and current != expected_contents:
                    return {"ok": False, "error": "EXTERNAL_DOCUMENT_CHANGED"}

            if os.path.isfile(path):
                try:
                    previous_disk = _read_file_text(path)
                    if previous_disk is not None and previous_disk != contents:
                        _save_snapshot(path, previous_disk)
                except Exception:
                    pass

            _atomic_write_text(path, contents)
            ASSET_SCOPE.allow_document(path)
            return {"ok": True, "path": path}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def quit(self):
        try:
            win = self._get_window()
            if win:
                win.destroy()
            return True
        except Exception:
            return False

    # ---- 工作区 ----

    def _iter_workspace_files(self, root: str):
        root_abs = os.path.abspath(root)
        count = 0
        for current, dirs, names in os.walk(root_abs):
            depth = len(os.path.relpath(current, root_abs).split(os.sep)) - 1
            if depth >= WORKSPACE_DEPTH_LIMIT:
                dirs[:] = []
            dirs[:] = [
                name for name in dirs
                if not name.startswith(".") and name.lower() not in WORKSPACE_SKIP_DIRS
            ]
            for name in sorted(names, key=str.lower):
                if name.startswith("."):
                    continue
                if os.path.splitext(name)[1].lower() not in WORKSPACE_DOC_EXTENSIONS:
                    continue
                full = os.path.join(current, name)
                yield full, os.path.relpath(full, root_abs).replace(os.sep, "/"), os.path.splitext(name)[0]
                count += 1
                if count >= WORKSPACE_FILE_LIMIT:
                    return

    def _scan_workspace(self, root: str) -> dict:
        root_abs = os.path.abspath(root)
        files = [
            {"path": full, "relativePath": rel_path, "title": title}
            for full, rel_path, title in self._iter_workspace_files(root_abs)
        ]
        files.sort(key=lambda item: item["relativePath"].lower())
        return {"root": root_abs, "name": os.path.basename(root_abs) or root_abs, "files": files}

    def search_workspace(self, root: str, query: str, case_sensitive: bool = False, limit: int = 200):
        """Full-text search across authorized workspace markdown/text files."""
        try:
            if not root or not os.path.isdir(root) or not ASSET_SCOPE.is_workspace_root(root):
                return {"ok": False, "error": "该目录不在已授权的工作区内", "matches": [], "truncated": False}
            if not query or not isinstance(query, str):
                return {"ok": True, "matches": [], "truncated": False}

            max_hits = max(1, min(int(limit or 200), 1000))
            needle = query if case_sensitive else query.lower()
            matches: list[dict] = []
            truncated = False

            for full, rel_path, title in self._iter_workspace_files(root):
                text = _read_file_text(full)
                if not text:
                    continue
                for line_no, line in enumerate(text.splitlines(), start=1):
                    haystack = line if case_sensitive else line.lower()
                    col = haystack.find(needle)
                    if col < 0:
                        continue
                    start = max(0, col - 24)
                    end = min(len(line), col + len(query) + 48)
                    snippet = line[start:end].strip()
                    if start > 0:
                        snippet = "…" + snippet
                    if end < len(line):
                        snippet = snippet + "…"
                    matches.append({
                        "path": full,
                        "relativePath": rel_path,
                        "title": title,
                        "line": line_no,
                        "column": col + 1,
                        "preview": snippet,
                    })
                    if len(matches) >= max_hits:
                        truncated = True
                        break
                if truncated:
                    break

            return {"ok": True, "matches": matches, "truncated": truncated}
        except Exception as e:
            return {"ok": False, "error": str(e), "matches": [], "truncated": False}

    def open_workspace(self):
        try:
            win = self._get_window()
            res = win.create_file_dialog(webview.FOLDER_DIALOG)
            if not res:
                return None
            root = res if isinstance(res, str) else res[0]
            if not root or not os.path.isdir(root):
                return None
            ASSET_SCOPE.allow_root(root)
            return self._scan_workspace(root)
        except Exception:
            return None

    def refresh_workspace(self, root: str):
        try:
            if not root or not os.path.isdir(root) or not ASSET_SCOPE.is_workspace_root(root):
                return {"root": root or "", "name": os.path.basename(root or ""), "files": []}
            return self._scan_workspace(root)
        except Exception:
            return {"root": root or "", "name": os.path.basename(root or ""), "files": []}

    def read_workspace_document(self, path: str):
        try:
            if not path or not os.path.isfile(path):
                return {"ok": False, "error": "文件不存在"}
            if not ASSET_SCOPE.is_in_workspace(path):
                return {"ok": False, "error": "该文件不在已授权的工作区内"}
            contents = _read_file_text(path)
            if contents is None:
                return {"ok": False, "error": "无法读取文件"}
            ASSET_SCOPE.allow_document(path)
            title = os.path.splitext(os.path.basename(path))[0]
            return {"ok": True, "document": {"path": path, "title": title, "contents": contents}}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def reveal_in_folder(self, path: str):
        try:
            if not path or not os.path.exists(path):
                return False
            subprocess.Popen(["explorer", "/select,", os.path.normpath(path)])
            return True
        except Exception:
            return False

    def list_snapshots(self, document_path: str | None):
        try:
            if not document_path:
                return {"ok": True, "snapshots": []}
            snap_dir = _snapshot_dir_for(document_path)
            if not os.path.isdir(snap_dir):
                return {"ok": True, "snapshots": []}
            names = sorted((n for n in os.listdir(snap_dir) if n.endswith(".json")), reverse=True)
            snapshots: list[dict] = []
            for name in names[:SNAPSHOT_LIMIT]:
                try:
                    with open(os.path.join(snap_dir, name), "r", encoding="utf-8") as f:
                        data = json.load(f)
                    if isinstance(data, dict) and isinstance(data.get("id"), str):
                        snapshots.append({
                            "id": data["id"],
                            "ts": data.get("ts", 0),
                            "chars": data.get("chars", 0),
                            "preview": data.get("preview", ""),
                        })
                except Exception:
                    continue
            return {"ok": True, "snapshots": snapshots}
        except Exception as e:
            return {"ok": False, "error": str(e), "snapshots": []}

    def read_snapshot(self, document_path: str | None, snapshot_id: str | None):
        try:
            if not document_path or not snapshot_id or not re.fullmatch(r"\d+", snapshot_id):
                return {"ok": False, "error": "无效的快照标识"}
            snap_dir = _snapshot_dir_for(document_path)
            target = os.path.join(snap_dir, f"{snapshot_id}.json")
            if not os.path.isfile(target):
                return {"ok": False, "error": "快照不存在"}
            with open(target, "r", encoding="utf-8") as f:
                data = json.load(f)
            return {
                "ok": True,
                "snapshot": {
                    "id": data["id"],
                    "ts": data.get("ts", 0),
                    "chars": data.get("chars", 0),
                    "contents": data.get("contents", ""),
                },
            }
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def save_pasted_image(self, document_path: str | None, filename_hint: str | None, base64_data: str | None):
        """Save pasted/dropped image bytes into `<doc_dir>/assets/` and return `./assets/<file>`."""
        try:
            if not document_path or not ASSET_SCOPE.is_known_document(document_path):
                return {"ok": False, "error": "文档未保存或不在已授权范围内"}
            if not base64_data or not isinstance(base64_data, str):
                return {"ok": False, "error": "图片数据为空"}

            payload = base64_data.strip()
            mime_ext = ""
            data_url_match = re.match(r"^data:image/([a-z0-9.+-]+);base64,(.*)$", payload, re.I | re.S)
            if data_url_match:
                subtype = data_url_match.group(1).lower()
                payload = data_url_match.group(2)
                subtype_map = {
                    "png": ".png",
                    "jpeg": ".jpg",
                    "jpg": ".jpg",
                    "gif": ".gif",
                    "webp": ".webp",
                    "svg+xml": ".svg",
                    "svg": ".svg",
                    "bmp": ".bmp",
                    "x-icon": ".ico",
                    "vnd.microsoft.icon": ".ico",
                }
                mime_ext = subtype_map.get(subtype, f".{subtype}")

            hint_name = os.path.basename((filename_hint or "").strip())
            hint_ext = os.path.splitext(hint_name)[1].lower() if hint_name else ""
            if hint_ext:
                if hint_ext not in IMAGE_EXTENSIONS:
                    return {"ok": False, "error": f"不支持的图片格式：{hint_ext}"}
                ext = hint_ext
            elif mime_ext:
                if mime_ext not in IMAGE_EXTENSIONS:
                    return {"ok": False, "error": f"不支持的图片格式：{mime_ext}"}
                ext = mime_ext
            else:
                ext = ".png"

            try:
                raw_bytes = base64.b64decode(re.sub(r"\s+", "", payload), validate=True)
            except Exception:
                return {"ok": False, "error": "无效的 Base64 图片数据"}

            if not raw_bytes:
                return {"ok": False, "error": "图片内容为空"}

            doc_dir = os.path.dirname(os.path.realpath(document_path))
            if not os.path.isdir(doc_dir):
                return {"ok": False, "error": "文档目录不存在"}

            assets_dir = os.path.join(doc_dir, "assets")
            os.makedirs(assets_dir, exist_ok=True)
            real_doc_dir = normalize_path(doc_dir)
            real_assets_dir = normalize_path(os.path.realpath(assets_dir))
            if real_assets_dir != real_doc_dir and not real_assets_dir.startswith(real_doc_dir + os.sep):
                return {"ok": False, "error": "无效的资源目录"}

            stamp = time.strftime("%Y%m%d-%H%M%S")
            digest = hashlib.sha1(raw_bytes).hexdigest()[:8]
            stem = f"{stamp}-{digest}"
            filename = f"{stem}{ext}"
            target = os.path.join(assets_dir, filename)
            counter = 1
            while os.path.exists(target):
                filename = f"{stem}-{counter}{ext}"
                target = os.path.join(assets_dir, filename)
                counter += 1

            _atomic_write_bytes(target, raw_bytes)
            ASSET_SCOPE.allow_document(document_path)
            return {"ok": True, "relativePath": f"./assets/{filename}", "path": target}
        except Exception as e:
            return {"ok": False, "error": str(e)}


def main() -> int:
    cleanup_export_temp_files()
    current_args = os.environ.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "")
    fast_flags = [
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-features=msSmartScreenProtection",
    ]
    for flag in fast_flags:
        if flag not in current_args:
            current_args = (current_args + " " + flag).strip()
    if "--disable-gpu" in sys.argv and "--disable-gpu" not in current_args:
        current_args = (current_args + " --disable-gpu").strip()
    os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = current_args

    target_file = startup_document_path(sys.argv[1:])

    # If an instance is already running, pass the file to it and exit immediately
    if try_send_to_running_instance(target_file):
        return 0

    dist = resolve_dist()
    _httpd, port = serve(dist)
    url = f"http://127.0.0.1:{port}/index.html?mode=desktop"

    api = DesktopAPI()
    api._pending_document = target_file

    def handle_external_open(path: str | None):
        """Open a document requested by a second instance.

        Returns (ok, message). The IPC reply is only sent after this returns, so the
        sender never gets a false success. When the page is still loading the document
        is queued and the frontend picks it up as soon as it is ready.
        """
        try:
            if api._window:
                api._window.restore()
                api._window.show()
        except Exception:
            pass

        if not path:
            return True, "focused"
        if not os.path.isfile(path):
            return False, "file not found"

        contents = _read_file_text(path)
        if contents is None:
            return False, "read failed"

        title = os.path.splitext(os.path.basename(path))[0]
        doc = {"path": path, "title": title, "contents": contents}
        ASSET_SCOPE.allow_document(path)

        # 前端还没开始消费文档时，evaluate_js 只会阻塞并可能迟到投递，直接入队
        if not api._frontend_ready:
            api.queue_document(doc)
            return True, "queued"

        if api.push_document(doc):
            return True, "opened"

        # 页面刚就绪又立刻失联等极端情况：入队兜底，绝不丢文件
        api.queue_document(doc)
        return True, "queued"

    ipc_port = start_ipc_server(handle_external_open)
    write_instance_port(ipc_port)

    def cleanup():
        remove_instance_port(ipc_port)

    atexit.register(cleanup)

    window = webview.create_window(
        "Markora",
        url,
        js_api=api,
        width=1220,
        height=820,
        min_size=(760, 560),
        resizable=True,
        background_color=BG,
        text_select=True,
        zoomable=True,
    )
    api._window = window

    def on_closing():
        # 不在 UI 线程同步求值（历史上会与 WebView2 死锁）；用短命线程限时落盘，
        # 给关闭前最后这段时间的改动一次写入机会，超时也不拖住退出。
        def flush_draft():
            try:
                s = window.evaluate_js("window.__getDraft && window.__getDraft()")
                if s:
                    api.save_draft(s)
            except Exception:
                pass

        thread = threading.Thread(target=flush_draft, daemon=True)
        thread.start()
        thread.join(0.8)

    window.events.closing += on_closing
    os.makedirs(WEBVIEW_STORAGE_DIR, exist_ok=True)
    webview.start(debug=False, private_mode=False, storage_path=WEBVIEW_STORAGE_DIR)
    cleanup()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

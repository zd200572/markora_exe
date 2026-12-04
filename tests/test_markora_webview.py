"""Python 侧单元测试：编码读取、原子写入、单实例 IPC 与本地资源代理。

运行：pytest -v
"""

import json
import os
import socket
import stat
import sys
import threading
import time
import types

import pytest

# 允许直接 `pytest`（无需安装包）导入桌面壳模块
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

try:  # CI 上没装 pywebview 时用桩替代，避免 import 失败
    import webview  # noqa: F401
except Exception:  # pragma: no cover
    stub = types.ModuleType("webview")
    stub.OPEN_DIALOG = "open"
    stub.SAVE_DIALOG = "save"
    stub.FOLDER_DIALOG = "folder"
    stub.active_window = lambda: None
    sys.modules["webview"] = stub

import markora_webview as m


class FakeWindow:
    """替代 pywebview 窗口，只实现测试用到的文件对话框。"""

    def __init__(self, dialog_result=None):
        self.dialog_result = dialog_result

    def create_file_dialog(self, *args, **kwargs):
        return self.dialog_result


@pytest.fixture()
def app_env(tmp_path, monkeypatch):
    appdata = tmp_path / "appdata"
    appdata.mkdir()
    monkeypatch.setattr(m, "APPDATA_DIR", str(appdata))
    monkeypatch.setattr(m, "DRAFT_FILE", str(appdata / "draft.json"))
    monkeypatch.setattr(m, "INSTANCE_PORT_FILE", str(tmp_path / "instance.port"))
    # 每个用例使用独立的作用域，避免相互污染
    monkeypatch.setattr(m, "ASSET_SCOPE", m.AssetScope())
    return tmp_path


# ---------------------------------------------------------------- 编码读取


def test_read_file_text_supports_common_encodings(tmp_path):
    cases = [
        ("utf8.md", "普通中文内容", "utf-8"),
        ("utf8bom.md", "带 BOM 的中文", "utf-8-sig"),
        ("gbk.md", "国标编码内容", "gbk"),
        ("gb18030.md", "扩展国标内容", "gb18030"),
        ("utf16.md", "UTF-16 内容", "utf-16"),
    ]
    for name, text, encoding in cases:
        path = tmp_path / name
        path.write_bytes(text.encode(encoding))
        assert m._read_file_text(str(path)) == text, name


def test_read_file_text_missing_file_returns_none(tmp_path):
    assert m._read_file_text(str(tmp_path / "nope.md")) is None


# ---------------------------------------------------------------- 草稿


def test_save_and_load_draft_roundtrip(app_env):
    api = m.DesktopAPI()
    payload = {"content": "未保存内容", "path": None, "ts": 1}
    assert api.save_draft(json.dumps(payload, ensure_ascii=False)) is True
    assert os.path.isfile(m.DRAFT_FILE)
    loaded = api.load_draft()
    assert loaded["content"] == "未保存内容"
    assert loaded["stale"] is False


def test_corrupt_draft_is_backed_up(app_env):
    api = m.DesktopAPI()
    with open(m.DRAFT_FILE, "w", encoding="utf-8") as handle:
        handle.write("{ 这不是合法 JSON")
    assert api.load_draft() is None
    assert os.path.isfile(m.DRAFT_FILE + ".bad")


def test_draft_marks_stale_when_disk_is_newer(app_env):
    doc = app_env / "note.md"
    doc.write_text("# 磁盘版本", encoding="utf-8")
    api = m.DesktopAPI()
    old_ts = int((os.path.getmtime(doc) - 3600) * 1000)
    api.save_draft(json.dumps({"content": "旧草稿", "path": str(doc), "ts": old_ts}, ensure_ascii=False))
    assert api.load_draft()["stale"] is True


# ---------------------------------------------------------------- 保存


def test_save_markdown_writes_atomically(app_env):
    api = m.DesktopAPI()
    target = str(app_env / "note.md")
    result = api.save_markdown(target, "note", "第一版", None, False)
    assert result == {"ok": True, "path": target}
    with open(target, encoding="utf-8") as handle:
        assert handle.read() == "第一版"
    leftovers = [name for name in os.listdir(app_env) if name.startswith(".markora-")]
    assert leftovers == []


def test_save_markdown_detects_external_change(app_env):
    api = m.DesktopAPI()
    target = str(app_env / "note.md")
    api.save_markdown(target, "note", "磁盘上的内容", None, False)
    result = api.save_markdown(target, "note", "本地新内容", "过时的基线", False)
    assert result["ok"] is False
    assert result["error"] == "EXTERNAL_DOCUMENT_CHANGED"
    with open(target, encoding="utf-8") as handle:
        assert handle.read() == "磁盘上的内容"


def test_save_markdown_force_overwrites(app_env):
    api = m.DesktopAPI()
    target = str(app_env / "note.md")
    api.save_markdown(target, "note", "磁盘上的内容", None, False)
    result = api.save_markdown(target, "note", "强制覆盖", "过时的基线", True)
    assert result["ok"] is True
    with open(target, encoding="utf-8") as handle:
        assert handle.read() == "强制覆盖"


def test_save_markdown_reports_write_failure(app_env):
    api = m.DesktopAPI()
    target = app_env / "readonly.md"
    target.write_text("原始", encoding="utf-8")
    os.chmod(target, stat.S_IREAD)
    try:
        result = api.save_markdown(str(target), "readonly", "改不动", None, True)
        assert result["ok"] is False
        assert result["error"]
    finally:
        os.chmod(target, stat.S_IWRITE)


def test_save_markdown_cancel_returns_cancelled(app_env):
    api = m.DesktopAPI()
    api._window = FakeWindow(dialog_result=None)
    result = api.save_markdown(None, "untitled", "内容")
    assert result == {"ok": False, "cancelled": True}


# ---------------------------------------------------------------- 单实例 IPC


def test_queue_dedupes_case_insensitive_paths(app_env):
    api = m.DesktopAPI()
    api.queue_document({"path": r"D:\Docs\A.md", "title": "a", "contents": "1"})
    api.queue_document({"path": r"d:/docs/a.md", "title": "a", "contents": "2"})
    queued = api.take_pending_documents()
    assert len(queued) == 1
    assert queued[0]["contents"] == "2"


def test_frontend_ready_flag_flips_after_consuming(app_env):
    api = m.DesktopAPI()
    assert api._frontend_ready is False
    api.take_pending_documents()
    assert api._frontend_ready is True


def test_push_without_window_returns_false(app_env):
    api = m.DesktopAPI()
    started = time.time()
    assert api.push_document({"path": "x", "title": "x", "contents": "x"}) is False
    assert time.time() - started < 0.5


def test_try_send_timeout_keeps_live_port_file(app_env, monkeypatch):
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    port = listener.getsockname()[1]
    port_file = app_env / "instance.port"
    port_file.write_text(str(port), encoding="ascii")

    accepted = []

    def accept_without_reply():
        try:
            conn, _ = listener.accept()
            accepted.append(conn)
            time.sleep(3.5)
        except Exception:
            pass

    threading.Thread(target=accept_without_reply, daemon=True).start()
    try:
        assert m.try_send_to_running_instance(None) is False
        # 对端只是忙，不是退出：端口文件必须保留
        assert port_file.exists()
    finally:
        for conn in accepted:
            try:
                conn.close()
            except Exception:
                pass
        listener.close()


def test_try_send_connection_refused_cleans_port_file(app_env):
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    probe.bind(("127.0.0.1", 0))
    dead_port = probe.getsockname()[1]
    probe.close()

    port_file = app_env / "instance.port"
    port_file.write_text(str(dead_port), encoding="ascii")

    assert m.try_send_to_running_instance(None) is False
    assert not port_file.exists()


# ---------------------------------------------------------------- 本地资源代理


def test_asset_scope_allows_sibling_image(app_env):
    doc_dir = app_env / "docs"
    doc_dir.mkdir()
    doc = doc_dir / "a.md"
    doc.write_text("# A", encoding="utf-8")
    image = doc_dir / "pic.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n")

    scope = m.ASSET_SCOPE
    scope.allow_document(str(doc))
    assert scope.resolve_asset(str(doc), "pic.png") == os.path.realpath(str(image))
    assert scope.resolve_asset(str(doc), "./pic.png") == os.path.realpath(str(image))


def test_asset_scope_blocks_path_traversal(app_env):
    doc_dir = app_env / "docs"
    doc_dir.mkdir()
    doc = doc_dir / "a.md"
    doc.write_text("# A", encoding="utf-8")
    outside = app_env / "secret.png"
    outside.write_bytes(b"\x89PNG\r\n\x1a\n")

    scope = m.ASSET_SCOPE
    scope.allow_document(str(doc))
    assert scope.resolve_asset(str(doc), "../secret.png") is None


def test_asset_scope_blocks_non_image_and_remote(app_env):
    doc_dir = app_env / "docs"
    doc_dir.mkdir()
    doc = doc_dir / "a.md"
    doc.write_text("# A", encoding="utf-8")
    (doc_dir / "notes.txt").write_text("x", encoding="utf-8")

    scope = m.ASSET_SCOPE
    scope.allow_document(str(doc))
    assert scope.resolve_asset(str(doc), "notes.txt") is None
    assert scope.resolve_asset(str(doc), "https://example.com/a.png") is None
    assert scope.resolve_asset(str(doc), "//example.com/a.png") is None


def test_asset_scope_blocks_unknown_document(app_env):
    doc_dir = app_env / "docs"
    doc_dir.mkdir()
    doc = doc_dir / "a.md"
    doc.write_text("# A", encoding="utf-8")
    image = doc_dir / "pic.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n")

    scope = m.ASSET_SCOPE  # 未登记任何文档
    assert scope.resolve_asset(str(doc), "pic.png") is None


# ---------------------------------------------------------------- 工作区


def test_workspace_scan_skips_noise_dirs(app_env):
    root = app_env / "ws"
    (root / "sub").mkdir(parents=True)
    (root / ".git").mkdir()
    (root / "node_modules").mkdir()
    for path in ["a.md", "b.markdown", "c.txt", "sub/e.md", ".git/ignored.md", "node_modules/dep.md"]:
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("# x", encoding="utf-8")
    (root / "pic.png").write_bytes(b"\x89PNG")

    api = m.DesktopAPI()
    m.ASSET_SCOPE.allow_root(str(root))
    files = sorted(item["relativePath"] for item in api.refresh_workspace(str(root))["files"])
    assert files == ["a.md", "b.markdown", "c.txt", "sub/e.md"]


def test_workspace_refresh_requires_authorization(app_env):
    root = app_env / "ws"
    root.mkdir()
    (root / "a.md").write_text("# A", encoding="utf-8")
    api = m.DesktopAPI()
    assert api.refresh_workspace(str(root))["files"] == []


def test_workspace_read_rejects_outside_path(app_env):
    root = app_env / "ws"
    root.mkdir()
    inside = root / "a.md"
    inside.write_text("# A", encoding="utf-8")
    outside = app_env / "outside.md"
    outside.write_text("# outside", encoding="utf-8")

    api = m.DesktopAPI()
    m.ASSET_SCOPE.allow_root(str(root))
    assert api.read_workspace_document(str(inside))["ok"] is True
    assert api.read_workspace_document(str(outside))["ok"] is False


# ---------------------------------------------------------------- 导出临时文件


def test_cleanup_removes_only_stale_exports(tmp_path):
    stale = tmp_path / "markora_old.html"
    fresh = tmp_path / "markora_new.html"
    other = tmp_path / "keep.txt"
    for path in (stale, fresh, other):
        path.write_text("x", encoding="utf-8")

    old = time.time() - 3 * 24 * 3600
    os.utime(stale, (old, old))

    m.cleanup_export_temp_files(str(tmp_path))
    assert not stale.exists()
    assert fresh.exists()
    assert other.exists()

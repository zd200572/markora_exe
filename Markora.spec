# -*- mode: python ; coding: utf-8 -*-

import os

# 图标随仓库分发，路径相对 spec 所在目录，避免写死开发者本机路径
_icon = os.path.join(SPECPATH, 'assets', 'markora.ico')
if not os.path.isfile(_icon):
    _icon = None

a = Analysis(
    ['markora_webview.py'],
    pathex=[],
    binaries=[],
    datas=[('dist', 'dist')],
    hiddenimports=[],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['PyQt5', 'PIL', 'tkinter'],
    noarchive=False,
    optimize=1,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='Markora',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=[_icon] if _icon else [],
)

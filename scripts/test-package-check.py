#!/usr/bin/env python3
"""Negative artifact checks using only synthetic archives in a temp directory."""
import io
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent


def archive(rows):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w:gz') as tar:
        for name, data, mode, kind in rows:
            info = tarfile.TarInfo(name)
            info.mode = mode
            info.type = kind
            if kind == tarfile.SYMTYPE:
                info.linkname = '/tmp/never-follow'
                tar.addfile(info)
            else:
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
    return out.getvalue()


def file(name, data=b'fixture', mode=0o644):
    return (name, data, mode, tarfile.REGTYPE)


class Checks(unittest.TestCase):
    def run_check(self, additions=(), mutation=None):
        hooks = ['main', 'common', 'install_init', 'install_callback', 'upgrade_init',
                 'upgrade_callback', 'uninstall_init', 'uninstall_callback', 'config_init', 'config_callback']
        outer = [file('manifest', b'version = 1.2.3-1\n')]
        outer += [file('cmd/' + name, b'#!/bin/bash\n', 0o755) for name in hooks]
        outer += [file(name) for name in ('config/privilege', 'config/resource', 'ICON.PNG', 'ICON_256.PNG')]
        app = [file('server/bin/agker', b'not-executed', 0o755), file('server/lib/libatomic.so.1'), file('ui/config')]
        app += [file('server/dist/' + name) for name in ('index.html', 'app.js', 'style.css', 'message-view.js', 'workspace-view.js', 'conversation-feed.js', 'task-view.js', 'lib/model-manager.js', 'lib/panel-resize.js', 'lib/appearance.js', 'lib/readiness.js', 'lib/settings-hub.js', 'lib/collaboration-view.js', 'collaboration.css', 'lib/mobile.js', 'mobile.css', 'vendor/marked.js', 'vendor/purify.js')]
        app += list(additions)
        if mutation:
            app = mutation(app)
        outer.append(file('app.tgz', archive(app)))
        with tempfile.TemporaryDirectory(prefix='agker-package-negative-') as temporary:
            base = Path(temporary)
            package = base / 'agker-1.2.3-1-x86.fpk'
            package.write_bytes(archive(outer))
            stage = base / 'stage'
            stage.mkdir()
            result = subprocess.run([sys.executable, '-I', str(ROOT / 'scripts/check-package.py'), str(package), str(stage)], capture_output=True, text=True)
            return result

    def check_rejected(self, additions=(), mutation=None, expected=''):
        result = self.run_check(additions, mutation)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(expected, result.stderr)

    def test_complete_synthetic_archive_is_accepted(self):
        result = self.run_check()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('PASS ', result.stdout)

    def test_env_file_is_rejected(self):
        self.check_rejected([file('server/.env')], expected='Forbidden runtime/secret path')

    def test_database_is_rejected(self):
        self.check_rejected([file('server/data/agker.db')], expected='Forbidden runtime/secret path')

    def test_sessions_are_rejected(self):
        self.check_rejected([file('server/sessions/id.json')], expected='Forbidden runtime/secret path')

    def test_private_key_content_is_rejected(self):
        self.check_rejected([file('server/unexpected.txt', b'-----BEGIN OPENSSH PRIVATE KEY-----')], expected='Private key content')

    def test_traversal_is_rejected_before_extraction(self):
        self.check_rejected([file('../escape')], expected='Unsafe archive path')

    def test_symlink_is_rejected_before_extraction(self):
        self.check_rejected([('server/link', b'', 0o777, tarfile.SYMTYPE)], expected='links/devices')

    def test_duplicate_is_rejected_before_extraction(self):
        self.check_rejected([file('server/bin/agker')], expected='Duplicate archive entry')

    def test_missing_executable_mode_is_rejected(self):
        def mutate(rows):
            return [(n, d, 0o644 if n == 'server/bin/agker' else m, k) for n, d, m, k in rows]
        self.check_rejected(mutation=mutate, expected='Missing executable mode')

    def test_missing_asset_is_rejected(self):
        self.check_rejected(mutation=lambda rows: [r for r in rows if r[0] != 'server/dist/app.js'], expected='Missing/empty required file')

    def test_missing_model_manager_is_rejected(self):
        self.check_rejected(mutation=lambda rows: [r for r in rows if r[0] != 'server/dist/lib/model-manager.js'], expected='Missing/empty required file')

    def test_missing_panel_resize_is_rejected(self):
        self.check_rejected(mutation=lambda rows: [r for r in rows if r[0] != 'server/dist/lib/panel-resize.js'], expected='Missing/empty required file')

    def test_missing_appearance_is_rejected(self):
        self.check_rejected(mutation=lambda rows: [r for r in rows if r[0] != 'server/dist/lib/appearance.js'], expected='Missing/empty required file')

    def test_missing_readiness_or_settings_hub_is_rejected(self):
        for asset in ('lib/readiness.js', 'lib/settings-hub.js'):
            with self.subTest(asset=asset):
                self.check_rejected(mutation=lambda rows: [r for r in rows if r[0] != 'server/dist/' + asset], expected='Missing/empty required file')

    def test_missing_collaboration_or_mobile_is_rejected(self):
        for asset in ('lib/collaboration-view.js', 'collaboration.css', 'lib/mobile.js', 'mobile.css'):
            with self.subTest(asset=asset):
                self.check_rejected(mutation=lambda rows: [r for r in rows if r[0] != 'server/dist/' + asset], expected='Missing/empty required file')


if __name__ == '__main__':
    unittest.main()

#!/usr/bin/env python3
"""Negative artifact checks using only synthetic archives in a temp directory.

The checker has no environment or argv switch for its extraction path, so the
native/explicit comparison here loads `scripts/check-package.py` as a module
and calls `unpack(..., native=...)` directly. No production caller passes that
argument.
"""
import gzip
import hashlib
import importlib.util
import inspect
import io
import os
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent


def native_filter_available():
    """Same probe the checker uses: data_filter plus extractall(filter=...)."""
    if not hasattr(tarfile, 'data_filter'):
        return False
    try:
        return 'filter' in inspect.signature(tarfile.TarFile.extractall).parameters
    except (TypeError, ValueError):
        return False


def load_checker():
    spec = importlib.util.spec_from_file_location('agker_check_package', ROOT / 'scripts/check-package.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def archive(rows):
    # Deterministic bytes: a gzip header mtime would make two runs of the same
    # case differ in size and digest, which hides real checker differences.
    raw = io.BytesIO()
    out = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w') as tar:
        for name, data, mode, kind in rows:
            info = tarfile.TarInfo(name)
            info.mode = mode
            info.type = kind
            if kind == tarfile.SYMTYPE:
                info.linkname = '/tmp/never-follow'
                tar.addfile(info)
            elif kind == tarfile.LNKTYPE:
                info.linkname = 'server/bin/agker'
                tar.addfile(info)
            elif kind in (tarfile.CHRTYPE, tarfile.BLKTYPE, tarfile.FIFOTYPE):
                info.devmajor = 0
                info.devminor = 0
                tar.addfile(info)
            elif kind == tarfile.DIRTYPE:
                tar.addfile(info)
            else:
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
    with gzip.GzipFile(fileobj=out, mode='wb', mtime=0) as compressed:
        compressed.write(raw.getvalue())
    return out.getvalue()


def file(name, data=b'fixture', mode=0o644):
    return (name, data, mode, tarfile.REGTYPE)


def directory(name, mode=0o755):
    return (name, b'', mode, tarfile.DIRTYPE)


def snapshot(root):
    """Comparable description of an extracted tree.

    Returns (entries, dir_mtimes). Directory mtimes are reported separately:
    directories this checker creates itself carry wall-clock mtimes, so they are
    not comparable across runs, while archive directories must end up with the
    member's mtime and are asserted explicitly.
    """
    entries = []
    dir_mtimes = {}
    for p in sorted(root.rglob('*')):
        st = p.lstat()
        kind = 'dir' if stat.S_ISDIR(st.st_mode) else ('link' if stat.S_ISLNK(st.st_mode) else 'file')
        digest = hashlib.sha256(p.read_bytes()).hexdigest() if kind == 'file' else ''
        rel = p.relative_to(root).as_posix()
        if kind == 'dir':
            dir_mtimes[rel] = int(st.st_mtime)
        entries.append((rel, kind, stat.S_IMODE(st.st_mode), st.st_size,
                        int(st.st_mtime) if kind == 'file' else None, digest))
    return entries, dir_mtimes


class Checks(unittest.TestCase):
    def run_case(self, additions=(), mutation=None, package_transform=None,
                 inner_transform=None, package_bytes=None, stage_seed=()):
        """Build a synthetic package, run the checker and describe the result.

        package_transform/inner_transform rewrite the outer/inner layer bytes
        (truncated or corrupted streams), package_bytes replaces the outer
        layer outright, and stage_seed pre-creates content in the caller's
        stage as (relative path, bytes or None for a directory) pairs.
        """
        hooks = ['main', 'common', 'install_init', 'install_callback', 'upgrade_init',
                 'upgrade_callback', 'uninstall_init', 'uninstall_callback', 'config_init', 'config_callback']
        outer = [file('manifest', b'version = 1.2.3-1\n')]
        outer += [file('cmd/' + name, b'#!/bin/bash\n', 0o755) for name in hooks]
        outer += [file(name) for name in ('config/privilege', 'config/resource', 'ICON.PNG', 'ICON_256.PNG')]
        app = [file('server/bin/agker', b'not-executed', 0o755), file('server/lib/libatomic.so.1'), file('ui/config')]
        app += [file('server/dist/' + name) for name in ('index.html', 'app.js', 'style.css', 'message-view.js', 'workspace-view.js', 'conversation-feed.js', 'task-view.js', 'lib/model-manager.js', 'lib/panel-resize.js', 'lib/appearance.js', 'lib/collaboration-view.js', 'collaboration.css', 'lib/mobile.js', 'mobile.css', 'vendor/marked.js', 'vendor/purify.js')]
        app += list(additions)
        if mutation:
            app = mutation(app)
        inner = archive(app)
        if inner_transform:
            inner = inner_transform(inner)
        outer.append(file('app.tgz', inner))
        with tempfile.TemporaryDirectory(prefix='agker-package-negative-') as temporary:
            base = Path(temporary)
            package = base / 'agker-1.2.3-1-x86.fpk'
            if package_bytes is not None:
                package.write_bytes(package_bytes)
            else:
                layer = archive(outer)
                if package_transform:
                    layer = package_transform(layer)
                package.write_bytes(layer)
            stage = base / 'stage'
            stage.mkdir()
            for name, content in stage_seed:
                seeded = stage / name
                if content is None:
                    seeded.mkdir(parents=True, exist_ok=True)
                else:
                    seeded.parent.mkdir(parents=True, exist_ok=True)
                    seeded.write_bytes(content)
            result = subprocess.run([sys.executable, '-I', str(ROOT / 'scripts/check-package.py'), str(package), str(stage)],
                                    capture_output=True, text=True)
            return {
                'result': result,
                # The temp package path differs per run; compare messages without it.
                'stdout': result.stdout.replace(str(package), '<package>'),
                'stderr': result.stderr.replace(str(package), '<package>'),
                'tree': snapshot(stage)[0] if stage.exists() else [],
                'dir_mtimes': snapshot(stage)[1] if stage.exists() else {},
                'entries': sorted(p.relative_to(base).as_posix() for p in base.rglob('*')),
            }

    def run_check(self, additions=(), mutation=None):
        return self.run_case(additions, mutation)['result']

    def check_rejected(self, additions=(), mutation=None, expected=''):
        result = self.run_check(additions, mutation)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(expected, result.stderr)

    def modes_of(self, case):
        return {entry[0]: entry[2] for entry in case['tree']}

    def unpack_both_ways(self, rows):
        """Run the checker's own unpack() with the native and the explicit
        implementation and return a comparable outcome for each."""
        checker = load_checker()
        outcomes = {}
        with tempfile.TemporaryDirectory(prefix='agker-filter-compare-') as temporary:
            base = Path(temporary)
            source = base / 'layer.tar.gz'
            source.write_bytes(archive(rows))
            for label, native in (('native', True), ('explicit', False)):
                target = base / label
                try:
                    checker.unpack(source, target, [], native=native)
                except Exception as error:  # noqa: BLE001 - outcome comparison only
                    outcomes[label] = ('error', type(error).__name__)
                    continue
                entries, dir_mtimes = snapshot(target)
                outcomes[label] = ('ok', entries, dir_mtimes)
        return outcomes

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

    def test_nested_traversal_is_rejected_before_extraction(self):
        self.check_rejected([file('server/../../escape')], expected='Unsafe archive path')

    def test_absolute_path_is_rejected_before_extraction(self):
        self.check_rejected([file('/etc/evil')], expected='Unsafe archive path')

    def test_backslash_path_is_rejected_before_extraction(self):
        self.check_rejected([file('server\\evil')], expected='Unsafe archive path')

    def test_windows_drive_and_unc_names_are_rejected_before_extraction(self):
        # Drive-relative, drive-absolute and UNC names must not depend on the
        # host's path semantics: the pre-pass rejects them on every platform.
        for name in ('C:evil', 'C:/evil', 'c:evil', '//server/share/evil'):
            with self.subTest(name=name):
                self.check_rejected([file(name)], expected='Unsafe archive path')

    def test_symlink_is_rejected_before_extraction(self):
        self.check_rejected([('server/link', b'', 0o777, tarfile.SYMTYPE)], expected='links/devices')

    def test_hardlink_is_rejected_before_extraction(self):
        self.check_rejected([('server/hard', b'', 0o644, tarfile.LNKTYPE)], expected='links/devices')

    def test_device_member_is_rejected_before_extraction(self):
        self.check_rejected([('server/dev', b'', 0o644, tarfile.CHRTYPE)], expected='links/devices')

    def test_fifo_member_is_rejected_before_extraction(self):
        self.check_rejected([('server/fifo', b'', 0o644, tarfile.FIFOTYPE)], expected='links/devices')

    def test_duplicate_is_rejected_before_extraction(self):
        self.check_rejected([file('server/bin/agker')], expected='Duplicate archive entry')

    def test_rejected_archive_writes_nothing_outside_the_stage(self):
        for additions in ([file('../escape')], [file('server/../../escape')], [file('/etc/evil')],
                          [('server/link', b'', 0o777, tarfile.SYMTYPE)]):
            with self.subTest(additions=additions):
                case = self.run_case(additions)
                self.assertNotEqual(case['result'].returncode, 0, case['result'].stdout)
                leaked = [name for name in case['entries'] if name.rsplit('/', 1)[-1] in ('escape', 'evil')]
                self.assertEqual(leaked, [])

    def test_rejected_archive_leaves_no_partial_extraction(self):
        # A rejected archive must leave nothing behind, including the outer
        # layer that was already extracted when the inner layer was rejected.
        cases = (
            [file('server/.env')],
            [file('server/data/agker.db')],
            [file('server/unexpected.txt', b'-----BEGIN OPENSSH PRIVATE KEY-----')],
            [file('../escape')],
            [file('C:evil')],
            [('server/link', b'', 0o777, tarfile.SYMTYPE)],
        )
        for additions in cases:
            with self.subTest(additions=additions):
                case = self.run_case(additions)
                self.assertNotEqual(case['result'].returncode, 0, case['result'].stdout)
                leftovers = [name for name in case['entries'] if name.startswith('stage/')]
                self.assertEqual(leftovers, [], case['entries'])

    NODE_BINARIES = ('bin/node', 'bin/npm', 'bin/npx')

    def bundled_node(self, modes=None):
        rows = []
        for name in self.NODE_BINARIES:
            mode = 0o755 if modes is None else modes.get(name, 0o755)
            rows.append(file('server/node/' + name, b'runtime', mode))
        return rows

    def assert_no_stage_leftovers(self, case):
        leftovers = [name for name in case['entries'] if name.startswith('stage/')]
        self.assertEqual(leftovers, [], case['entries'])

    def test_bundled_node_runtime_is_accepted(self):
        # A complete bundled runtime passes; a package without server/node is
        # unaffected, which test_complete_synthetic_archive_is_accepted covers.
        case = self.run_case(self.bundled_node())
        self.assertEqual(case['result'].returncode, 0, case['result'].stderr)
        self.assertIn('PASS ', case['result'].stdout)

    def test_incomplete_bundled_node_runtime_is_rejected(self):
        for missing in self.NODE_BINARIES:
            with self.subTest(missing=missing):
                rows = [row for row in self.bundled_node()
                        if row[0] != 'server/node/' + missing]
                self.check_rejected(rows,
                                    expected='Missing/empty required file: server/node/' + missing)

    def test_non_executable_bundled_node_binary_is_rejected(self):
        for name in self.NODE_BINARIES:
            with self.subTest(name=name):
                self.check_rejected(self.bundled_node({name: 0o644}),
                                    expected='Missing executable mode: server/node/' + name)

    def test_empty_bundled_node_directory_is_rejected(self):
        self.check_rejected([directory('server/node/')],
                            expected='Missing/empty required file: server/node/bin/node')

    def test_truncated_outer_stream_leaves_no_partial_extraction(self):
        # A layer cut into its tar data cannot be read: tarfile.open()/
        # getmembers() raise errors outside a tar-only tuple (EOFError,
        # zlib.error, ...), and cleanup still has to run.
        transforms = {
            'half': lambda data: data[:len(data) // 2],
            'header': lambda data: data[:8],
        }
        for label, transform in transforms.items():
            with self.subTest(cut=label):
                case = self.run_case(package_transform=transform)
                self.assertNotEqual(case['result'].returncode, 0, case['result'].stdout)
                self.assert_no_stage_leftovers(case)

    def test_corrupt_outer_stream_leaves_no_partial_extraction(self):
        def corrupt(data):
            # Byte 10 is the first deflate byte after the gzip header: flipping
            # it makes the stream undecodable instead of merely different.
            return data[:10] + bytes([data[10] ^ 0xFF]) + data[11:]

        cases = (
            ('corrupt-deflate', {'package_transform': corrupt}),
            ('not-an-archive', {'package_bytes': b'not a tar layer at all'}),
        )
        for label, kwargs in cases:
            with self.subTest(case=label):
                case = self.run_case(**kwargs)
                self.assertNotEqual(case['result'].returncode, 0, case['result'].stdout)
                self.assert_no_stage_leftovers(case)

    def test_truncated_inner_stream_leaves_no_partial_extraction(self):
        # The outer layer is already extracted when the inner layer fails, so
        # cleanup has to remove both directories this run created.
        case = self.run_case(inner_transform=lambda data: data[:len(data) // 2])
        self.assertNotEqual(case['result'].returncode, 0, case['result'].stdout)
        self.assert_no_stage_leftovers(case)

    def test_truncated_gzip_trailer_never_leaves_a_partial_extraction(self):
        # Dropping only the gzip trailer is not a broken layer: tarfile stops
        # reading at the end-of-archive marker and never verifies the trailer,
        # so the checker legitimately accepts the complete tar. Whichever way
        # the run ends, a failure must leave nothing behind in the stage.
        for label, kwargs in (
            ('outer', {'package_transform': lambda data: data[:-1]}),
            ('inner', {'inner_transform': lambda data: data[:-1]}),
        ):
            with self.subTest(layer=label):
                case = self.run_case(**kwargs)
                if case['result'].returncode != 0:
                    self.assert_no_stage_leftovers(case)
                else:
                    self.assertIn('PASS ', case['result'].stdout)

    def test_pre_existing_stage_content_survives_a_failed_run(self):
        seed = (('keep.txt', b'keep'), ('unrelated', None), ('unrelated/nested.txt', b'nested'))
        cases = (
            ('rejected-member', {'additions': [file('server/.env')]}),
            ('not-an-archive', {'package_bytes': b'not a tar layer at all'}),
            ('truncated-outer', {'package_transform': lambda data: data[:len(data) // 2]}),
            ('truncated-inner', {'inner_transform': lambda data: data[:len(data) // 2]}),
        )
        for label, kwargs in cases:
            with self.subTest(case=label):
                case = self.run_case(stage_seed=seed, **kwargs)
                self.assertNotEqual(case['result'].returncode, 0, case['result'].stdout)
                for name in ('stage/keep.txt', 'stage/unrelated', 'stage/unrelated/nested.txt'):
                    self.assertIn(name, case['entries'])
                self.assertNotIn('stage/outer', case['entries'])
                self.assertNotIn('stage/app', case['entries'])

    def test_pre_existing_target_directory_is_never_removed(self):
        # unpack() uses mkdir() without exist_ok, so an existing stage/outer is
        # never registered in `created` and cleanup must leave it untouched.
        case = self.run_case(stage_seed=(('outer/keep.txt', b'keep'),),
                             package_bytes=b'not a tar layer at all')
        self.assertNotEqual(case['result'].returncode, 0, case['result'].stdout)
        self.assertIn('stage/outer', case['entries'])
        self.assertIn('stage/outer/keep.txt', case['entries'])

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

    def test_missing_collaboration_or_mobile_is_rejected(self):
        for asset in ('lib/collaboration-view.js', 'collaboration.css', 'lib/mobile.js', 'mobile.css'):
            with self.subTest(asset=asset):
                self.check_rejected(mutation=lambda rows: [r for r in rows if r[0] != 'server/dist/' + asset], expected='Missing/empty required file')

    def test_directory_member_and_nested_file_are_accepted(self):
        case = self.run_case([directory('server/extra/'), file('server/extra/note.txt')])
        self.assertEqual(case['result'].returncode, 0, case['result'].stderr)
        self.assertIn('PASS ', case['result'].stdout)
        self.assertIn(('app/server/extra/note.txt', 'file'), [(e[0], e[1]) for e in case['tree']])
        # The archive directory is fixed up after its contents, like extractall.
        self.assertEqual(case['dir_mtimes']['app/server/extra'], 0)

    def test_permissions_follow_the_data_filter_rules(self):
        # data_filter: strip high bits and group/other write, clear exec when the
        # owner cannot execute, and always keep owner read/write.
        expected = {
            'server/mode-4755.bin': 0o755,
            'server/mode-777.bin': 0o755,
            'server/mode-666.bin': 0o644,
            'server/mode-600.bin': 0o600,
            'server/mode-400.bin': 0o600,
        }
        case = self.run_case([file(name, b'x', mode) for name, mode in (
            ('server/mode-4755.bin', 0o4755),
            ('server/mode-777.bin', 0o777),
            ('server/mode-666.bin', 0o666),
            ('server/mode-600.bin', 0o600),
            ('server/mode-400.bin', 0o400),
        )])
        self.assertEqual(case['result'].returncode, 0, case['result'].stderr)
        modes = self.modes_of(case)
        for name, mode in expected.items():
            with self.subTest(name=name):
                self.assertEqual(modes['app/' + name], mode)

    def test_native_and_explicit_unpack_agree(self):
        if not native_filter_available():
            self.skipTest('this interpreter has no tarfile data filter to compare against')
        accepted = {
            'plain': [file('server/bin/agker', b'x', 0o755)],
            'directories': [directory('server/extra/'), file('server/extra/note.txt')],
            'modes': [file('server/mode-4755.bin', b'x', 0o4755), file('server/mode-666.bin', b'x', 0o666)],
            'nested': [file('server/a/b/c/deep.txt', b'deep')],
        }
        for label, rows in accepted.items():
            with self.subTest(case=label):
                outcomes = self.unpack_both_ways(rows)
                self.assertEqual(outcomes['native'][0], 'ok', label)
                self.assertEqual(outcomes['explicit'][0], 'ok', label)
                self.assertEqual(outcomes['native'][1], outcomes['explicit'][1], label)
                self.assertEqual(outcomes['native'][2], outcomes['explicit'][2], label)
        rejected = {
            'traversal': [file('../escape')],
            'nested-traversal': [file('server/../../escape')],
            'absolute': [file('/etc/evil')],
            'backslash': [file('server\\evil')],
            'drive': [file('C:evil')],
            'unc': [file('//server/share/evil')],
            'symlink': [('server/link', b'', 0o777, tarfile.SYMTYPE)],
            'hardlink': [('server/hard', b'', 0o644, tarfile.LNKTYPE)],
            'device': [('server/dev', b'', 0o644, tarfile.CHRTYPE)],
            'fifo': [('server/fifo', b'', 0o644, tarfile.FIFOTYPE)],
            'duplicate': [file('server/bin/agker'), file('server/bin/agker')],
            'forbidden-name': [file('server/.env')],
            'forbidden-component': [file('server/sessions/id.json')],
            'private-key': [file('server/note.txt', b'-----BEGIN OPENSSH PRIVATE KEY-----')],
        }
        for label, rows in rejected.items():
            with self.subTest(case=label):
                outcomes = self.unpack_both_ways(rows)
                self.assertEqual(outcomes['native'][0], 'error', label)
                self.assertEqual(outcomes['explicit'][0], 'error', label)

    def test_explicit_filter_agrees_with_native_filter_on_names(self):
        if not native_filter_available():
            self.skipTest('this interpreter has no tarfile data filter to compare against')
        checker = load_checker()

        def outcome(function, member, dest):
            try:
                filtered = function(member, str(dest))
            except Exception:  # noqa: BLE001 - decision comparison only
                return ('reject',)
            resolved = os.path.realpath(os.path.join(str(dest), filtered.name.rstrip('/')))
            return ('accept', resolved, filtered.mode)

        with tempfile.TemporaryDirectory(prefix='agker-filter-names-') as temporary:
            dest = Path(temporary) / 'dest'
            dest.mkdir()
            cases = (
                ('plain.txt', tarfile.REGTYPE, 0o644),
                ('server/bin/agker', tarfile.REGTYPE, 0o755),
                ('a/../b.txt', tarfile.REGTYPE, 0o644),
                ('../escape', tarfile.REGTYPE, 0o644),
                ('/etc/evil', tarfile.REGTYPE, 0o644),
                ('./nested.txt', tarfile.REGTYPE, 0o600),
                ('server\\evil', tarfile.REGTYPE, 0o644),
                ('dir/', tarfile.DIRTYPE, 0o755),
            )
            for name, kind, mode in cases:
                with self.subTest(name=name):
                    member = tarfile.TarInfo(name)
                    member.mode = mode
                    member.type = kind
                    native = outcome(tarfile.data_filter, member, dest)
                    explicit = outcome(checker.explicit_data_filter, member, dest)
                    self.assertEqual(native, explicit, name)

    def test_explicit_filter_rejects_a_link_named_after_the_destination(self):
        # Documented, intentional deviation: stricter than CPython 3.12.0.
        # Unreachable in production because unpack() rejects every link member
        # before the filter runs.
        checker = load_checker()
        with tempfile.TemporaryDirectory(prefix='agker-filter-link-') as temporary:
            dest = Path(temporary) / 'dest'
            dest.mkdir()
            member = tarfile.TarInfo('.')
            member.mode = 0o777
            member.type = tarfile.SYMTYPE
            member.linkname = 'inner'
            with self.assertRaises(ValueError):
                checker.explicit_data_filter(member, dest)

    def test_explicit_filter_rejects_windows_drive_names_on_every_platform(self):
        # CPython's data_filter accepts 'C:evil' on POSIX and rejects it on
        # Windows; the explicit filter rejects it everywhere so the gate's
        # behaviour does not depend on the host.
        checker = load_checker()
        with tempfile.TemporaryDirectory(prefix='agker-filter-drive-') as temporary:
            dest = Path(temporary) / 'dest'
            dest.mkdir()
            for name in ('C:evil', 'C:/evil', 'c:evil'):
                with self.subTest(name=name):
                    member = tarfile.TarInfo(name)
                    member.mode = 0o644
                    member.type = tarfile.REGTYPE
                    with self.assertRaises(ValueError):
                        checker.explicit_data_filter(member, dest)


if __name__ == '__main__':
    unittest.main()

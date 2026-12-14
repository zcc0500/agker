#!/usr/bin/env python3
"""Inspect two tar layers without executing packaged files. Fail closed on links.

Boundary and cleanup contract
-----------------------------
* Every member is validated before anything is written: inspection budget, path
  safety (absolute, '..', backslash and Windows drive/UNC forms), member type
  (regular files and directories only), duplicate entries, forbidden
  runtime/secret path components and private-key content. A rejected archive
  therefore never reaches the filesystem at all.
* Extraction is still confined to the destination by an explicit
  reimplementation of `tarfile.data_filter` on interpreters that have no
  extraction filters (fnOS ships Python 3.11.2);
  `scripts/test-package-check.py` proves it matches CPython's own filter.
* This script writes only inside the stage directory it is given. `unpack()`
  registers each directory it creates immediately after `target.mkdir()`
  succeeds, and `main()` removes exactly those directories for every failure -
  including `tarfile.open()` errors and corrupt or truncated compressed
  streams (`EOFError`, `zlib.error`, ...) - so a failed run leaves no partially
  extracted archive behind. A path that already exists is never registered and
  therefore never removed, so pre-existing stage content always survives. The
  stage directory itself belongs to the caller (`scripts/package-check.sh`
  creates it with mktemp and removes it from an EXIT trap).
* There is no environment or argv switch for the extraction path: production
  always uses the interpreter's own data filter when it exists and the explicit
  implementation otherwise. The `native` argument of `unpack`/
  `extract_members` exists only so the test suite can run both implementations
  side by side; no production caller passes it.
"""
import copy
import hashlib
import inspect
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
import tarfile
import warnings

MAX_BYTES = 2 * 1024**3
CONTENT_SCAN_LIMIT = 4 * 1024**2
FORBIDDEN_NAMES = frozenset((
    'id_rsa', 'id_ed25519', 'credentials.json', 'auth.json', 'sessions',
    'session', '.ssh', '.git', 'devcert', 'npm-global', 'agker.pid',
    'sessions.json', 'sessions.jsonl', 'history.jsonl', 'tokens.json',
))
PRIVATE_KEY_PATTERNS = (
    rb'-----BEGIN PRIVATE KEY-----',
    rb'-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )PRIVATE KEY-----',
)
# 'C:evil', 'C:/evil' and 'c:evil' are drive-relative or drive-absolute on
# Windows; POSIX would treat them as ordinary names, so reject them everywhere
# instead of depending on the host's path semantics.
WINDOWS_DRIVE = re.compile(r'^[A-Za-z]:')


def native_data_filter_supported():
    """True when this interpreter has tarfile's extraction filters.

    Both `extractall(filter=...)` and `tarfile.data_filter` were added in
    Python 3.11.4 / 3.12. fnOS ships Python 3.11.2, which has neither, so the
    rules are applied explicitly there instead of being dropped.
    """
    if not hasattr(tarfile, 'data_filter'):
        return False
    try:
        return 'filter' in inspect.signature(tarfile.TarFile.extractall).parameters
    except (TypeError, ValueError):
        return False


NATIVE_DATA_FILTER = native_data_filter_supported()


def forbidden_name(low):
    """Shared name rule: used both before extraction and by the tree scan."""
    return (low == '.env' or low.startswith('.env.') or low in FORBIDDEN_NAMES
            or re.search(r'\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$', low)
            or low.endswith(('.key', '.pem', '.p12', '.pfx', '.ccache')))


def forbidden_member_path(path):
    """Every component is checked, not only the basename: scan() also rejects
    directories that only exist as a prefix of another member's name."""
    return any(forbidden_name(part.lower()) for part in path.parts)


def has_private_key(data):
    return any(re.search(pattern, data) for pattern in PRIVATE_KEY_PATTERNS)


def explicit_data_filter(member, dest_path):
    """Explicit equivalent of tarfile.data_filter for interpreters without it.

    Mirrors CPython 3.12's `_get_filtered_attrs(member, dest_path,
    for_data=True)` plus `data_filter`: destination containment, permission
    limiting, ignored ownership, link-target containment and special-file
    rejection. It returns the member itself when nothing changes, like
    `data_filter` does.

    Documented deviations from CPython 3.12.0, all of them stricter and all of
    them unreachable in production because `unpack()` rejects every name
    containing '..', every absolute/backslash/drive name and every member that
    is not a regular file or directory before this function is called:

    * names containing a '..' component are normalized before the containment
      check, so extraction cannot create the stray intermediate directory that
      CPython's unnormalized name would create;
    * link targets are normalized before the absolute/drive check;
    * a link whose name resolves to the destination directory itself is
      rejected, because it would redirect every later member.
    """
    new_attrs = {}
    name = member.name
    dest = os.path.realpath(dest_path)
    # Strip leading separators, exactly as CPython does.
    if name.startswith(('/', os.sep)):
        name = new_attrs['name'] = member.path.lstrip('/' + os.sep)
    if '..' in name.replace(os.sep, '/').split('/'):
        # Directories are created from the name as given, so a name that leaves
        # the destination part-way through must be normalized first.
        normalized = os.path.normpath(name)
        if normalized != name:
            name = new_attrs['name'] = normalized
    if os.path.isabs(name) or os.path.splitdrive(name)[0] or WINDOWS_DRIVE.match(name):
        raise ValueError('Unsafe archive path: ' + member.name)
    target_path = os.path.realpath(os.path.join(dest, name))
    if os.path.commonpath([target_path, dest]) != dest:
        raise ValueError('Unsafe archive path: ' + member.name)
    # A link named after the destination itself would redirect later members.
    if (member.islnk() or member.issym()) and os.path.normpath(name) == os.curdir:
        raise ValueError('Unsafe archive path: ' + member.name)
    mode = member.mode
    if mode is not None:
        # Strip high bits & group/other write bits.
        mode = mode & 0o755
        if member.isreg() or member.islnk():
            if not mode & 0o100:
                mode &= ~0o111
            # Ensure owner can read & write.
            mode |= 0o600
        elif member.isdir() or member.issym():
            # Ignore mode for directories & symlinks.
            mode = None
        else:
            raise ValueError('Archive links/devices are forbidden: ' + member.name)
        if mode != member.mode:
            new_attrs['mode'] = mode
    # Ignore ownership for 'data'.
    for attribute in ('uid', 'gid', 'uname', 'gname'):
        if getattr(member, attribute, None) is not None:
            new_attrs[attribute] = None
    if member.islnk() or member.issym():
        normalized = os.path.normpath(member.linkname)
        if normalized != member.linkname:
            new_attrs['linkname'] = normalized
        if os.path.isabs(normalized) or os.path.splitdrive(normalized)[0]:
            raise ValueError('Archive links/devices are forbidden: ' + member.name)
        if member.issym():
            link_dir = os.path.dirname(name.rstrip('/' + os.sep))
            link_target = os.path.join(dest, link_dir, normalized)
        else:
            link_target = os.path.join(dest, normalized)
        link_target = os.path.realpath(link_target)
        if os.path.commonpath([link_target, dest]) != dest:
            raise ValueError('Archive links/devices are forbidden: ' + member.name)
    if not new_attrs:
        return member
    # 3.11.2 has no TarInfo.replace(); a shallow copy with the new attributes is
    # what replace(..., deep=False) produces.
    filtered = copy.copy(member)
    for attribute, value in new_attrs.items():
        setattr(filtered, attribute, value)
    return filtered


def handle_nonfatal(archive, error):
    """Mirror TarFile._handle_nonfatal_error (extract errors follow errorlevel).

    The checker never passes errorlevel to tarfile.open(), so the default (1)
    applies and these stay non-fatal, exactly as with the native filter.
    """
    if archive.errorlevel > 1:
        raise error


def apply_attrs(archive, tarinfo, path):
    """Apply mode and mtime like TarFile.chmod/utime, without ownership.

    `data_filter` drops uid/gid/uname/gname and this gate must never change
    ownership of anything it inspects, so chown is not called at all.
    """
    if tarinfo.mode is not None:
        try:
            os.chmod(path, tarinfo.mode)
        except OSError as error:
            handle_nonfatal(archive, tarfile.ExtractError('could not change mode'))
    mtime = tarinfo.mtime
    if mtime is not None and hasattr(os, 'utime'):
        try:
            os.utime(path, (mtime, mtime))
        except OSError as error:
            handle_nonfatal(archive, tarfile.ExtractError('could not change modification time'))


def member_path(target, name):
    """Where tarfile writes a member: TarFile._extract_member builds the same
    path (trailing separators stripped, '/' mapped to os.sep)."""
    return os.path.join(target, name.rstrip('/').replace('/', os.sep))


def extract_members(archive, members, target, native=None):
    """Extract the already validated members under the data filter's rules."""
    if native is None:
        native = NATIVE_DATA_FILTER
    if native:
        archive.extractall(target, members=members, filter='data')
        return
    directories = []
    # This path applies the data rules itself, so tarfile's "no filter argument"
    # deprecation warning (3.12+) does not apply to it.
    with warnings.catch_warnings():
        warnings.simplefilter('ignore', DeprecationWarning)
        for member in members:
            # Validate against the current filesystem state immediately before
            # this member is written: the same extraction-time boundary the
            # native filter has, so no member can be swapped between checking
            # and writing.
            filtered = explicit_data_filter(member, target)
            if filtered.isdir():
                directories.append(filtered)
            archive.extract(filtered, target, set_attrs=False)
            if not filtered.isdir():
                apply_attrs(archive, filtered, member_path(target, filtered.name))
        # Reverse sort directories, then fix up mode/mtime once contents exist.
        directories.sort(key=lambda a: a.name, reverse=True)
        for tarinfo in directories:
            dirpath = member_path(target, tarinfo.name)
            # Fail closed instead of skipping: a declared directory that is not a
            # directory here means the tree is not what the archive declared.
            if not stat.S_ISDIR(os.lstat(dirpath).st_mode):
                raise ValueError('Unexpected non-directory path: ' + tarinfo.name)
            apply_attrs(archive, tarinfo, dirpath)


def unpack(path, target, created, native=None):
    """Validate every member, then extract. Nothing is written before the
    whole archive has passed validation.

    `created` is required and receives `target` immediately after
    `target.mkdir()` succeeds, so the caller can remove exactly what this call
    created no matter where the failure comes from: `tarfile.open()` on a
    corrupt layer, a compressed stream that ends early, a rejected member or
    extraction itself. `mkdir()` deliberately has no `exist_ok`: a target that
    already exists belongs to the caller, is never registered and is never
    removed by cleanup.
    """
    target.mkdir()
    created.append(target)
    with tarfile.open(path) as archive:
        members = archive.getmembers()
        if len(members) > 100000 or sum(m.size for m in members) > MAX_BYTES:
            raise ValueError('Archive exceeds inspection budget')
        names = set()
        for member in members:
            p = PurePosixPath(member.name)
            if (p.is_absolute() or '..' in p.parts or '\\' in member.name
                    or WINDOWS_DRIVE.match(member.name)):
                raise ValueError('Unsafe archive path: ' + member.name)
            if not member.isdir() and not member.isfile():
                raise ValueError('Archive links/devices are forbidden: ' + member.name)
            if p in names:
                raise ValueError('Duplicate archive entry: ' + member.name)
            names.add(p)
            if forbidden_member_path(p):
                raise ValueError('Forbidden runtime/secret path: ' + member.name)
            if member.isfile() and member.size < CONTENT_SCAN_LIMIT:
                stream = archive.extractfile(member)
                if stream is not None:
                    with stream:
                        if has_private_key(stream.read()):
                            raise ValueError('Private key content: ' + member.name)
        extract_members(archive, members, target, native)


def require(root, name, executable=False):
    p = root / name
    if not p.is_file() or p.stat().st_size == 0:
        raise ValueError('Missing/empty required file: ' + name)
    if executable and p.stat().st_mode & 0o111 == 0:
        raise ValueError('Missing executable mode: ' + name)
    return p


def scan(root):
    """Defence in depth over the extracted tree; unpack() already applied the
    same name and content rules before anything was written."""
    count = 0
    for p in root.rglob('*'):
        rel = p.relative_to(root)
        if forbidden_name(p.name.lower()):
            raise ValueError('Forbidden runtime/secret path: ' + str(rel))
        if p.is_file():
            count += 1
            if p.stat().st_size < CONTENT_SCAN_LIMIT and has_private_key(p.read_bytes()):
                raise ValueError('Private key content: ' + str(rel))
    return count


def inspect_package(package, stage, created):
    outer, app = stage / 'outer', stage / 'app'
    unpack(package, outer, created)
    scan(outer)
    manifest = require(outer, 'manifest').read_text()
    versions = re.findall(r'^version\s*=\s*(\S+)\s*$', manifest, re.M)
    if len(versions) != 1 or not re.fullmatch(r'\d+\.\d+\.\d+(?:-\d+)?', versions[0]):
        raise ValueError('Missing/invalid manifest version')
    version = versions[0]
    named = re.fullmatch(r'agker-(.+)-x86\.fpk', package.name)
    if named and named[1] != version:
        raise ValueError('Filename/manifest version mismatch')
    for hook in ('main', 'common', 'install_init', 'install_callback', 'upgrade_init', 'upgrade_callback', 'uninstall_init', 'uninstall_callback', 'config_init', 'config_callback'):
        require(outer, 'cmd/' + hook, executable=True)
    for name in ('config/privilege', 'config/resource', 'ICON.PNG', 'ICON_256.PNG'):
        require(outer, name)
    unpack(require(outer, 'app.tgz'), app, created)
    files = scan(app)
    require(app, 'server/bin/agker', executable=True)
    require(app, 'server/lib/libatomic.so.1')
    require(app, 'ui/config')
    for name in ('index.html', 'app.js', 'style.css', 'message-view.js', 'workspace-view.js', 'conversation-feed.js', 'task-view.js', 'lib/model-manager.js', 'lib/panel-resize.js', 'lib/appearance.js', 'lib/collaboration-view.js', 'collaboration.css', 'lib/mobile.js', 'mobile.css', 'vendor/marked.js', 'vendor/purify.js'):
        require(app, 'server/dist/' + name)
    info_path = app / 'server/build-info.json'
    if info_path.exists():
        info = json.loads(info_path.read_text())
        if require(app, 'server/VERSION').read_text().strip() != version:
            raise ValueError('VERSION/manifest mismatch')
        if require(app, 'server/ASSET_STAMP').read_text().strip() != info['assetStamp']:
            raise ValueError('ASSET_STAMP/build-info mismatch')
        binary_hash = hashlib.sha256((app / 'server/bin/agker').read_bytes()).hexdigest()
        if info.get('binarySha256') != binary_hash:
            raise ValueError('Binary SHA256/build-info mismatch')
        if info['version'] != version or not info['assetStamp'].startswith(version + '-'):
            raise ValueError('Build-info/manifest version mismatch')
        assets = app / 'server/dist'
        pattern = re.compile(r'''["']([^"'\s<>]+\.(?:js|mjs|css)(?:\?[^"'\s<>]*)?)["']''')
        for p in assets.rglob('*'):
            if p.suffix not in ('.html', '.js', '.mjs', '.css'):
                continue
            for url in pattern.findall(p.read_text()):
                if re.match(r'^[a-zA-Z][\w+.-]*:', url) or url.startswith('//'):
                    continue
                clean, _, query = url.partition('?')
                dest = (assets / clean.lstrip('/') if clean.startswith('/') else p.parent / clean).resolve()
                if not dest.is_relative_to(assets.resolve()) or not dest.is_file() or query != 'v=' + info['assetStamp']:
                    raise ValueError('Missing/unstamped local asset: ' + url)
    else:
        print('WARN legacy package: no build-info/cache stamp (not upgrade-cache verified)')
    # A package that ships a bundled Node runtime must ship a complete one:
    # bin/node, bin/npm and bin/npx are all required and must stay executable.
    if (app / 'server/node').exists():
        for name in ('bin/node', 'bin/npm', 'bin/npx'):
            require(app, 'server/node/' + name, executable=True)
    print(f'PASS {package}: version={version} files={files} size={package.stat().st_size} bytes')


def cleanup(created):
    """Remove only the directories this run created inside the caller's stage.

    Returns the paths that could not be removed so the failure message reports
    a leftover instead of hiding it.
    """
    leftovers = []
    for path in created:
        try:
            shutil.rmtree(path)
        except FileNotFoundError:
            continue
        except OSError:
            leftovers.append(str(path))
    return leftovers


def main(argv):
    if len(argv) != 3:
        sys.exit('usage: check-package.py PACKAGE STAGE')
    package = Path(argv[1]).resolve()
    stage = Path(argv[2]).resolve()
    created = []
    try:
        inspect_package(package, stage, created)
    except BaseException as error:
        # Cleanup runs for every failure, not only the documented ones: a
        # corrupt or truncated layer fails inside tarfile.open()/getmembers()
        # with errors that no tar-only tuple covers (EOFError, zlib.error,
        # gzip.BadGzipFile, ...).
        leftovers = cleanup(created)
        if not isinstance(error, Exception):
            # KeyboardInterrupt/SystemExit still clean up, then propagate.
            raise
        detail = str(error) or type(error).__name__
        message = f'FAIL {package}: {detail}'
        if leftovers:
            message += ' (could not remove ' + ', '.join(leftovers) + ')'
        sys.exit(message)


if __name__ == '__main__':
    main(sys.argv)

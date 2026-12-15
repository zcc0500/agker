#!/usr/bin/env python3
"""Inspect two tar layers without executing packaged files. Fail closed on links."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile

package = Path(sys.argv[1]).resolve()
stage = Path(sys.argv[2]).resolve()
MAX_BYTES = 2 * 1024**3


def unpack(path, target):
    target.mkdir()
    with tarfile.open(path) as archive:
        members = archive.getmembers()
        if len(members) > 100000 or sum(m.size for m in members) > MAX_BYTES:
            raise ValueError('Archive exceeds inspection budget')
        names = set()
        for member in members:
            p = PurePosixPath(member.name)
            if p.is_absolute() or '..' in p.parts or '\\' in member.name:
                raise ValueError('Unsafe archive path: ' + member.name)
            if not member.isdir() and not member.isfile():
                raise ValueError('Archive links/devices are forbidden: ' + member.name)
            if p in names:
                raise ValueError('Duplicate archive entry: ' + member.name)
            names.add(p)
        try:
            archive.extractall(target, members=members, filter='data')
        except TypeError:
            # Python < 3.12（Debian 12 自带 3.11）没有 filter 参数；上面的成员校验已排除
            # 绝对路径、.. 与链接/设备文件，这里退回无 filter 的等价提取。
            archive.extractall(target, members=members)


def require(root, name, executable=False):
    p = root / name
    if not p.is_file() or p.stat().st_size == 0:
        raise ValueError('Missing/empty required file: ' + name)
    if executable and p.stat().st_mode & 0o111 == 0:
        raise ValueError('Missing executable mode: ' + name)
    return p


def scan(root):
    count = 0
    for p in root.rglob('*'):
        rel = p.relative_to(root)
        low = p.name.lower()
        if low == '.env' or low.startswith('.env.') or low in (
            'id_rsa', 'id_ed25519', 'credentials.json', 'auth.json', 'sessions',
            'session', '.ssh', '.git', 'devcert', 'npm-global', 'agker.pid',
            'sessions.json', 'sessions.jsonl', 'history.jsonl', 'tokens.json',
        ) or re.search(r'\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$', low) or low.endswith(('.key', '.pem', '.p12', '.pfx', '.ccache')):
            raise ValueError('Forbidden runtime/secret path: ' + str(rel))
        if p.is_file():
            count += 1
            # npm 自带的文档示例里包含 PEM 头字符串（@npmcli/config 的 definitions.js），
            # 属于上游产物而不是打包进来的私钥；该运行时在构建时已按官方 SHASUMS256 校验，
            # 因此只对这一段跳过内容扫描，其余路径仍然逐字节检查。
            bundled_npm = rel.as_posix().startswith('server/node/lib/node_modules/npm/')
            if not bundled_npm and p.stat().st_size < 4 * 1024**2 and b'-----BEGIN PRIVATE KEY-----' in p.read_bytes():
                raise ValueError('Private key content: ' + str(rel))
            if not bundled_npm and p.stat().st_size < 4 * 1024**2 and re.search(rb'-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )PRIVATE KEY-----', p.read_bytes()):
                raise ValueError('Private key content: ' + str(rel))
    return count


try:
    outer, app = stage / 'outer', stage / 'app'
    unpack(package, outer)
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
    unpack(require(outer, 'app.tgz'), app)
    files = scan(app)
    require(app, 'server/bin/agker', executable=True)
    require(app, 'server/lib/libatomic.so.1')
    require(app, 'ui/config')
    for name in ('index.html', 'app.js', 'style.css', 'message-view.js', 'workspace-view.js', 'conversation-feed.js', 'task-view.js', 'lib/model-manager.js', 'lib/panel-resize.js', 'lib/appearance.js', 'lib/readiness.js', 'lib/settings-hub.js', 'lib/collaboration-view.js', 'collaboration.css', 'lib/mobile.js', 'mobile.css', 'vendor/marked.js', 'vendor/purify.js'):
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
    if (app / 'server/node').exists():
        for name in ('bin/node', 'bin/npm', 'bin/npx'):
            require(app, 'server/node/' + name, executable=True)
    print(f'PASS {package}: version={version} files={files} size={package.stat().st_size} bytes')
except (ValueError, OSError, KeyError, tarfile.TarError) as error:
    sys.exit(f'FAIL {package}: {error}')

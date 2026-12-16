/**
 * 极简 tar 读取器（ustar + GNU 长名 + pax path）与写入器（仅用于自测）。
 *
 * 为什么不调用系统 tar：包检查要在 Windows 的 CI runner 与本地都能跑，
 * 且我们**只读字节、不解包到磁盘**，避免解包造成的路径穿越/覆盖风险。
 */

const BLOCK = 512;

function cString(buffer, start, length) {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  return (end === -1 ? slice : slice.subarray(0, end)).toString('utf8');
}

function octalValue(buffer, start, length) {
  const text = cString(buffer, start, length).trim();
  if (text === '') {
    return 0;
  }
  const value = Number.parseInt(text, 8);
  return Number.isNaN(value) ? 0 : value;
}

export function isGzip(buffer) {
  return buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

/**
 * @returns {{path: string, type: 'file'|'dir'|'symlink'|'hardlink'|'other', typeflag: string,
 *            mode: number, size: number, data: Buffer}[]}
 */
export function readTar(buffer) {
  const entries = [];
  let offset = 0;
  let pendingName = null;
  let pendingLink = null;
  let paxPath = null;
  let zeroBlocks = 0;

  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) {
      zeroBlocks += 1;
      offset += BLOCK;
      if (zeroBlocks >= 2) {
        break;
      }
      continue;
    }
    zeroBlocks = 0;

    const name = cString(header, 0, 100);
    const mode = octalValue(header, 100, 8);
    const size = octalValue(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] === 0 ? 48 : header[156]);
    const linkname = cString(header, 157, 100);
    const prefix = cString(header, 345, 155);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > buffer.length) {
      throw new Error(`tar 记录被截断：${name}`);
    }
    const data = buffer.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (typeflag === 'L') {
      pendingName = cString(data, 0, data.length);
      continue;
    }
    if (typeflag === 'K') {
      pendingLink = cString(data, 0, data.length);
      continue;
    }
    if (typeflag === 'x' || typeflag === 'X') {
      for (const record of data.toString('utf8').split('\n')) {
        const match = /^\d+ path=([\s\S]*)$/.exec(record);
        if (match !== null) {
          paxPath = match[1];
        }
      }
      continue;
    }
    if (typeflag === 'g') {
      continue;
    }

    const resolvedName = paxPath ?? pendingName ?? (prefix === '' ? name : `${prefix}/${name}`);
    paxPath = null;
    pendingName = null;

    let type;
    if (typeflag === '0' || typeflag === '\0' || typeflag === '7') {
      type = 'file';
    } else if (typeflag === '5') {
      type = 'dir';
    } else if (typeflag === '2') {
      type = 'symlink';
    } else if (typeflag === '1') {
      type = 'hardlink';
    } else {
      type = 'other';
    }

    entries.push({
      path: resolvedName,
      type,
      typeflag,
      mode,
      size: type === 'file' ? size : 0,
      linkname: pendingLink ?? linkname,
      data: type === 'file' ? data : Buffer.alloc(0),
    });
    pendingLink = null;
  }
  return entries;
}

/** 仅用于自测构造样本包：支持 file / dir / symlink。 */
export function writeTar(entries) {
  const blocks = [];
  for (const entry of entries) {
    const body = entry.type === 'file' ? Buffer.from(entry.data ?? '', 'utf8') : Buffer.alloc(0);
    const header = Buffer.alloc(BLOCK, 0);
    const name = Buffer.from(entry.path, 'utf8');
    if (name.length > 100) {
      throw new Error(`自测样本路径过长：${entry.path}`);
    }
    name.copy(header, 0);
    const modeText = (entry.mode ?? (entry.type === 'file' ? 0o644 : 0o755)).toString(8).padStart(7, '0');
    header.write(modeText, 100, 8, 'utf8');
    header.write('0000000', 108, 8, 'utf8');
    header.write('0000000', 116, 8, 'utf8');
    header.write(body.length.toString(8).padStart(11, '0'), 124, 12, 'utf8');
    header.write('00000000000', 136, 12, 'utf8');
    header.write('        ', 148, 8, 'utf8');
    header.write(entry.type === 'dir' ? '5' : entry.type === 'symlink' ? '2' : '0', 156, 1, 'utf8');
    if (entry.type === 'symlink') {
      Buffer.from(entry.linkname ?? '', 'utf8').copy(header, 157);
    }
    header.write('ustar', 257, 6, 'utf8');
    header.write('00', 263, 2, 'utf8');
    let checksum = 0;
    for (const byte of header) {
      checksum += byte;
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
    blocks.push(header);
    if (body.length > 0) {
      blocks.push(body);
      const padding = (BLOCK - (body.length % BLOCK)) % BLOCK;
      if (padding > 0) {
        blocks.push(Buffer.alloc(padding, 0));
      }
    }
  }
  blocks.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(blocks);
}

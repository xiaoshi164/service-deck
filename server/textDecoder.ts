import { TextDecoder } from 'node:util';

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
const utf8LossyDecoder = new TextDecoder('utf-8', { fatal: false });
let gbDecoder: TextDecoder | null = null;
try {
  gbDecoder = new TextDecoder('gb18030');
} catch {
  gbDecoder = null;
}

function isUtf8CjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  );
}

export function decodeTextBytes(buf: Buffer | Uint8Array): string {
  if (buf.length === 0) return '';
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    const lossy = utf8LossyDecoder.decode(buf);
    let cjkCount = 0;
    let replacementCount = 0;
    for (const ch of lossy) {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp === 0xfffd) {
        replacementCount++;
      } else if (isUtf8CjkCodePoint(cp)) {
        cjkCount++;
      }
    }
    if (cjkCount >= 2 && cjkCount > replacementCount * 2) {
      return lossy;
    }
    return gbDecoder ? gbDecoder.decode(buf) : lossy;
  }
}

type LineEncodingMode = 'undecided' | 'utf8' | 'gb18030';

function isAllAscii(buf: Uint8Array): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] >= 0x80) return false;
  }
  return true;
}

function decodeWithMode(buf: Buffer | Uint8Array, mode: LineEncodingMode): string {
  if (buf.length === 0) return '';
  if (mode === 'gb18030') {
    return gbDecoder ? gbDecoder.decode(buf) : utf8LossyDecoder.decode(buf);
  }
  if (mode === 'utf8') {
    try {
      return utf8FatalDecoder.decode(buf);
    } catch {
      return utf8LossyDecoder.decode(buf);
    }
  }
  return decodeTextBytes(buf);
}

function trailingIncompleteUtf8Len(buf: Buffer): number {
  const len = buf.length;
  if (len === 0) return 0;
  let cont = 0;
  while (cont < 3 && cont < len && (buf[len - 1 - cont] & 0xc0) === 0x80) {
    cont++;
  }
  if (cont >= len) return 0;
  const leadIdx = len - 1 - cont;
  const lead = buf[leadIdx];
  let expected = 0;
  if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
  else return 0;
  const available = len - leadIdx;
  return available < expected ? available : 0;
}

function trailingIncompleteGb18030Len(buf: Uint8Array): number {
  let i = 0;
  const len = buf.length;
  while (i < len) {
    const b1 = buf[i];
    if (b1 <= 0x7f || b1 === 0x80 || b1 === 0xff) {
      i += 1;
      continue;
    }
    if (i + 1 >= len) {
      return 1;
    }
    const b2 = buf[i + 1];
    if (b2 >= 0x30 && b2 <= 0x39) {
      if (i + 2 >= len) {
        return 2;
      }
      const b3 = buf[i + 2];
      if (b3 >= 0x81 && b3 <= 0xfe) {
        if (i + 3 >= len) {
          return 3;
        }
        const b4 = buf[i + 3];
        if (b4 >= 0x30 && b4 <= 0x39) {
          i += 4;
          continue;
        }
      }
      i += 1;
      continue;
    }
    if ((b2 >= 0x40 && b2 <= 0x7e) || (b2 >= 0x80 && b2 <= 0xfe)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return 0;
}

function decideMidLineFlush(buf: Buffer): { mode: LineEncodingMode; flushLen: number } {
  const utf8Keep = trailingIncompleteUtf8Len(buf);
  const utf8FlushLen = Math.max(0, buf.length - utf8Keep);
  const prefix = buf.subarray(0, utf8FlushLen);

  if (isAllAscii(prefix)) {
    // Pure ASCII prefix is identical in UTF-8 and GB18030; defer locking until non-ASCII completes
    return { mode: 'undecided', flushLen: utf8FlushLen };
  }

  try {
    utf8FatalDecoder.decode(prefix);
    return { mode: 'utf8', flushLen: utf8FlushLen };
  } catch {
    const lossy = utf8LossyDecoder.decode(prefix);
    let cjkCount = 0;
    let replacementCount = 0;
    for (const ch of lossy) {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp === 0xfffd) replacementCount++;
      else if (isUtf8CjkCodePoint(cp)) cjkCount++;
    }
    if (cjkCount >= 2 && cjkCount > replacementCount * 2) {
      return { mode: 'utf8', flushLen: utf8FlushLen };
    }
    const gbKeep = trailingIncompleteGb18030Len(buf);
    return { mode: 'gb18030', flushLen: Math.max(0, buf.length - gbKeep) };
  }
}

/**
 * Streaming decoder for child-process stdout/stderr pipes that may emit
 * multi-byte UTF-8 (e.g. Chinese JSON from AI CLIs) or GB18030 (e.g. cmd.exe).
 * Buffers raw bytes until line boundaries (`\n`) — or valid multi-byte boundaries
 * for very long single lines — preserving cross-chunk encoding state so neither
 * UTF-8 nor GB18030 characters split across OS pipe chunks can be corrupted.
 */
export class StreamTextDecoder {
  private static readonly MAX_PENDING_WITHOUT_NEWLINE = 8192;
  private pending: Buffer = Buffer.alloc(0);
  private lineEncoding: LineEncodingMode = 'undecided';

  public push(chunk: Buffer | Uint8Array): string {
    if (chunk.length === 0) return '';
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.pending = this.pending.length === 0 ? incoming : Buffer.concat([this.pending, incoming]);

    let out = '';
    let start = 0;
    for (let i = 0; i < this.pending.length; i++) {
      if (this.pending[i] === 0x0a) {
        out += decodeWithMode(this.pending.subarray(start, i + 1), this.lineEncoding);
        this.lineEncoding = 'undecided';
        start = i + 1;
      }
    }
    if (start > 0) {
      this.pending = this.pending.subarray(start);
    }

    if (this.pending.length >= StreamTextDecoder.MAX_PENDING_WITHOUT_NEWLINE) {
      let flushLen = 0;
      let flushMode: LineEncodingMode = this.lineEncoding;
      if (this.lineEncoding === 'undecided') {
        const decided = decideMidLineFlush(this.pending);
        this.lineEncoding = decided.mode;
        flushLen = decided.flushLen;
        flushMode = decided.mode === 'undecided' ? 'utf8' : decided.mode;
      } else if (this.lineEncoding === 'utf8') {
        const keep = trailingIncompleteUtf8Len(this.pending);
        flushLen = Math.max(0, this.pending.length - keep);
      } else {
        const keep = trailingIncompleteGb18030Len(this.pending);
        flushLen = Math.max(0, this.pending.length - keep);
      }

      if (flushLen > 0) {
        out += decodeWithMode(this.pending.subarray(0, flushLen), flushMode);
        this.pending = this.pending.subarray(flushLen);
      }
    }
    return out;
  }

  public finish(): string {
    if (this.pending.length === 0) {
      this.lineEncoding = 'undecided';
      return '';
    }
    const s = decodeWithMode(this.pending, this.lineEncoding);
    this.pending = Buffer.alloc(0);
    this.lineEncoding = 'undecided';
    return s;
  }
}

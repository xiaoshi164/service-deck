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

/**
 * Streaming decoder for child-process stdout/stderr pipes that may emit
 * multi-byte UTF-8 (e.g. Chinese JSON from AI CLIs) or GB18030 (e.g. cmd.exe).
 * Buffers raw bytes until line boundaries (`\n`) — or valid UTF-8 boundaries
 * for very long single lines — so a multi-byte character split across OS pipe
 * chunks never triggers a bogus GB18030 fallback on valid UTF-8 text.
 */
export class StreamTextDecoder {
  private static readonly MAX_PENDING_WITHOUT_NEWLINE = 8192;
  private pending: Buffer = Buffer.alloc(0);

  public push(chunk: Buffer | Uint8Array): string {
    if (chunk.length === 0) return '';
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.pending = this.pending.length === 0 ? incoming : Buffer.concat([this.pending, incoming]);

    let out = '';
    let start = 0;
    for (let i = 0; i < this.pending.length; i++) {
      if (this.pending[i] === 0x0a) {
        out += decodeTextBytes(this.pending.subarray(start, i + 1));
        start = i + 1;
      }
    }
    if (start > 0) {
      this.pending = this.pending.subarray(start);
    }

    if (this.pending.length >= StreamTextDecoder.MAX_PENDING_WITHOUT_NEWLINE) {
      const keep = trailingIncompleteUtf8Len(this.pending);
      const flushLen = Math.max(0, this.pending.length - keep);
      if (flushLen > 0) {
        out += decodeTextBytes(this.pending.subarray(0, flushLen));
        this.pending = this.pending.subarray(flushLen);
      }
    }
    return out;
  }

  public finish(): string {
    if (this.pending.length === 0) return '';
    const s = decodeTextBytes(this.pending);
    this.pending = Buffer.alloc(0);
    return s;
  }
}

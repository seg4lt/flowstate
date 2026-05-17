import { MAX_PTY_WRITE_BYTES } from "./clipboardLimits";

export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";

export function sanitizePasteText(text: string): string {
  return text.replace(/\x1b/g, "");
}

export function wrapBracketedPaste(text: string): string {
  return `${BRACKETED_PASTE_START}${sanitizePasteText(text)}${BRACKETED_PASTE_END}`;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function chunkUtf8String(
  text: string,
  maxBytes: number = MAX_PTY_WRITE_BYTES,
): string[] {
  if (maxBytes < 1) {
    throw new RangeError("maxBytes must be at least 1");
  }

  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) {
    return [text];
  }

  const chunks: string[] = [];
  const decoder = new TextDecoder();
  let offset = 0;

  while (offset < bytes.length) {
    let end = Math.min(offset + maxBytes, bytes.length);

    while (end > offset && (bytes[end - 1]! & 0xc0) === 0x80) {
      end -= 1;
    }

    if (end === offset) {
      end = Math.min(offset + maxBytes, bytes.length);
    }

    chunks.push(decoder.decode(bytes.subarray(offset, end)));
    offset = end;
  }

  return chunks;
}

export function buildPasteChunks(
  text: string,
  bracketed: boolean,
  maxBytes: number = MAX_PTY_WRITE_BYTES,
): string[] {
  const safe = sanitizePasteText(text);
  if (!safe) {
    return [];
  }

  if (!bracketed) {
    return chunkUtf8String(safe, maxBytes);
  }

  const wrapperBytes =
    utf8ByteLength(BRACKETED_PASTE_START) + utf8ByteLength(BRACKETED_PASTE_END);
  const bodyMax = Math.max(1, maxBytes - wrapperBytes);
  const bodyChunks = chunkUtf8String(safe, bodyMax);

  if (bodyChunks.length === 1) {
    return [wrapBracketedPaste(bodyChunks[0]!)];
  }

  return bodyChunks.map((chunk, index) => {
    if (index === 0) {
      return `${BRACKETED_PASTE_START}${chunk}`;
    }

    if (index === bodyChunks.length - 1) {
      return `${chunk}${BRACKETED_PASTE_END}`;
    }

    return chunk;
  });
}

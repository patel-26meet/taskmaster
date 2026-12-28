import { readSync } from 'node:fs';

// Reading the lines of a file from its end, a chunk at a time: the transcript pages (render.ts) and the day files of the ledger
// (store/ledger.ts) both want the newest lines of a file that can be tens of MB, and only as many of them as they need.

const NEWLINE = 0x0a;

/** What a read asks the file system for at a time. */
export const CHUNK_BYTES = 256 * 1024;

/** Bytes [from, to) of an open file; fewer when the file turns out to be shorter than `to`. */
export function readRange(fd: number, from: number, to: number): Buffer {
  const buffer = Buffer.allocUnsafe(to - from);
  let filled = 0;
  while (filled < buffer.length) {
    const count = readSync(fd, buffer, filled, buffer.length - filled, from + filled);
    if (count === 0) break;
    filled += count;
  }
  return filled === buffer.length ? buffer : buffer.subarray(0, filled);
}

export interface Line {
  start: number;   // the byte offset of the line's first byte
  bytes: Buffer;   // the line without its newline
}

export interface LinesOptions {
  /**
   * What the bytes after the last newline of the range are. By default they are not a line: a line is complete when its newline is inside
   * the range, so what follows the last one is a line that is still being written, or the first half of one that the range cuts. With
   * this they are a line of their own, the way the last line of a file that has no newline at its end is.
   */
  keepUnterminated?: boolean;
}

/** True for a line with nothing but spaces, tabs and carriage returns on it (the empty string included). */
function isBlank(bytes: Buffer): boolean {
  for (const byte of bytes) {
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) return false;
  }
  return true;
}

/** The index of the newline that comes before index `upto` in the chunk, or -1. */
function newlineBefore(chunk: Buffer, upto: number): number {
  return upto === 0 ? -1 : chunk.lastIndexOf(NEWLINE, upto - 1);
}

/**
 * The lines of the first `end` bytes of the file, last line first, found by reading backwards, `chunkBytes` at a time, and only as far as
 * the consumer asks: when it stops, nothing more is read. Blank lines are not lines. Each byte is read once, looked at once and copied
 * once, however long the lines are, so that the cost is what the lines taken span: the part of a line that lies in chunks already read is
 * kept as the pieces it is in and joined to the rest when the start of the line is found, and a line that is given is a copy, so it
 * holds on to no chunk. (Putting the bytes read so far together again for every chunk, and handing out views of those buffers, made the
 * cost grow with the square of the number of chunks: over 1 GB for a whole 30 MB file.)
 * Throws when the file turns out to be shorter than `end`.
 */
export function* linesBackward(fd: number, end: number, chunkBytes: number, options: LinesOptions = {}): Generator<Line> {
  let pieces: Buffer[] = [];   // the part of the line being looked for that lies in the chunks after the one in hand, in file order
  let located = options.keepUnterminated === true;   // where the last line ends is known: the lines are before the last newline
  let position = end;   // the bytes before this offset are not read yet
  while (position > 0) {
    const from = Math.max(0, position - chunkBytes);
    const chunk = readRange(fd, from, position);
    if (chunk.length !== position - from) throw new Error('the file is shorter than it was');
    position = from;
    let upto = chunk.length;   // the line being looked for ends here in this chunk, and what comes after is not part of it
    if (!located) {
      upto = chunk.lastIndexOf(NEWLINE);
      if (upto < 0) continue;   // no newline yet: all of it belongs to the line that is still being written
      located = true;
    }
    for (;;) {
      const newline = newlineBefore(chunk, upto);
      if (newline < 0) break;
      // the line runs from just after the newline before it to the end it has here, and goes on in the pieces that came before
      const bytes = Buffer.concat([chunk.subarray(newline + 1, upto), ...pieces]);
      pieces = [];
      upto = newline;
      if (!isBlank(bytes)) yield { start: from + newline + 1, bytes };
    }
    pieces.unshift(chunk.subarray(0, upto));   // what is left of this chunk is the end of a line that begins in the chunk before
  }
  if (located) {
    const bytes = Buffer.concat(pieces);   // the first line of the file
    if (!isBlank(bytes)) yield { start: 0, bytes };
  }
}

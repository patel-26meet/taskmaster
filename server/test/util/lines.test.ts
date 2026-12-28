import { closeSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHUNK_BYTES, linesBackward, readRange } from '../../src/util/lines';
import { useTempDirs } from '../helpers/temp';

// Reading the lines of a file from its end, a chunk at a time. readSync is wrapped, not replaced, to count what is asked of the file.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readSync: vi.fn(actual.readSync) };
});

const tempDir = useTempDirs('taskmaster-lines-');

afterEach(() => {
  vi.mocked(readSync).mockClear();
});

/** Writes `content` to a file of its own and runs `use` with it open. */
function withFile<T>(content: string | Buffer, use: (fd: number, size: number) => T): T {
  const dir = tempDir();
  const path = join(dir, 'file.jsonl');
  writeFileSync(path, content);
  const fd = openSync(path, 'r');
  try {
    return use(fd, Buffer.byteLength(content));
  } finally {
    closeSync(fd);
  }
}

const texts = (lines: Iterable<{ bytes: Buffer }>): string[] => [...lines].map((line) => line.bytes.toString('utf8'));

describe('readRange', () => {
  it('reads the bytes from, to), and fewer when the file is shorter than to', () => {
    withFile('0123456789', (fd) => {
      expect(readRange(fd, 2, 6).toString()).toBe('2345');
      expect(readRange(fd, 0, 10).toString()).toBe('0123456789');
      expect(readRange(fd, 8, 20).toString()).toBe('89');
      expect(readRange(fd, 4, 4).length).toBe(0);
    });
  });
});

describe('linesBackward', () => {
  it('gives the lines last first, with the offset each begins at, and not their newlines', () => {
    withFile('one\ntwo\nthree\n', (fd, size) => {
      const lines = [...linesBackward(fd, size, CHUNK_BYTES)];

      expect(texts(lines)).toEqual(['three', 'two', 'one']);
      expect(lines.map((line) => line.start)).toEqual([8, 4, 0]);
    });
  });

  it('leaves out blank lines (spaces, tabs and carriage returns only), and reads CRLF line ends', () => {
    withFile('one\r\n\n  \t\r\ntwo\r\n\r\n', (fd, size) => {
      expect(texts(linesBackward(fd, size, CHUNK_BYTES))).toEqual(['two\r', 'one\r']);
    });
  });

  it('does not count what follows the last newline as a line, by default: it is a line that is still being written', () => {
    withFile('one\ntwo\nthr', (fd, size) => {
      expect(texts(linesBackward(fd, size, CHUNK_BYTES))).toEqual(['two', 'one']);
    });
    withFile('only half a line', (fd, size) => {
      expect(texts(linesBackward(fd, size, CHUNK_BYTES))).toEqual([]);
    });
  });

  it('counts it as a line, as the last line of a file that has no newline at its end is, when it is asked to keep it', () => {
    withFile('one\ntwo\nthr', (fd, size) => {
      const lines = [...linesBackward(fd, size, CHUNK_BYTES, { keepUnterminated: true })];

      expect(texts(lines)).toEqual(['thr', 'two', 'one']);
      expect(lines.map((line) => line.start)).toEqual([8, 4, 0]);
    });
    withFile('only half a line', (fd, size) => {
      expect(texts(linesBackward(fd, size, CHUNK_BYTES, { keepUnterminated: true }))).toEqual(['only half a line']);
    });
    withFile('one\ntwo\n', (fd, size) => {
      expect(texts(linesBackward(fd, size, CHUNK_BYTES, { keepUnterminated: true }))).toEqual(['two', 'one']);   // nothing after the last newline
    });
  });

  it('gives nothing for an empty range, whatever it is asked to keep', () => {
    withFile('one\ntwo\n', (fd) => {
      expect([...linesBackward(fd, 0, CHUNK_BYTES)]).toEqual([]);
      expect([...linesBackward(fd, 0, CHUNK_BYTES, { keepUnterminated: true })]).toEqual([]);
    });
  });

  it('takes the first `end` bytes: a range that cuts a line leaves that line out unless it is asked to keep it', () => {
    withFile('one\ntwo\nthree\n', (fd) => {
      expect(texts(linesBackward(fd, 7, CHUNK_BYTES))).toEqual(['one']);   // up to "one\ntwo", which has no newline after "two"
      expect(texts(linesBackward(fd, 7, CHUNK_BYTES, { keepUnterminated: true }))).toEqual(['two', 'one']);
      expect(texts(linesBackward(fd, 8, CHUNK_BYTES))).toEqual(['two', 'one']);
    });
  });

  it('puts together a line that is longer than a read, and a multi-byte character that a read cuts in half', () => {
    const long = `${'é😀'.repeat(5000)}|end`;
    withFile(`first\n${long}\nlast\n`, (fd, size) => {
      expect(texts(linesBackward(fd, size, 64))).toEqual(['last', long, 'first']);
      expect(texts(linesBackward(fd, size, 1))).toEqual(['last', long, 'first']);
    });
  });

  it('reads only as far as it is asked to: stopping after the last line reads one chunk, not the file', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `${String(i).padStart(4, '0')} ${'p'.repeat(2000)}`);
    withFile(`${lines.join('\n')}\n`, (fd, size) => {
      vi.mocked(readSync).mockClear();

      const [newest] = linesBackward(fd, size, CHUNK_BYTES);   // takes the first line and lets go of the generator

      expect(newest?.bytes.toString('utf8').slice(0, 4)).toBe('3999');
      expect(size).toBeGreaterThan(30 * CHUNK_BYTES);
      expect(vi.mocked(readSync)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(readSync).mock.results[0]?.value).toBeLessThanOrEqual(CHUNK_BYTES);
    });
  });

  it('reads nothing at all until the first line is asked for', () => {
    withFile('one\ntwo\n', (fd, size) => {
      vi.mocked(readSync).mockClear();

      const lines = linesBackward(fd, size, CHUNK_BYTES);

      expect(vi.mocked(readSync)).not.toHaveBeenCalled();
      expect(lines.next().value?.bytes.toString()).toBe('two');
    });
  });

  it('reads the file once, in reads of the size it was given', () => {
    const content = `${Array.from({ length: 300 }, (_, i) => `${String(i)} ${'p'.repeat(500)}`).join('\n')}\n`;
    withFile(content, (fd, size) => {
      for (const chunkBytes of [1_000, 4_096, 65_536]) {
        vi.mocked(readSync).mockClear();

        const all = [...linesBackward(fd, size, chunkBytes)];

        const bytes = vi.mocked(readSync).mock.results.reduce((sum, result) => sum + (typeof result.value === 'number' ? result.value : 0), 0);
        expect(all).toHaveLength(300);
        expect({ bytes, reads: vi.mocked(readSync).mock.calls.length }, String(chunkBytes)).toEqual({ bytes: size, reads: Math.ceil(size / chunkBytes) });
      }
    });
  });

  it('throws when the file turns out to be shorter than the range it was asked for', () => {
    withFile('one\ntwo\n', (fd, size) => {
      expect(() => [...linesBackward(fd, size + 100, CHUNK_BYTES)]).toThrow('shorter');
    });
  });

  // The plainest reading there is: split the whole text on newlines, drop the blank lines, reverse. Files are made at random (the same ones
  // on every run) and read with reads of 1 to 4096 bytes, so that the cuts between reads fall on every kind of place.
  it('gives the same lines as splitting the whole file, for 400 random files and sizes of a read, with and without the unterminated tail', () => {
    let state = 20_261_023;
    const random = (): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;

    for (let round = 0; round < 400; round += 1) {
      const lines = Array.from({ length: Math.floor(random() * 25) }, (_, n) =>
        random() < 0.2 ? pick(['', ' ', '\t', '\r', '  \r']) : `L${String(n)} ${pick(['', 'é', '😀', 'ab', '€€'])}${'x'.repeat(Math.floor(random() ** 3 * 300))}`,
      );
      const content = Buffer.from(lines.join('\n') + (random() < 0.7 && lines.length > 0 ? '\n' : ''));
      const chunkBytes = pick([1, 2, 3, 5, 8, 13, 64, 256, 4096]);
      const end = pick([content.length, content.length, Math.floor(random() * (content.length + 1))]);
      withFile(content, (fd) => {
        for (const keepUnterminated of [false, true]) {
          const head = content.subarray(0, end).toString('utf8');
          const pieces = head.split('\n');
          const unterminated = pieces.pop() ?? '';
          const want = [...pieces, ...(keepUnterminated ? [unterminated] : [])].filter((line) => !/^[ \t\r]*$/.test(line)).reverse();

          const got = texts(linesBackward(fd, end, chunkBytes, { keepUnterminated }));

          expect(got, `round ${String(round)}: ${String(content.length)} bytes to ${String(end)}, reads of ${String(chunkBytes)}, keep ${String(keepUnterminated)}`).toEqual(want);
        }
      });
    }
  });
});

// A client for GET /api/events, for the tests that read the stream: the frames that have arrived, one at a time, each waited
// for no longer than asked. It is a helper, not a test: vitest only runs *.test.ts files.

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const open = new Set<Stream>();

export class Stream {
  readonly response: Response;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #controller: AbortController;
  readonly #decoder = new TextDecoder();
  #buffer = '';
  #pull: Promise<void> | null = null;
  ended = false;

  constructor(response: Response, reader: ReadableStreamDefaultReader<Uint8Array>, controller: AbortController) {
    this.response = response;
    this.#reader = reader;
    this.#controller = controller;
  }

  /** Reads one chunk into the buffer. One read is in flight at a time, so a read that outlived a timeout is not lost. */
  #more(): Promise<void> {
    this.#pull ??= this.#reader
      .read()
      .then(({ done, value }) => {
        if (done) this.ended = true;
        else this.#buffer += this.#decoder.decode(value, { stream: true });
      })
      .catch(() => {
        this.ended = true;
      })
      .finally(() => {
        this.#pull = null;
      });
    return this.#pull;
  }

  /** The next frame (what comes before the blank line), or null when none arrives in `timeoutMs` or the stream ends first. */
  async frame(timeoutMs = 1000): Promise<string | null> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const end = this.#buffer.indexOf('\n\n');
      if (end >= 0) {
        const frame = this.#buffer.slice(0, end);
        this.#buffer = this.#buffer.slice(end + 2);
        return frame;
      }
      const left = deadline - performance.now();
      if (this.ended || left <= 0) return null;
      await Promise.race([this.#more(), sleep(left)]);
    }
  }

  /** The next `count` frames (fewer if the stream goes quiet for `timeoutMs`). */
  async frames(count: number, timeoutMs = 1000): Promise<string[]> {
    const got: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const frame = await this.frame(timeoutMs);
      if (frame === null) break;
      got.push(frame);
    }
    return got;
  }

  /** Frames until one satisfies `wanted` (and it is returned), or none arrives in `timeoutMs` (null). Others are skipped. */
  async until(wanted: (frame: string) => boolean, timeoutMs = 3000): Promise<string | null> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const frame = await this.frame(Math.max(0, deadline - performance.now()));
      if (frame === null) return null;
      if (wanted(frame)) return frame;
    }
  }

  close(): void {
    open.delete(this);
    this.#controller.abort();
    this.#reader.cancel().catch(() => undefined);
  }
}

/** Opens GET /api/events of the server at `base` (http://127.0.0.1:port). `closeStreams()` closes whatever is still open. */
export async function openStream(base: string, query = ''): Promise<Stream> {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/events${query}`, { signal: controller.signal });
  if (response.body === null) throw new Error('GET /api/events had no body');
  const stream = new Stream(response, response.body.getReader(), controller);
  open.add(stream);
  return stream;
}

export function closeStreams(): void {
  for (const stream of [...open]) stream.close();
}

/** The `data:` of a frame, parsed. */
export function dataOf(frame: string): unknown {
  const line = frame.split('\n').find((candidate) => candidate.startsWith('data: '));
  return JSON.parse(line === undefined ? 'null' : line.slice('data: '.length));
}

import { readFileSync } from 'node:fs';
import { writeJsonAtomic } from '../util/json-file';
import { isRecord } from '../util/values';

export class ClosedTerminals {
  private readonly file: string;
  private readonly closed: Record<string, number> = {};

  constructor({ file }: { file: string }) {
    this.file = file;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (isRecord(parsed)) for (const [key, at] of Object.entries(parsed)) if (typeof at === 'number') this.closed[key] = at;
    } catch {
      // a missing or invalid file starts empty
    }
  }

  has(key: string): boolean { return Object.hasOwn(this.closed, key); }

  add(key: string, at: number): void {
    this.closed[key] = at;
    writeJsonAtomic(this.file, this.closed);
  }
}

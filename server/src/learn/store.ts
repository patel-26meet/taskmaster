import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LearnRun, Lesson, LessonStatus, Observation } from '@taskmaster/shared';
import { monotonicFactory } from 'ulid';
import { writeJsonAtomic } from '../util/json-file';
import { isRecord } from '../util/values';

// data/learn/lessons.json: the lessons, the watermark of the last good pass and the last run. Not in git: it holds quotes.

interface Saved { v: 1; watermark: number; lastRun: LearnRun | null; lessons: Lesson[]; }

const STATUSES: readonly string[] = ['watching', 'proposed', 'approved', 'rejected', 'covered'];

function sound(value: unknown): value is Lesson {
  return isRecord(value) && typeof value.id === 'string' && typeof value.text === 'string' && STATUSES.includes(value.status as string)
    && Array.isArray(value.observations);
}

export interface LessonStoreDeps { dir: string; now?: () => number; }

export class LessonStore extends EventEmitter<{ changed: [] }> {
  readonly #file: string;
  readonly #now: () => number;
  readonly #nextId = monotonicFactory();
  #lessons = new Map<string, Lesson>();
  #watermark = 0;
  #lastRun: LearnRun | null = null;

  constructor(deps: LessonStoreDeps) {
    super();
    this.#file = join(deps.dir, 'lessons.json');
    this.#now = deps.now ?? Date.now;
  }

  load(): void {
    this.#lessons = new Map();
    try {
      const raw: unknown = JSON.parse(readFileSync(this.#file, 'utf8'));
      if (!isRecord(raw)) return;
      this.#watermark = typeof raw.watermark === 'number' ? raw.watermark : 0;
      this.#lastRun = isRecord(raw.lastRun) ? (raw.lastRun as unknown as LearnRun) : null;
      for (const lesson of Array.isArray(raw.lessons) ? raw.lessons : []) if (sound(lesson)) this.#lessons.set(lesson.id, lesson);
    } catch { /* no file yet, or one that cannot be read: start empty */ }
  }

  get watermark(): number {
    return this.#watermark;
  }

  get lastRun(): LearnRun | null {
    return this.#lastRun;
  }

  list(): Lesson[] {
    return [...this.#lessons.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  get(id: string): Lesson | null {
    return this.#lessons.get(id) ?? null;
  }

  bySlug(slug: string): Lesson | null {
    return this.list().find((lesson) => lesson.slug === slug && (lesson.status === 'approved' || lesson.status === 'covered')) ?? null;
  }

  hasRef(ref: string): boolean {
    for (const lesson of this.#lessons.values()) if (lesson.observations.some((seen) => seen.ref === ref)) return true;
    return false;
  }

  create(text: string, status: LessonStatus, slug: string | null): Lesson {
    const at = this.#now();
    const lesson: Lesson = { id: this.#nextId(at), text, kind: 'rule', status, slug, proposal: null, proposedAt: null, createdAt: at, updatedAt: at, observations: [] };
    this.#lessons.set(lesson.id, lesson);
    this.#save();
    return lesson;
  }

  observe(id: string, observation: Observation): boolean {
    const lesson = this.#lessons.get(id);
    if (lesson === undefined || lesson.observations.some((seen) => seen.ref === observation.ref)) return false;
    lesson.observations.push(observation);
    lesson.updatedAt = this.#now();
    this.#save();
    return true;
  }

  patch(id: string, fields: Partial<Pick<Lesson, 'status' | 'slug' | 'proposal' | 'proposedAt'>>): Lesson | null {
    const lesson = this.#lessons.get(id);
    if (lesson === undefined) return null;
    Object.assign(lesson, fields);
    this.#save();
    return lesson;
  }

  remove(id: string): void {
    if (this.#lessons.delete(id)) this.#save();
  }

  advance(watermark: number): void {
    if (watermark <= this.#watermark) return;
    this.#watermark = watermark;
    this.#save();
  }

  finish(run: LearnRun, watermark: number | null): void {
    this.#lastRun = run;
    if (watermark !== null) this.#watermark = watermark;
    this.#save();
  }

  #save(): void {
    const saved: Saved = { v: 1, watermark: this.#watermark, lastRun: this.#lastRun, lessons: this.list() };
    writeJsonAtomic(this.#file, saved);
    this.emit('changed');
  }
}

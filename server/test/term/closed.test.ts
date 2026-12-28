import { describe, expect, it } from 'vitest';
import { ClosedTerminals } from '../../src/term/closed';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-closed-');

describe('ClosedTerminals', () => {
  it('remembers an add across a new instance', () => {
    const file = `${tempDir()}/terminals-closed.json`;
    const a = new ClosedTerminals({ file });
    expect(a.has('D1')).toBe(false);
    a.add('D1', 5);
    expect(new ClosedTerminals({ file }).has('D1')).toBe(true);
  });
});

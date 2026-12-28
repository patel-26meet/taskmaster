import { describe, expect, it } from 'vitest';
import { briefLine, defaultBranch, dispatchTitle, sessionNameOf } from '../src/dispatch-title';

describe('dispatchTitle', () => {
  it('is the title when there is one', () => {
    expect(dispatchTitle({ title: 'Fix it', brief: 'do the thing' }, 'auto-name')).toEqual({ text: 'Fix it', fromBrief: false });
  });
  it('falls back to the first line of the brief, cut to 80, until the session has a name', () => {
    expect(dispatchTitle({ title: null, brief: '\n  fix the login page  \nmore' })).toEqual({ text: 'fix the login page', fromBrief: true });
    expect(dispatchTitle({ title: null, brief: 'x'.repeat(100) }, null).text).toBe(`${'x'.repeat(79)}…`);
  });
  it('then takes the session name', () => {
    expect(dispatchTitle({ title: null, brief: 'fix it' }, 'login-page-fix')).toEqual({ text: 'login-page-fix', fromBrief: false });
  });
});

describe('sessionNameOf', () => {
  it('is null for no session, and for the short id that stands in for a name', () => {
    expect(sessionNameOf(undefined)).toBeNull();
    expect(sessionNameOf({ sessionId: '1ee98f2a-aaaa', name: '1ee98f2a' })).toBeNull();
    expect(sessionNameOf({ sessionId: '1ee98f2a-aaaa', name: '' })).toBeNull();
    expect(sessionNameOf({ sessionId: '1ee98f2a-aaaa', name: 'login-fix' })).toBe('login-fix');
  });
});

describe('briefLine', () => {
  it('is empty for a blank brief', () => {
    expect(briefLine(' \n ')).toBe('');
  });
});

describe('defaultBranch', () => {
  it('is feat/ plus the kebab of the title, else of the first brief line, cut to 40', () => {
    expect(defaultBranch('Fix the Login page!', 'x')).toBe('feat/fix-the-login-page');
    expect(defaultBranch(null, '\n  Add: tasks panel  \nmore')).toBe('feat/add-tasks-panel');
    expect(defaultBranch('', 'a'.repeat(60))).toBe(`feat/${'a'.repeat(40)}`);
    expect(defaultBranch('a'.repeat(39) + ' bcd', '')).toBe(`feat/${'a'.repeat(39)}`);
    expect(defaultBranch(null, '!!!')).toBe('feat/task');
  });
});

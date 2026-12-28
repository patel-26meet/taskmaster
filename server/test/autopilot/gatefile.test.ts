import { describe, expect, it } from 'vitest';
import { criteriaLines, hasCriteriaHeading, listItems, successCriteria } from '../../src/autopilot/gatefile';

describe('listItems', () => {
  it('keeps nested lines inside their item and strips the marker', () => {
    const text = '- first\n  - nested\n  more\n* second\n1. third\n2) not a marker';
    expect(listItems(text)).toEqual(['first\n- nested\nmore', 'second', 'third']);
  });
  it('gives [] for a file with no list', () => {
    expect(listItems('Nothing found.\n\nAll good.')).toEqual([]);
    expect(listItems('')).toEqual([]);
  });
});

describe('criteriaLines', () => {
  it('parses met and not met in any case and drops other items', () => {
    const text = '- met: it works\n- Not Met: no test\n  see file\n1. MET: numbered\n- other note';
    expect(criteriaLines(text)).toEqual([
      { met: true, text: 'it works' },
      { met: false, text: 'no test\nsee file' },
      { met: true, text: 'numbered' },
    ]);
  });
});

describe('successCriteria', () => {
  it('reads the items under the heading up to the next h2', () => {
    const md = '# T\n## success criteria\n- one\n- two\n  detail\n## Other\n- three';
    expect(successCriteria(md)).toEqual(['one', 'two\ndetail']);
  });
  it('is empty without the heading or without items', () => {
    expect(successCriteria('## Other\n- a')).toEqual([]);
    expect(successCriteria('## Success Criteria\n\n## Next\n- a')).toEqual([]);
  });
});

describe('hasCriteriaHeading', () => {
  it.each([['Success criteria', true], ['  success CRITERIA:  ', true], ['text\nSuccess criteria\n- a', true], ['The success criteria are', false], ['', false]])(
    '%j', (plain, want) => { expect(hasCriteriaHeading(plain)).toBe(want); });
});

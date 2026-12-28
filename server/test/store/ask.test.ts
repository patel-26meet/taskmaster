import { describe, expect, it } from 'vitest';
import { ASK_LINE_MAX, ASK_PHRASES, askLineOf } from '../../src/store/ask';

// What Claude Code wrote when the controller's own session stopped and waited for Meet (2026-10-23, 02:18): the final paragraph of its
// last assistant text, copied from the transcript. Two list items, and the second one is the line the board shows.
const REAL_PARAGRAPH = [
  '1. Confirm the install: reply "go" and I dispatch Task 13 (or "no" and I stop here with the hooks uninstalled; the board keeps working from transcripts and the agents list, without permission and tool events).',
  '2. Optional: the context-window figure comes from a config map of documented window sizes (1M for the Claude 5 family, 200K for Haiku 4.5). Claude Code\'s statusline receives the exact `context_window` it uses; a small statusline script could write that JSON to disk so the board shows the real window per session. Say "statusline too" if you want that added as a follow-up after Task 13, otherwise it stays on the list for a later slice.',
].join('\n');

describe('askLineOf', () => {
  describe('the phrase list', () => {
    it('is the list of the amendment, in lower case', () => {
      expect(ASK_PHRASES).toEqual([
        'confirm',
        'let me know',
        'your call',
        'which one',
        'which do you',
        'should i',
        'shall i',
        'do you want',
        'would you like',
        'need from you',
        'reply with',
        'say "',
        "say '",
        'tell me',
        'go ahead?',
      ]);
    });
  });

  describe('a paragraph that asks', () => {
    // One sentence for each phrase that has the phrase in it and does not end with a question mark, so that it is the phrase that is tested.
    const SENTENCES: [string, string][] = [
      ['confirm', 'Please confirm the plan.'],
      ['let me know', 'Let me know what you think.'],
      ['your call', 'Either is fine, it is your call.'],
      ['which one', 'Both would work, pick which one you like.'],
      ['which do you', 'Here are the two options, which do you prefer.'],
      ['should i', 'Not sure whether I should I go on.'],
      ['shall i', 'Shall I continue (yes or no).'],
      ['do you want', 'Do you want the short version or the long one.'],
      ['would you like', 'Would you like me to add a test for it.'],
      ['need from you', 'Two things I need from you.'],
      ['reply with', 'Reply with the number of the option.'],
      ['say "', 'Say "go" to start.'],
      ["say '", "Say 'go' to start."],
      ['tell me', 'Tell me which approach you prefer.'],
      ['go ahead?', 'Go ahead? I will wait for you here.'],
    ];

    it('has a sentence for every phrase of the list', () => {
      expect(SENTENCES.map(([phrase]) => phrase)).toEqual([...ASK_PHRASES]);
    });

    it.each(SENTENCES)('is found by the phrase %j', (phrase, sentence) => {
      expect(sentence.toLowerCase()).toContain(phrase);
      expect(sentence.endsWith('?')).toBe(false);
      expect(askLineOf(sentence)).toBe(sentence);
    });

    it.each(SENTENCES)('is found by the phrase %j in any case', (_phrase, sentence) => {
      expect(askLineOf(sentence.toUpperCase())).toBe(sentence.toUpperCase());
      expect(askLineOf(sentence.toLowerCase())).toBe(sentence.toLowerCase());
    });

    it('is found by a question mark at the end', () => {
      expect(askLineOf('All three tasks are done. Want me to also add the tests?')).toBe('All three tasks are done. Want me to also add the tests?');
    });

    it('ends with the question mark whatever whitespace follows it', () => {
      expect(askLineOf('Ready to go?  \n')).toBe('Ready to go?');
      expect(askLineOf('Ready to go?\t')).toBe('Ready to go?');
    });

    it('finds a phrase anywhere in the paragraph, not only at its end', () => {
      expect(askLineOf('The migration is written and the tests pass. I did not run it against production, so tell me when. Thanks.')).toBe(
        'The migration is written and the tests pass. I did not run it against production, so tell me when. Thanks.',
      );
    });

    it('takes a phrase next to punctuation, at either end of the paragraph, and in a list item', () => {
      for (const words of ['Confirm.', 'Please, confirm!', '(confirm)', 'ok - confirm: yes', 'Confirm', '- confirm the plan', '**Confirm** the plan', "Say 'go'", 'Say " go"']) {
        expect(askLineOf(words), words).toBe(words);
      }
    });
  });

  describe('a paragraph that does not ask', () => {
    it.each([
      'All done. The tests pass and the branch is pushed.',
      'Is it done? Yes, it is done.',   // a question mark inside the paragraph is not enough: it has to end it
      'The function returns null when the list is empty.',
      'Shall',
      'tell',
      '',
      '   ',
    ])('gives null for %j', (paragraph) => {
      expect(askLineOf(paragraph)).toBeNull();
    });

    // A phrase has to be a word, or words, of its own: "confirmed" is a report of what was done, not a request to confirm. The list is the same.
    it.each([
      'I confirmed that the fix works.',
      'Confirming the fix now.',
      'The confirmation email went out.',
      'It confirms the theory.',
      'We reconfirm it on Monday.',
      'Unconfirmed reports say it works.',
    ])('does not take a phrase inside a longer word: %j', (paragraph) => {
      expect(askLineOf(paragraph)).toBeNull();
    });

    it.each([
      ['should i', 'It should install cleanly.'],
      ['shall i', 'We shall inspect the logs.'],
      ['which one', 'I will decide which ones to run.'],
      ['do you want', 'What do you wantonly break here.'],
      ['tell me', 'Never tell men what to do.'],
      ['let me know', 'Outlet me known as the host.'],
      ['say "', 'An essay "on" retries is done.'],
      ["say '", "The essay 'on' retries is done."],
      ['go ahead?', 'It will ago ahead? No.'],
    ])('does not take %j inside a longer word either: %j', (_phrase, paragraph) => {
      expect(askLineOf(paragraph)).toBeNull();
    });

    it('does not take a phrase with a different quote or a different spelling', () => {
      expect(askLineOf('Say “go” to start.')).toBeNull();   // the list has the straight quote only
      expect(askLineOf('Let me  know.')).toBeNull();        // two spaces are not one
    });

    it('needs the question mark to end the paragraph, or to be followed by closing markup only: a bracket or a quote, or the emphasis marks', () => {
      expect(askLineOf('That should work, right? Yes.')).toBeNull();
      expect(askLineOf('That should work (right?) yes')).toBeNull();
      expect(askLineOf('Is that right?!')).toBeNull();
    });
  });

  describe('a question mark that closing markup follows', () => {
    it.each([
      ['**Which approach is better?**', 'bold'],
      ['__Which approach is better?__', 'bold with underscores'],
      ['*Which approach is better?*', 'italic'],
      ['_Which approach is better?_', 'italic with an underscore'],
      ['That should work (is that right?)', 'a bracket'],
      ['That should work [is that right?]', 'a square bracket'],
      ['He asked "is that right?"', 'a double quote'],
      ["He asked 'is that right?'", 'a single quote'],
      ['He asked “is that right?”', 'a curly double quote'],
      ['He asked ‘is that right?’', 'a curly single quote'],
      ['Er sagte «ist das richtig?»', 'a guillemet'],
      ['Is that right?**  ', 'bold, then spaces'],
      ['(**Is that right?**)', 'several, in a row'],
    ])('asks: %s (%s)', (paragraph) => {
      expect(askLineOf(paragraph)).toBe(paragraph.trim());
    });

    it.each([
      ['進めますか？', 'full-width, at the end'],
      ['これでいいですか？\n', 'full-width, then a line break'],
      ['**これでいいですか？**', 'full-width, then bold'],
      ['Ready？', 'full-width after a word of the alphabet'],
    ])('asks: %s (%s)', (paragraph) => {
      expect(askLineOf(paragraph)).toBe(paragraph.trim());
    });
  });

  describe('the ask line', () => {
    it('is the last non-empty line of the paragraph, trimmed', () => {
      expect(askLineOf('I found two options.\nWhich one do you want?  ')).toBe('Which one do you want?');
      expect(askLineOf('Which one do you want?\nI will wait.\n  \n')).toBe('I will wait.');
    });

    it('is cut to 160 characters', () => {
      const long = `${'x'.repeat(200)} confirm`;

      const line = askLineOf(long);

      expect(ASK_LINE_MAX).toBe(160);
      expect(line).toHaveLength(160);
      expect(line).toBe(`${long.slice(0, 159)}…`);
    });

    it('is not cut when it has exactly 160 characters', () => {
      const exact = `${'y'.repeat(152)} confirm`;
      expect(exact).toHaveLength(160);

      expect(askLineOf(exact)).toBe(exact);
    });

    it('does not cut a surrogate pair in half', () => {
      // the emoji is two UTF-16 units, the 159th and the 160th character: the room before the "…" would end inside it
      const line = askLineOf(`${'z'.repeat(158)}🙂 confirm`);

      expect(line).toBe(`${'z'.repeat(158)}…`);
    });

    it('is the first 160 characters of the line it is given, not of what is left of the paragraph: the paragraph may have been cut at its start', () => {
      const line = `Start of the line. ${'z'.repeat(1_480)} Shall I continue?`;
      const cut = line.slice(-1_000);

      expect(askLineOf(cut)).toBe(`${cut.slice(0, 159)}…`);   // what is left of it, the way it used to be taken
      expect(askLineOf(cut, line.slice(0, 1_000))).toBe(`${line.slice(0, 159)}…`);
      expect(askLineOf(cut, line.slice(0, 1_000))?.startsWith('Start of the line. ')).toBe(true);
    });

    it('is not given for a paragraph that does not ask, whatever line comes with it', () => {
      expect(askLineOf('All done.', 'All done.')).toBeNull();
    });

    it('is the second list item of the real final paragraph of the controller session, cut at 160 characters', () => {
      const line = askLineOf(REAL_PARAGRAPH);

      expect(line).toBe(
        "2. Optional: the context-window figure comes from a config map of documented window sizes (1M for the Claude 5 family, 200K for Haiku 4.5). Claude Code's statu…",
      );
      expect(line).toHaveLength(160);
    });
  });
});

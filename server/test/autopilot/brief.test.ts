import { describe, expect, it } from 'vitest';
import { NUDGE, buildBrief, fixText, releaseText, reviewBrief, sendBackText } from '../../src/autopilot/brief';

const cli = '/x/server/bin/taskmaster.js';

describe('buildBrief', () => {
  it('not held, with a spec', () => {
    expect(buildBrief({ key: 'AS-657', specPath: 'docs/spec.md', hold: false, cli })).toMatchInlineSnapshot(`
      "Use the as-implementing skill on AS-657.

      This is an autopilot run: taskmaster started this session and Meet is not watching it.
      - Spec: docs/spec.md
      - Push: not held. Pressing Autopilot is Meet's consent to push, open the PRs, comment, and move the ticket up to Code Review in Progress.
      - Gates: where the skill says to ask Meet, do not use AskUserQuestion. Write what needs deciding to a file, run
        node /x/server/bin/taskmaster.js ticket gate AS-657 --kind <ship|findings|blocked> --file <path>
        and end your turn. Meet's answer arrives as your next message. The file formats are in as-workflow, "Gates".
      - If you cannot go on, open a gate of kind blocked with the reason and end your turn.
      - Never merge a PR, force-push, or push to a prod branch."
    `);
  });
  it('held, with no spec', () => {
    expect(buildBrief({ key: 'AS-657', specPath: null, hold: true, cli })).toMatchInlineSnapshot(`
      "Use the as-implementing skill on AS-657.

      This is an autopilot run: taskmaster started this session and Meet is not watching it.
      - Spec: none. The success criteria are in the Jira description.
      - Push: held. Build, commit and make the evidence, publish the evidence page privately, then open a gate of kind ship and end your turn. Until Meet releases it: no push, no PR, no Jira comment, no move past In Development, no sharing of the evidence page.
      - Gates: where the skill says to ask Meet, do not use AskUserQuestion. Write what needs deciding to a file, run
        node /x/server/bin/taskmaster.js ticket gate AS-657 --kind <ship|findings|blocked> --file <path>
        and end your turn. Meet's answer arrives as your next message. The file formats are in as-workflow, "Gates".
      - If you cannot go on, open a gate of kind blocked with the reason and end your turn.
      - Never merge a PR, force-push, or push to a prod branch."
    `);
  });
});

describe('reviewBrief', () => {
  it('has the review skill, the spec line and the criteria gate', () => {
    expect(reviewBrief({ key: 'AS-657', specPath: 'docs/spec.md', cli })).toMatchInlineSnapshot(`
      "Use the as-reviewing skill on AS-657.

      This is an autopilot run: taskmaster started this session and Meet is not watching it.
      - Spec: docs/spec.md
      - Change no code, commit nothing, push nothing, move nothing.
      - Write one list line per success criterion, starting "met:" or "not met:", with the evidence. Run
        node /x/server/bin/taskmaster.js ticket gate AS-657 --kind criteria --file <path>
        and end your turn. Do not use AskUserQuestion.
      - If you cannot go on, open a gate of kind blocked with the reason and end your turn."
    `);
  });
});

describe('replies', () => {
  it('are the fixed texts', () => {
    expect(NUDGE).toBe('You stopped before a gate. Continue, or open a gate of kind `blocked` with the reason.');
    expect(releaseText('AS-657')).toBe('Meet released the hold on AS-657. Push, open the PRs, comment, move the ticket to Code Review in Progress and share the evidence page. Then run the code review and open the findings gate.');
    expect(sendBackText('AS-657', 'rename it')).toBe('Meet sent AS-657 back before push with this note:\nrename it\nWork on it, then open the ship gate again.');
    expect(fixText('AS-657', ['a', 'b'])).toBe("Meet's answer on AS-657. Fix these and nothing else:\n- a\n- b\nThen push, republish the evidence and report. Do not open another gate.");
  });
});

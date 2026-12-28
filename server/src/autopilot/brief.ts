export const NUDGE = 'You stopped before a gate. Continue, or open a gate of kind `blocked` with the reason.';

const NOT_HELD = 'Pressing Autopilot is Meet\'s consent to push, open the PRs, comment, and move the ticket up to Code Review in Progress.';
const HELD = 'Build, commit and make the evidence, publish the evidence page privately, then open a gate of kind ship and end your turn. Until Meet releases it: no push, no PR, no Jira comment, no move past In Development, no sharing of the evidence page.';

function opening(skill: string, key: string, specPath: string | null): string[] {
  return [
    `Use the ${skill} skill on ${key}.`,
    '',
    'This is an autopilot run: taskmaster started this session and Meet is not watching it.',
    specPath === null ? '- Spec: none. The success criteria are in the Jira description.' : `- Spec: ${specPath}`,
  ];
}

export function buildBrief(o: { key: string; specPath: string | null; hold: boolean; cli: string }): string {
  return [
    ...opening('as-implementing', o.key, o.specPath),
    `- Push: ${o.hold ? `held. ${HELD}` : `not held. ${NOT_HELD}`}`,
    '- Gates: where the skill says to ask Meet, do not use AskUserQuestion. Write what needs deciding to a file, run',
    `  node ${o.cli} ticket gate ${o.key} --kind <ship|findings|blocked> --file <path>`,
    '  and end your turn. Meet\'s answer arrives as your next message. The file formats are in as-workflow, "Gates".',
    '- If you cannot go on, open a gate of kind blocked with the reason and end your turn.',
    '- Never merge a PR, force-push, or push to a prod branch.',
  ].join('\n');
}

export function reviewBrief(o: { key: string; specPath: string | null; cli: string }): string {
  return [
    ...opening('as-reviewing', o.key, o.specPath),
    '- Change no code, commit nothing, push nothing, move nothing.',
    '- Write one list line per success criterion, starting "met:" or "not met:", with the evidence. Run',
    `  node ${o.cli} ticket gate ${o.key} --kind criteria --file <path>`,
    '  and end your turn. Do not use AskUserQuestion.',
    '- If you cannot go on, open a gate of kind blocked with the reason and end your turn.',
  ].join('\n');
}

export function releaseText(key: string): string {
  return `Meet released the hold on ${key}. Push, open the PRs, comment, move the ticket to Code Review in Progress and share the evidence page. Then run the code review and open the findings gate.`;
}

export function sendBackText(key: string, note: string): string {
  return `Meet sent ${key} back before push with this note:\n${note}\nWork on it, then open the ship gate again.`;
}

export function fixText(key: string, picked: string[]): string {
  return `Meet's answer on ${key}. Fix these and nothing else:\n${picked.map((p) => `- ${p}`).join('\n')}\nThen push, republish the evidence and report. Do not open another gate.`;
}

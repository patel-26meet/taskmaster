const TONE = {
  amber: 'text-term-amber',
  green: 'text-term-green',
  blue: 'text-term-blue',
  dim: 'text-term-dim',
} as const

export function Bracket({ count, label, tone }: { count?: number; label: string; tone: keyof typeof TONE }) {
  return <span className={`font-bold tabular-nums ${TONE[tone]}`}>{`[${count === undefined ? '' : `${count} `}${label}]`}</span>
}

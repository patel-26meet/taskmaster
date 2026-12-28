export function Prompt({ command }: { command: string }) {
  return (
    <div data-testid="prompt" className="min-w-0 break-words text-sm font-bold text-term-green">
      <span className="font-normal text-term-dim">~/taskmaster $ </span>
      {command}
      <span
        data-testid="prompt-cursor"
        aria-hidden="true"
        className="ml-0.5 inline-block h-[1.1em] w-[0.6em] translate-y-[0.2em] bg-term-green animate-term-blink motion-reduce:animate-none"
      />
    </div>
  )
}

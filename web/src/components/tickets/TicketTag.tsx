/** The small key of the ticket a session works on. */
export function TicketTag({ ticket }: { ticket: string | null | undefined }) {
  if (!ticket) return null
  return <span className="shrink-0 border border-term-line-hi px-1 text-2xs font-bold text-term-blue">{ticket}</span>
}

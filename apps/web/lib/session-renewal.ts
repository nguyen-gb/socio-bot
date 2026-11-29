/** An absolute deadline survives delayed/background timers without extra time. */
export function renewalPromptState(now: number, expiresAt: number, deadline?: number) {
  const untilExpiry = expiresAt - now;
  if (!Number.isFinite(untilExpiry) || untilExpiry <= 0 || untilExpiry > 5 * 60_000) {
    return { deadline, remaining: 0 };
  }
  const nextDeadline = deadline ?? now + 30_000;
  return { deadline: nextDeadline, remaining: Math.max(0, Math.ceil((nextDeadline - now) / 1_000)) };
}

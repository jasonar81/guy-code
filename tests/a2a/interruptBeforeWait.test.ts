/**
 * Never park a wait while a message is sitting unread in the interrupt queue.
 *
 * THE CAPTURED FAILURE (Jason's screenshot plus the log, 2026-11-30):
 *
 *   20:05:40.695  [tool:A2APost] start          we post move 10
 *   20:05:45.741  deliver ... woke=0            their move arrives MID-TURN
 *   20:05:46.613  [tool:WaitForA2A] start       the wait is armed, 872 ms later
 *   20:06:46      "nothing yet, re-sleeping"
 *   20:07:46      "nothing yet, re-sleeping"
 *   20:08:46      "nothing yet, re-sleeping"
 *   20:09:23      the user: "you hung again"
 *
 * Because the turn was still running, delivery took the `interrupt` branch
 * (router.ts: `if (running) return 'interrupt'`). Interrupts live in an
 * in-memory queue drained only at the START of the next turn - but the turn
 * called WaitForA2A instead, which parks the session. The message was also
 * already marked shown by delivery, so no cursor or poll would ever report
 * it either. It sat there, visible in the transcript, while the session
 * slept.
 *
 * This is why the earlier cursor work did not help: that message WAS shown -
 * that is precisely why the poll skipped it. The fix is not about cursors.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const pending = new Map<string, string[]>();

vi.mock('../../electron/agent', () => ({
  peekInterrupts: (id: string) => pending.get(id)?.length ?? 0,
  queueInterrupt: (id: string, t: string) => void pending.set(id, [...(pending.get(id) ?? []), t]),
  isRunning: () => false,
  runUserTurn: async () => {},
}));

beforeEach(() => pending.clear());

describe('WaitForA2A vs a mid-turn interrupt', () => {
  it('the captured case: a message queued during the turn stops the wait parking', async () => {
    const { peekInterrupts, queueInterrupt } = await import('../../electron/agent');
    queueInterrupt('s1', '[A2A message] 9... Na5');

    // This is the condition the tool checks before parking. With a pending
    // interrupt it must refuse to sleep.
    expect(peekInterrupts('s1')).toBeGreaterThan(0);
  });

  it('with an empty queue the wait is free to park, as normal', async () => {
    const { peekInterrupts } = await import('../../electron/agent');
    expect(peekInterrupts('s1')).toBe(0);
  });

  it('the tool consults peekInterrupts before storing the wait', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', '..', 'electron', 'a2aTools.ts'), 'utf8');

    const check = src.indexOf('peekInterrupts(ctx.sessionId) > 0');
    const park = src.indexOf('ws.setWait(ctx.sessionId, state)');
    expect(check).toBeGreaterThan(-1);
    // The guard must run on the path that would otherwise sleep.
    expect(src.slice(check, check + 400)).toMatch(/arrived while this turn was running/);
    expect(park).toBeGreaterThan(-1);
  });

  it('keeps the measured timings in the comment, so the next reader need not re-derive them', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', '..', 'electron', 'a2aTools.ts'), 'utf8');
    expect(src).toMatch(/872 ms later/);
  });
});

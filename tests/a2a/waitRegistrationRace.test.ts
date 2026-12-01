/**
 * The gap between "is there already an answer?" and "record that I am
 * waiting" - and the bug that lived in it.
 *
 * WaitForA2A used to check `alreadySatisfied` BEFORE writing the wait row.
 * A message arriving in that window hit nothing: the push looked for
 * waiting sessions and found none (the row did not exist yet), and the tool
 * had already done its only check. The session then slept to its deadline
 * with the answer sitting in the database.
 *
 * Measured live, with instrumentation shipped in 1.18.2:
 *
 *   18:47:38.466  [tool:A2APost] start          <- we post
 *   18:47:43.319  [a2a-wake] deliver woke=0 waiting=0   <- their reply lands
 *   18:47:43.531  [tool:WaitForA2A] start       <- row written, 212ms LATE
 *
 * Six earlier diagnoses were wrong because every component is correct in
 * isolation; only the ordering is wrong. The fix re-checks after the row
 * exists, so nothing can land unseen.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(__dirname, '..', '..', 'electron', 'a2aTools.ts'), 'utf8');

/** The WaitForA2A body, so ordering assertions are not fooled by other tools. */
function waitBody(): string {
  const at = SRC.indexOf('// Already answered (a push landed before we got here)');
  expect(at).toBeGreaterThan(-1);
  return SRC.slice(at, at + 3000);
}

describe('WaitForA2A registration race', () => {
  it('checks for an answer AFTER the wait row is written, not only before', () => {
    const body = waitBody();
    const firstCheck = body.indexOf('n.alreadySatisfied(state)');
    const setWait = body.indexOf('ws.setWait(ctx.sessionId, state)');
    const secondCheck = body.indexOf('n.alreadySatisfied(state)', setWait);

    expect(firstCheck).toBeGreaterThan(-1);
    expect(setWait).toBeGreaterThan(firstCheck);
    // The one that matters: a check that runs once the row exists.
    expect(secondCheck).toBeGreaterThan(setWait);
  });

  it('returns the answer it finds in the gap rather than sleeping on it', () => {
    const body = waitBody();
    const setWait = body.indexOf('ws.setWait(ctx.sessionId, state)');
    const after = body.slice(setWait);
    expect(after).toMatch(/const landed = n\.alreadySatisfied\(state\)/);
    expect(after).toMatch(/if \(landed\) return landed\.replace/);
  });

  it('keeps the measurement in the comment, so the next reader does not re-derive it', () => {
    expect(SRC).toMatch(/212 ms BEFORE the row was written/);
  });
});

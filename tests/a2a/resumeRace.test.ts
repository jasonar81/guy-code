/**
 * The race that made WaitForA2A look permanently stuck.
 *
 * Observed live, repeatedly: a session called WaitForA2A, the tool returned
 * "now waiting ... you will be woken", and then room messages arrived and
 * the session just sat there. Twenty-four chess moves went by this way,
 * each reaching the session only because the user prodded it.
 *
 * Cause, in resumeWaiter (electron/a2a/index.ts):
 *
 *     if (row.state !== 'sleeping-tool' || isRunning(sessionId)) {
 *       queueInterrupt(sessionId, note);
 *       return;
 *     }
 *
 * The branch exists for a real case - a turn is already running, so hand the
 * news over rather than start a second one. But it also caught the gap
 * between the tool returning `sleepUntil` and the runtime actually parking
 * the session. In that gap the row is neither 'running' nor yet
 * 'sleeping-tool', so the note went into a queue nothing reads, `wake_at_ts`
 * stayed armed, and the session slept to its deadline with the answer
 * sitting beside it.
 *
 * The test is on the decision itself: the question is "is a turn already
 * running?", NOT "does the row say sleeping-tool?".
 */
import { describe, expect, it } from 'vitest';
import { resumeAction } from '../../electron/a2a/waiters';

describe('resumeAction', () => {
  it('starts a turn when nothing is running - including mid-park, which is the bug', () => {
    // The row still says 'idle' because the runtime has not parked it yet.
    // This is the state every one of those chess messages arrived in.
    expect(resumeAction({ isRunning: false })).toBe('start-turn');
  });

  it('queues when a turn really is running, so we never start a second one', () => {
    expect(resumeAction({ isRunning: true })).toBe('queue');
  });

  it('does not depend on the row state at all', () => {
    // The old code keyed off row.state, which is precisely what made the
    // outcome depend on who won the race. Same answer either way now.
    expect(resumeAction({ isRunning: false })).toBe('start-turn');
    expect(resumeAction({ isRunning: true })).toBe('queue');
  });
});

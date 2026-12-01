/**
 * The plugin must keep waiting, not hand the decision back every 5 minutes.
 *
 * Observed: Jason's Claude Code session went quiet for ~20 minutes and then
 * asked him whether it should keep listening. Cause: `a2a_wait_any`
 * defaulted to a 300 s block, and each empty return gave the model a chance
 * to stop - which it took. Two consecutive waits is exactly the 20 minutes
 * he saw.
 *
 * Worse, the empty-return text told it "new messages also arrive on their
 * own". They do not: nothing wakes a Claude Code session. That sentence is
 * the same false claim that caused the silence this plugin was meant to
 * fix, and it had survived two earlier editing passes - hence this test.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PLUGIN = join(__dirname, '..', '..', '..', 'integrations', 'claude-code-a2a', 'plugins', 'a2a-peer');
const read = (...p: string[]) => readFileSync(join(PLUGIN, ...p), 'utf8');

describe('a2a_wait_any blocks for as long as the transport allows', () => {
  const ops = read('src', 'roomOps.ts');

  it('defaults to the maximum block, not 300 s', () => {
    expect(ops).toMatch(/Number\(a\?\.timeout_s\) \|\| MAX_WAIT_ANY_S/);
    expect(ops).not.toMatch(/Number\(a\?\.timeout_s\) \|\| 300/);
  });

  it('stays inside the MCP transport timeout', () => {
    const max = Number(/MAX_WAIT_ANY_S = (\d+)/.exec(ops)?.[1]);
    const transportMs = Number(/\? (\d+) \* 60_000 :/.exec(read('src', 'mcp.ts'))?.[1]) * 60_000;
    expect(max * 1000).toBeLessThan(transportMs); // 600 s < 660 s
  });
});

describe('the schema the model reads matches what the code does', () => {
  const tools = read('src', 'tools.ts');

  // Found by the peer session, not by me: I changed the runtime default to
  // 600 and left two schema strings saying "default 300". The model reads
  // the schema, so it was passing 300 explicitly and undoing the fix. A
  // description that contradicts the code is worse than no description.
  it('no longer advertises a 300 s default', () => {
    expect(tools).not.toMatch(/default 300/);
  });

  it('tells the model to omit the timeout rather than pick one', () => {
    expect(tools).toMatch(/the default is the maximum, 600/);
  });

  it('a2a_wait also defaults to the maximum, not 120 s', () => {
    const ops = read('src', 'ops.ts');
    expect(ops).not.toMatch(/Number\(a\?\.timeout_s\) \|\| 120/);
    expect(ops).toMatch(/Number\(a\?\.timeout_s\) \|\| MAX_WAIT_S/);
  });
});

describe('the empty-return text tells the truth', () => {
  const ops = read('src', 'roomOps.ts');

  it('never claims messages arrive on their own', () => {
    // Only the strings actually returned to the model - the warning comment
    // above the fix quotes the old wording on purpose.
    const returned = ops.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'));
    expect(returned.join('\n')).not.toMatch(/arrive on their own/);
  });

  it('says not-yet and to call again', () => {
    expect(ops).toMatch(/NOT YET/);
    expect(ops).toMatch(/CALL a2a_wait_any AGAIN NOW/);
  });
});

describe('the skill agrees with the tool', () => {
  const skill = read('skills', 'a2a-coordination', 'SKILL.md');

  it('no longer tells the model to end its turn instead of waiting', () => {
    // The exact line that contradicted the fix.
    expect(skill).not.toMatch(/Long waits: \*\*do not wait\*\*/);
  });

  it('tells it to call again on an empty return', () => {
    expect(skill).toMatch(/When it returns with nothing, call it again/);
  });

  it('does not promise that a task update will reach an idle session', () => {
    expect(skill).toMatch(/only surfaces if your session happens to be listening/);
  });
});

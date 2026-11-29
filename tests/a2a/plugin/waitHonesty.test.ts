/**
 * Two real failures from live use, both caused by the plugin telling the
 * model something untrue.
 *
 * 1. Claude Code said "its reply will show up here and I'll pass it along",
 *    then ended its turn. Nothing wakes a Claude Code session, so the reply
 *    was never seen. It did the same again later: watched for 90 seconds,
 *    got nothing, and stopped - treating one empty wait as "nobody will
 *    reply". Both tool descriptions actively encouraged this, saying "end
 *    your turn: the result arrives on its own". It does not.
 *
 * 2. The session was reported as channel-capable when it was not. Any tool
 *    ack of a delivered item set channel_ok=true, so acking after polling
 *    looked exactly like acking after a live channel push. The audit showed
 *    the item had arrived via the UserPromptSubmit hook 15 seconds earlier.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PLUGIN = join(__dirname, '..', '..', '..', 'integrations', 'claude-code-a2a', 'plugins', 'a2a-peer');
const read = (...p: string[]) => readFileSync(join(PLUGIN, ...p), 'utf8');

describe('the wait tools tell the truth about not waking up', () => {
  const tools = read('src', 'tools.ts');

  it('neither wait tool claims the result arrives on its own', () => {
    // The exact wording that produced the bug.
    expect(tools).not.toMatch(/end your turn: the result arrives on its own/);
    expect(tools).not.toMatch(/end your turn: messages also arrive on their own/);
  });

  it('a2a_wait_any says nothing wakes the session, and to call it again', () => {
    const at = tools.indexOf("name: 'a2a_wait_any'");
    const desc = tools.slice(at, at + 1800);
    expect(desc).toMatch(/NOTHING WAKES YOU/);
    expect(desc).toMatch(/CALL THIS AGAIN/);
    expect(desc).toMatch(/Never say you will pass a reply along later/);
  });

  it('a2a_wait says the same, since it was equally misleading', () => {
    const at = tools.indexOf("name: 'a2a_wait'");
    const desc = tools.slice(at, at + 900);
    expect(desc).toMatch(/does NOT arrive on its own/);
    expect(desc).toMatch(/call this again/i);
  });

  it('the skill spells out the consequence of stopping', () => {
    const skill = read('skills', 'a2a-coordination', 'SKILL.md');
    expect(skill).toMatch(/You do not wake up when a message arrives/);
    expect(skill).toMatch(/Never promise to pass a reply along later/);
    expect(skill).toMatch(/One 90-second wait is not waiting/);
  });
});

describe('channel detection needs a real channel push', () => {
  it('a tool ack only proves channels work when the item came down the channel', () => {
    const ops = read('src', 'ops.ts');
    expect(ops).toMatch(/delivered_via === 'channel'/);
    // The old form set it on ANY tool ack of a delivered item.
    expect(ops).not.toMatch(/if \(it && it\.delivered_ts && ctx\.sessionId/);
  });

  it('only the channel path records how an item was delivered', () => {
    const inbox = read('src', 'inbox.ts');
    expect(inbox).toMatch(/delivered_via = COALESCE\(delivered_via, 'channel'\)/);
    expect(inbox).toMatch(/delivered_via: string \| null/);
  });

  it('the column is added with a guard, since ALTER TABLE is not idempotent', () => {
    const db = read('src', 'db.ts');
    expect(db).toMatch(/columnsOf\('inbox'\)\.includes\('delivered_via'\)/);
    expect(db).toMatch(/ALTER TABLE inbox ADD COLUMN delivered_via TEXT/);
  });
});

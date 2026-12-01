/**
 * The reasoning-discipline section must stay in the shipped system prompt.
 *
 * These seven habits were not invented: each one is a failure that actually
 * happened and cost something. They were originally written only into the
 * local memory tree, which helps one install and nobody else - Jason's
 * point: "if you don't write that down somewhere in the code for guy code,
 * how will it help other sessions or other people running guy code?"
 *
 * So they ship in the prompt, and this test stops them being quietly
 * dropped or watered down in a later edit.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(__dirname, '..', 'electron', 'anthropic.ts'), 'utf8');

describe('system prompt: reasoning discipline', () => {
  it('ships the section', () => {
    expect(SRC).toMatch(/CRITICAL — reasoning discipline/);
  });

  it.each([
    ['close the loop', /CLOSE THE LOOP\. A correct finding must govern your very next action/],
    ['measure first', /MEASURE BEFORE THEORISING/],
    ['enumerate', /ENUMERATE BEFORE COMMITTING/],
    ['re-derive state', /RE-DERIVE STATE, DON'T TRUST YOUR RUNNING SUMMARY/],
    ['both halves', /CHECK BOTH HALVES OF ANY CLAIM/],
    ['wrong layer', /WHEN A DIAGNOSIS KEEPS BEING WRONG, THE LAYER IS WRONG/],
    ['report verified', /REPORT WHAT YOU VERIFIED, NOT WHAT YOU EXPECT/],
    ['too-good result', /A RESULT THAT COMES OUT TOO WELL IS A BUG REPORT ABOUT YOUR REASONING/],
    ['favourable claims', /VERIFY HARDEST WHAT IS IN YOUR FAVOUR/],
    ['one success', /ONE SUCCESS IS NOT A FIX/],
    ['failing test', /A TEST THAT HAS NOT FAILED PROVES NOTHING/],
    ['test the capture', /THE TEST MUST BE THE CAPTURED FAILURE, NOT YOUR THEORY OF IT/],
  ])('keeps the "%s" habit', (_name, re) => {
    expect(SRC).toMatch(re);
  });

  it('covers the sufficiency trap, not just the one-sided check', () => {
    // Rule 5 was in the prompt and still got broken, because writing "both
    // halves" does not stop you ending the list as soon as you can decide.
    // "Nothing does X" from a partial search is the residual failure.
    expect(SRC).toMatch(/DO NOT STOP ENUMERATING WHEN THE ANSWER IS MERELY SUFFICIENT/);
    expect(SRC).toMatch(/a partial search can never establish it/);
  });

  it('carries no domain-specific jargon that would narrow where it applies', () => {
    // The rules were learned partly through a game, and the first drafts said
    // so - "counting defenders but not attackers". That framing invites the
    // reader to file them under games rather than under code and writing.
    const section = SRC.slice(SRC.indexOf('reasoning discipline'), SRC.indexOf('Workflow rules:'));
    for (const word of ['chess', 'square', 'attacker', 'defender', 'rook', 'knight', 'bishop', 'pawn', 'checkmate']) {
      expect(section.toLowerCase()).not.toContain(word);
    }
  });

  it('admits where rule 5 has measurably failed, so nobody re-sharpens it a fourth time', () => {
    // It was rewritten three times and still produced sixteen instances of
    // the same error in one task. A rule that overstates its own power is
    // worse than one that names its limit and points at the mechanism.
    expect(SRC).toMatch(/Knowing it does not install it/);
    expect(SRC).toMatch(/SOMETHING OUTSIDE YOU re-deriving the claim independently/);
  });

  it('rule 5 is a procedure, not just a principle', () => {
    // It was in the prompt as a principle and still got violated twice in
    // three steps. What works is executing it on the page, so the wording
    // must demand that the other half be written out before committing.
    expect(SRC).toMatch(/Knowing this rule is NOT enough/);
    expect(SRC).toMatch(/WRITE the other half out, in the message, before you commit/);
    expect(SRC).toMatch(/never "A is fine" without naming what you compared it against/);
  });

  it('keeps the concrete evidence, not just the slogans', () => {
    // A rule with no example behind it gets rationalised away. These are the
    // specific incidents that produced the rules.
    expect(SRC).toMatch(/six wrong diagnoses/);
    expect(SRC).toMatch(/the test must fail against the old code first/);
    expect(SRC).toMatch(/instrument the live path/);
  });

  it('sits before the workflow rules, where it is read as setup not postscript', () => {
    expect(SRC.indexOf('reasoning discipline')).toBeLessThan(SRC.indexOf('Workflow rules:'));
  });
});

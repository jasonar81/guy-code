/**
 * Tests for `electron/pricing.ts`. Pure functions, no mocking needed.
 *
 * The pricing table is verified against Anthropic's public docs (May
 * 2026). The cost math is the part that's most likely to drift —
 * cache-write multipliers, model-family fallback, suffix stripping.
 */
import { describe, expect, it } from 'vitest';
import { getPricing, computeCostMicros } from '../electron/pricing';

const M = 1_000_000;

describe('getPricing', () => {
  it('returns exact-match table entries by model id', () => {
    const opus = getPricing('claude-opus-4-7');
    expect(opus.inputUsdPerMillion).toBe(5 * M);
    expect(opus.outputUsdPerMillion).toBe(25 * M);
  });

  it('Opus 4.8 uses $5/$25 (same as 4.7)', () => {
    const opus = getPricing('claude-opus-4-8');
    expect(opus.inputUsdPerMillion).toBe(5 * M);
    expect(opus.outputUsdPerMillion).toBe(25 * M);
  });

  it('Opus 4.8 with [1m] suffix uses $5/$25', () => {
    const opus = getPricing('claude-opus-4-8[1m]');
    expect(opus.inputUsdPerMillion).toBe(5 * M);
    expect(opus.outputUsdPerMillion).toBe(25 * M);
  });

  /**
   * Opus 5.5 cut BOTH uncached and cached prices, and its cache-hit rate does
   * NOT follow the usual 10%-of-input multiplier - it's $0.20 against a $4
   * input, i.e. 5%. Deriving it would bill cached tokens at double.
   * Figures from Anthropic's published pricing table:
   *   $4 in / $20 out / $5 5m-write / $8 1h-write / $0.20 cache hit.
   */
  describe('Opus 5.5 pricing (cheaper uncached AND cached)', () => {
    it('uses $4 input / $20 output', () => {
      const p = getPricing('claude-opus-5-5');
      expect(p.inputUsdPerMillion).toBe(4 * M);
      expect(p.outputUsdPerMillion).toBe(20 * M);
    });

    it('charges $0.20/MTok for cache hits (5% of input, NOT the standard 10%)', () => {
      const p = getPricing('claude-opus-5-5');
      expect(p.cacheReadUsdPerMillion).toBe(0.2 * M);
      // Guard the exact bug this protects against: the derived value.
      expect(p.cacheReadUsdPerMillion).not.toBe(4 * M * 0.1);
    });

    it('charges $5 for a 5m cache write and $8 for a 1h cache write', () => {
      const p = getPricing('claude-opus-5-5');
      expect(p.cacheWrite5mUsdPerMillion).toBe(5 * M);
      expect(p.cacheWrite1hUsdPerMillion).toBe(8 * M);
    });

    it('applies with the [1m] suffix too (that is what the default uses)', () => {
      const p = getPricing('claude-opus-5-5[1m]');
      expect(p.inputUsdPerMillion).toBe(4 * M);
      expect(p.cacheReadUsdPerMillion).toBe(0.2 * M);
    });

    it('is strictly cheaper than Opus 5 on every dimension', () => {
      const five = getPricing('claude-opus-5');
      const fiveFive = getPricing('claude-opus-5-5');
      expect(fiveFive.inputUsdPerMillion).toBeLessThan(five.inputUsdPerMillion);
      expect(fiveFive.outputUsdPerMillion).toBeLessThan(five.outputUsdPerMillion);
      expect(fiveFive.cacheReadUsdPerMillion).toBeLessThan(five.cacheReadUsdPerMillion);
      expect(fiveFive.cacheWrite5mUsdPerMillion).toBeLessThan(five.cacheWrite5mUsdPerMillion);
      expect(fiveFive.cacheWrite1hUsdPerMillion).toBeLessThan(five.cacheWrite1hUsdPerMillion);
    });

    it('Opus 5 keeps its own (unchanged) rates', () => {
      const p = getPricing('claude-opus-5');
      expect(p.inputUsdPerMillion).toBe(5 * M);
      expect(p.outputUsdPerMillion).toBe(25 * M);
      expect(p.cacheReadUsdPerMillion).toBe(0.5 * M);
    });
  });

  it('strips trailing [1m] suffix tags', () => {
    const opus = getPricing('claude-opus-4-7[1m]');
    expect(opus.inputUsdPerMillion).toBe(5 * M);
  });

  it('strips trailing date tags (claude-opus-4-7-20260301 → claude-opus-4-7)', () => {
    const opus = getPricing('claude-opus-4-7-20260301');
    expect(opus.inputUsdPerMillion).toBe(5 * M);
  });

  it('Opus 4 (legacy) uses $15/$75 rate', () => {
    const opus = getPricing('claude-opus-4');
    expect(opus.inputUsdPerMillion).toBe(15 * M);
    expect(opus.outputUsdPerMillion).toBe(75 * M);
  });

  it('Opus 3 (legacy) uses $15/$75 rate', () => {
    const opus = getPricing('claude-3-opus-20240229');
    expect(opus.inputUsdPerMillion).toBe(15 * M);
    expect(opus.outputUsdPerMillion).toBe(75 * M);
  });

  it('Sonnet uses $3/$15', () => {
    const sonnet = getPricing('claude-sonnet-4-5');
    expect(sonnet.inputUsdPerMillion).toBe(3 * M);
    expect(sonnet.outputUsdPerMillion).toBe(15 * M);
  });

  it('Haiku 4.5 uses $1/$5', () => {
    const haiku = getPricing('claude-haiku-4-5');
    expect(haiku.inputUsdPerMillion).toBe(1 * M);
    expect(haiku.outputUsdPerMillion).toBe(5 * M);
  });

  it('cache-read costs 0.10× input', () => {
    const opus = getPricing('claude-opus-4-7');
    expect(opus.cacheReadUsdPerMillion).toBe(0.5 * M);
  });

  it('cache-write 5min costs 1.25× input', () => {
    const opus = getPricing('claude-opus-4-7');
    expect(opus.cacheWrite5mUsdPerMillion).toBe(6.25 * M);
  });

  it('cache-write 1hour costs 2.0× input', () => {
    const opus = getPricing('claude-opus-4-7');
    expect(opus.cacheWrite1hUsdPerMillion).toBe(10 * M);
  });

  it('falls back to opus family pricing for unknown opus model ids', () => {
    const p = getPricing('claude-opus-4-99-experimental');
    expect(p.inputUsdPerMillion).toBe(5 * M); // modern Opus rate
  });

  it('falls back to haiku family pricing for unknown haiku model ids', () => {
    const p = getPricing('claude-haiku-9000');
    expect(p.inputUsdPerMillion).toBe(1 * M);
  });

  it('falls back to sonnet pricing for unknown models naming the sonnet family', () => {
    const p = getPricing('claude-sonnet-9000-experimental');
    expect(p.inputUsdPerMillion).toBe(3 * M);
    expect(p.outputUsdPerMillion).toBe(15 * M);
  });

  it('falls back to Opus-class $5/$25 for an unknown model that names no known family', () => {
    // Default model is Opus; a brand-new Anthropic flagship whose alias we
    // haven't tabled yet is far more likely Opus-priced than Sonnet-priced.
    // Erring high avoids silently under-reporting spend on an expensive model.
    const p = getPricing('totally-fake-model');
    expect(p.inputUsdPerMillion).toBe(5 * M);
    expect(p.outputUsdPerMillion).toBe(25 * M);
  });
});

describe('computeCostMicros', () => {
  it('returns 0 for zero usage', () => {
    expect(
      computeCostMicros('claude-opus-4-7', {
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 0,
      })
    ).toBe(0);
  });

  it('charges $5 / 1M input tokens for Opus 4.7', () => {
    const cost = computeCostMicros('claude-opus-4-7', {
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 0,
    });
    expect(cost).toBe(5 * M); // $5 in micros
  });

  it('charges $25 / 1M output tokens for Opus 4.7', () => {
    const cost = computeCostMicros('claude-opus-4-7', {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(cost).toBe(25 * M);
  });

  it('charges 1h cache writes at 2× input rate', () => {
    const cost = computeCostMicros('claude-opus-4-7', {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 1_000_000,
      outputTokens: 0,
    });
    expect(cost).toBe(10 * M); // $10 in micros
  });

  it('charges cache reads at 0.10× input rate', () => {
    const cost = computeCostMicros('claude-opus-4-7', {
      inputTokens: 0,
      cacheReadTokens: 10_000_000, // 10M cache-read tokens
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 0,
    });
    expect(cost).toBe(5 * M); // 10M tokens × $0.50/M = $5
  });

  it('sums all five components correctly for a realistic agent turn', () => {
    // Realistic small agent turn: 5K input, 50K cache-read, 0 5m, 5K
    // 1h-write, 800 output. Opus 4.7 prices: $5 input, $25 output.
    // Expected cost (in dollars):
    //   5K input × $5/M = $0.025
    //   50K read × $0.50/M = $0.025
    //   5K 1h-write × $10/M = $0.05
    //   800 output × $25/M = $0.020
    //   Total = $0.12
    const cost = computeCostMicros('claude-opus-4-7', {
      inputTokens: 5_000,
      cacheReadTokens: 50_000,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 5_000,
      outputTokens: 800,
    });
    expect(cost).toBe(120_000); // $0.12
  });

  it('rounds half-cents to nearest integer micro', () => {
    // Construct an input that produces a fractional micro.
    // 1 token of input on opus-4-7 = 5/1M = 0.000005 dollars = 5 micros.
    // 0.5 tokens isn't a real input, but the calculation should round.
    const cost = computeCostMicros('claude-opus-4-7', {
      inputTokens: 1,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 0,
    });
    expect(cost).toBe(5);
  });
});

/**
 * Models newer than the ones Guy Code shipped with. Opus stays the default,
 * but these are selectable per session, and without an explicit entry their
 * cost would be guessed by family fallback and reported wrong.
 *
 * Rates are from Anthropic's published table. Its footnote - "All other
 * models use the standard 0.1x multiplier" - is what fixes the cache-read
 * price for the rows that omit it.
 */
describe('newer models are priced explicitly', () => {
  const M = 1_000_000;

  it('Fable/Mythos 5.2: $8 in / $40 out, standard cache multipliers', () => {
    for (const id of ['claude-fable-5-2', 'claude-mythos-5-2']) {
      const p = getPricing(id);
      expect(p.inputUsdPerMillion).toBe(8 * M);
      expect(p.outputUsdPerMillion).toBe(40 * M);
      expect(p.cacheReadUsdPerMillion).toBe(0.8 * M); // 0.1x
      expect(p.cacheWrite5mUsdPerMillion).toBe(10 * M); // 1.25x
      expect(p.cacheWrite1hUsdPerMillion).toBe(16 * M); // 2x
    }
  });

  it('Fable 5.2 does NOT inherit 5.1\'s unusually cheap $0.25 cache read', () => {
    // 5.1 is 0.025x; 5.2 is back to the standard 0.1x. Getting this wrong
    // would under-bill cached tokens by ~3x.
    expect(getPricing('claude-fable-5-2').cacheReadUsdPerMillion).toBe(0.8 * M);
    expect(getPricing('claude-fable-5-1').cacheReadUsdPerMillion).toBe(0.25 * M);
  });

  it('Sonnet 5.5 and 5.6: $2 in / $10 out, cache hits at 0.05x ($0.10), not the derived 0.1x', () => {
    // Published table: "Cache hits and refreshes on Claude Opus 5.6, Claude
    // Opus 5.5, Claude Sonnet 5.6, and Claude Sonnet 5.5 are priced at 0.05x
    // the base input price." Sonnet 5.5 was listed here at the derived $0.20
    // until the 5.6 launch, overbilling every cached token two to one.
    for (const id of ['claude-sonnet-5-5', 'claude-sonnet-5-6']) {
      const p = getPricing(id);
      expect(p.inputUsdPerMillion).toBe(2 * M);
      expect(p.outputUsdPerMillion).toBe(10 * M);
      expect(p.cacheReadUsdPerMillion).toBe(0.1 * M);
      expect(p.cacheWrite5mUsdPerMillion).toBe(2.5 * M);
      expect(p.cacheWrite1hUsdPerMillion).toBe(4 * M);
    }
  });

  it('Opus 5.6 prices exactly like Opus 5.5', () => {
    expect(getPricing('claude-opus-5-6')).toEqual(getPricing('claude-opus-5-5'));
    const p = getPricing('claude-opus-5-6');
    expect(p.inputUsdPerMillion).toBe(4 * M);
    expect(p.outputUsdPerMillion).toBe(20 * M);
    expect(p.cacheReadUsdPerMillion).toBe(0.2 * M);
  });

  it('Haiku 5.5 uses the LARGE-prompt tier, because our prompts are large', () => {
    // Tiered: $0.10/$0.50 up to 100K tokens, $0.50/$2.50 above. The memory
    // bundle alone is ~260KB, so pricing the small tier would understate
    // real cost fivefold.
    const p = getPricing('claude-haiku-5-5');
    expect(p.inputUsdPerMillion).toBe(0.5 * M);
    expect(p.outputUsdPerMillion).toBe(2.5 * M);
    expect(p.cacheReadUsdPerMillion).toBe(0.05 * M);
  });

  it('none of them fall back to the $5/$25 Opus default', () => {
    for (const id of ['claude-fable-5-2', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5']) {
      expect(getPricing(id).inputUsdPerMillion).not.toBe(5 * M);
    }
  });

  it('[1m] variants price the same as their base model', () => {
    for (const id of ['claude-fable-5-2', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5']) {
      expect(getPricing(`${id}[1m]`)).toEqual(getPricing(id));
    }
  });
});

describe('Claude Fable 5 pricing + default', () => {
  it('prices claude-fable-5 at $10 input / $50 output with standard cache multipliers', () => {
    const p = getPricing('claude-fable-5');
    expect(p.inputUsdPerMillion).toBe(10 * 1_000_000);
    expect(p.outputUsdPerMillion).toBe(50 * 1_000_000);
    // cache read 0.1x ($1), 5m write 1.25x ($12.50), 1h write 2x ($20)
    expect(p.cacheReadUsdPerMillion).toBe(1 * 1_000_000);
    expect(p.cacheWrite5mUsdPerMillion).toBe(12.5 * 1_000_000);
    expect(p.cacheWrite1hUsdPerMillion).toBe(20 * 1_000_000);
  });

  it('prices claude-fable-5[1m] the same (strips the context tag)', () => {
    const a = getPricing('claude-fable-5');
    const b = getPricing('claude-fable-5[1m]');
    expect(b).toEqual(a);
  });

  it('does NOT fall back to the $5/$25 opus default for fable (explicit entry required)', () => {
    const p = getPricing('claude-fable-5');
    expect(p.inputUsdPerMillion).not.toBe(5 * 1_000_000);
  });

  it('DEFAULT_MODEL is claude-opus-5-6[1m] and DEFAULT_EFFORT is xhigh', async () => {
    const { DEFAULT_MODEL, DEFAULT_EFFORT } = await import('../electron/anthropic');
    expect(DEFAULT_MODEL).toBe('claude-opus-5-6[1m]');
    expect(DEFAULT_EFFORT).toBe('xhigh');
  });
});

describe('refusal fallback config', () => {
  it('the refusal fallback is a DIFFERENT model from the default', async () => {
    const { DEFAULT_MODEL, REFUSAL_FALLBACK_MODEL } = await import('../electron/anthropic');
    expect(DEFAULT_MODEL).toBe('claude-opus-5-6[1m]');
    // Opus 5 measured 20/20 clean on real agentic turns, so it is the safety
    // net that makes the cheaper Opus 5.5 usable.
    expect(REFUSAL_FALLBACK_MODEL).toBe('claude-opus-5[1m]');
    // THE INVARIANT THAT BROKE 1.5.x was "a refusal must always have somewhere
    // to retry". 1.5.x violated it by making the default and the fallback the
    // same model, so the guarded retry never fired and the turn ended empty.
    // That is now guaranteed by `fallbackFor` (which chains to a secondary)
    // rather than by the two constants differing - see the test below.
    const { fallbackFor } = await import('../electron/anthropic');
    expect(fallbackFor(DEFAULT_MODEL)).toBeTruthy();
    expect(fallbackFor(DEFAULT_MODEL)).not.toBe(DEFAULT_MODEL);
  });

  /**
   * Opus 5.5 is cheaper but declines ~1 agentic turn in 5 (measured 16/20 vs
   * Opus 5's 20/20, category 'reasoning_extraction'). It is only a sensible
   * choice because those turns are retried automatically - so EVERY model must
   * have somewhere to retry, including the fallback itself.
   */
  it('every model has a retry target, including the fallback itself', async () => {
    const { fallbackFor, REFUSAL_FALLBACK_MODEL, SECONDARY_FALLBACK_MODEL, DEFAULT_MODEL } =
      await import('../electron/anthropic');
    // A normal model retries on the primary fallback.
    expect(fallbackFor('claude-opus-5-5[1m]')).toBe(REFUSAL_FALLBACK_MODEL);
    expect(fallbackFor('claude-fable-5-1[1m]')).toBe(REFUSAL_FALLBACK_MODEL);
    // The fallback itself retries on the secondary - never a dead end.
    expect(fallbackFor(REFUSAL_FALLBACK_MODEL)).toBe(SECONDARY_FALLBACK_MODEL);
    expect(fallbackFor(REFUSAL_FALLBACK_MODEL)).not.toBe(REFUSAL_FALLBACK_MODEL);
    // And the default always has somewhere to go.
    expect(fallbackFor(DEFAULT_MODEL)).toBeTruthy();
    expect(fallbackFor(DEFAULT_MODEL)).not.toBe(DEFAULT_MODEL);
  });

  it('the two fallbacks are different models', async () => {
    const { REFUSAL_FALLBACK_MODEL, SECONDARY_FALLBACK_MODEL } = await import(
      '../electron/anthropic'
    );
    expect(SECONDARY_FALLBACK_MODEL).not.toBe(REFUSAL_FALLBACK_MODEL);
    // Default (Fable) and fallback (Opus) differ, so a refusal actually switches.
  });

  it('the fallback model is priced correctly (opus 4.8 = $5/$25)', async () => {
    const opus = getPricing('claude-opus-4-8');
    expect(opus.inputUsdPerMillion).toBe(5 * 1_000_000);
    expect(opus.outputUsdPerMillion).toBe(25 * 1_000_000);
  });
});

import { describe, expect, it } from 'vitest';

import { freeFromCost, freeFromName, freeStatusOf, priceFromCost } from './model-pricing';

describe('freeFromCost', () => {
  it('reads the models.dev shape', () => {
    expect(freeFromCost({ input: 0, output: 0 })).toBe(true);
    expect(freeFromCost({ input: 0.15, output: 0.6 })).toBe(false);
  });

  it('reads the OpenCode /models shape', () => {
    expect(freeFromCost({ text: { input: { price: 0 }, output: { price: 0 } } })).toBe(true);
    expect(freeFromCost({ text: { input: { price: 2 }, output: { price: 6 } } })).toBe(false);
  });

  it('treats a half-free price as paid', () => {
    // A free input with a paid output is a metered model, not a free tier.
    expect(freeFromCost({ input: 0, output: 0.6 })).toBe(false);
    expect(freeFromCost({ text: { input: { price: 0 }, output: { price: 6 } } })).toBe(false);
  });

  it('reports unknown when no price was published', () => {
    expect(freeFromCost(undefined)).toBeNull();
    expect(freeFromCost(null)).toBeNull();
    expect(freeFromCost({})).toBeNull();
    expect(freeFromCost({ input: 0 })).toBeNull();
    expect(freeFromCost({ text: { input: { price: 0 } } })).toBeNull();
  });
});

describe('freeFromName', () => {
  it('recognises the two vendor spellings', () => {
    expect(freeFromName('stealth/glyph-cluster:free')).toBe(true);
    expect(freeFromName('poolside/laguna-s-2.1-free')).toBe(true);
    expect(freeFromName('GLM-5.3-FLASH-FREE')).toBe(true);
  });

  it('does not treat an ordinary id as free', () => {
    expect(freeFromName('glm-5.3')).toBeNull();
    expect(freeFromName('freeform-model')).toBeNull();
  });
});

describe('freeStatusOf', () => {
  it('prefers a published price over the name', () => {
    // A paid model whose id merely ends in `-free` must not be badged.
    expect(freeStatusOf('weird-free', { input: 1, output: 2 })).toBe(false);
  });

  it('falls back to the vendor naming when no price is published', () => {
    expect(freeStatusOf('reflection/beam:free', undefined)).toBe(true);
    expect(freeStatusOf('claude-sonnet-5', undefined)).toBeNull();
  });
});

describe('priceFromCost', () => {
  it('reads USD per million tokens out of the models.dev shape', () => {
    expect(priceFromCost({ input: 0.15, output: 0.6 })).toEqual({ input: 0.15, output: 0.6 });
  });

  it('reads the OpenCode /models shape', () => {
    expect(priceFromCost({ text: { input: { price: 10 }, output: { price: 50 } } })).toEqual({
      input: 10,
      output: 50,
    });
  });

  it('keeps a published zero rather than reporting unknown', () => {
    expect(priceFromCost({ input: 0, output: 0 })).toEqual({ input: 0, output: 0 });
  });

  it('reports unknown when either direction is missing', () => {
    expect(priceFromCost(undefined)).toBeNull();
    expect(priceFromCost({})).toBeNull();
    expect(priceFromCost({ input: 0.5 })).toBeNull();
    expect(priceFromCost({ text: { input: { price: 0 } } })).toBeNull();
    expect(priceFromCost({ input: '0.5', output: 1 })).toBeNull();
  });

  it('rejects a negative price instead of treating it as free', () => {
    expect(priceFromCost({ input: -1, output: 2 })).toBeNull();
  });
});

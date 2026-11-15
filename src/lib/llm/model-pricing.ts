/**
 * Whether a provider charges for a model.
 *
 * Three states, because two would force a guess: a provider that publishes no
 * price (CommandCode's `/models` has no `cost` field at all) must not be
 * rendered as "free" just because nothing said otherwise. `null` is unknown and
 * renders no badge; only `true` renders 「免费」.
 */
export type FreeStatus = boolean | null;

/**
 * Zero input **and** zero output price. Two payload shapes exist in the wild:
 *
 * - models.dev / catalog: `{ cost: { input, output } }`
 * - OpenCode `/inference/v1/models`: `{ cost: { text: { input: { price }, output: { price } } } }`
 *
 * `undefined` means the payload carried no price at all; a price of `0` is a
 * published free tier, which is a different fact from a missing field.
 */
export function freeFromCost(cost: unknown): FreeStatus {
  if (typeof cost !== 'object' || cost === null) return null;
  const record = cost as Record<string, unknown>;

  const text = record.text;
  if (typeof text === 'object' && text !== null) {
    const parts = text as Record<string, unknown>;
    const input = parts.input;
    const output = parts.output;
    const inputPrice =
      typeof input === 'object' && input !== null
        ? (input as Record<string, unknown>).price
        : undefined;
    const outputPrice =
      typeof output === 'object' && output !== null
        ? (output as Record<string, unknown>).price
        : undefined;
    return zeroPair(inputPrice, outputPrice);
  }

  return zeroPair(record.input, record.output);
}

function zeroPair(input: unknown, output: unknown): FreeStatus {
  if (typeof input !== 'number' || typeof output !== 'number') return null;
  return input === 0 && output === 0;
}

/**
 * Vendors that publish a free tier name it: `model:free` (CommandCode) or
 * `model-free` (OpenCode). This is the vendor's own label, not our inference,
 * and it is only consulted when the payload carried no price — a reported price
 * always wins.
 */
export function freeFromName(modelId: string): FreeStatus {
  const id = modelId.trim().toLowerCase();
  return id.endsWith(':free') || id.endsWith('-free') ? true : null;
}

/** Price when the provider published one, otherwise the vendor's own naming. */
export function freeStatusOf(modelId: string, cost: unknown): FreeStatus {
  const priced = freeFromCost(cost);
  return priced === null ? freeFromName(modelId) : priced;
}

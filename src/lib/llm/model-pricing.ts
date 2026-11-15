/**
 * Whether a provider charges for a model.
 *
 * Three states, because two would force a guess: a provider that publishes no
 * price (CommandCode's `/models` has no `cost` field at all) must not be
 * rendered as "free" just because nothing said otherwise. `null` is unknown and
 * renders no badge; only `true` renders 「免费」.
 */
export type FreeStatus = boolean | null;

/** What a provider charges, in USD per million tokens, in each direction. */
export type MtokPrice = { input: number; output: number };

/**
 * The published price of one model. Two payload shapes exist in the wild:
 *
 * - models.dev / catalog: `{ cost: { input, output } }`
 * - OpenCode `/inference/v1/models`: `{ cost: { text: { input: { price }, output: { price } } } }`
 *
 * Both are USD per **million** tokens (verified against the live documents:
 * models.dev `claude-haiku-5-5` is `0.1 / 0.5`, OpenCode `claude-fable-5` is
 * `10 / 50`). `null` means the payload published no usable price: either field
 * missing, non-numeric, or negative. A published `0` is a real free tier and is
 * kept apart from "unknown".
 *
 * Only the base price is read. Context-length tiers, cache reads/writes and
 * reasoning surcharges are separate numbers in those documents; folding them in
 * would turn a published list price into an invented blended one.
 */
export function priceFromCost(cost: unknown): MtokPrice | null {
  const record = asPriceRecord(cost);
  if (record === null) return null;

  const text = record.text;
  if (typeof text === 'object' && text !== null) {
    const parts = text as Record<string, unknown>;
    const input = asPriceRecord(parts.input)?.price;
    const output = asPriceRecord(parts.output)?.price;
    return pairOf(input, output);
  }

  return pairOf(record.input, record.output);
}

function asPriceRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function pairOf(input: unknown, output: unknown): MtokPrice | null {
  if (typeof input !== 'number' || typeof output !== 'number') return null;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  if (input < 0 || output < 0) return null;
  return { input, output };
}

/**
 * Zero input **and** zero output price. A published `0` is a free tier; a
 * missing field is unknown, which is a different fact and must not be badged.
 */
export function freeFromCost(cost: unknown): FreeStatus {
  const price = priceFromCost(cost);
  if (price === null) return null;
  return price.input === 0 && price.output === 0;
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

/**
 * Translates an Origino lot into three Webflow `fieldData` shapes — one per
 * CMS collection in the 3-collection architecture:
 *
 *   Beers (unlock/master)  ← shared identity + images + numeric metrics
 *   Scrollytelling         ← journey JSON + ingredient quotes, refs Beers
 *   Quiz                   ← placeholder, refs Beers (content fully manual)
 *
 * Origino v2 envelope (as of 2026-12-07):
 *   {
 *     lot_id, lot_name, company_id, company_name, box_id, box_name,
 *     data: {
 *       beer_name, beer_logo, beer_image, beer_batch, brewing_date,
 *       usage_of_pure_malt, co2_footprint_beer_production, journey,
 *       beer_ingredient_{1,2,3}, beer_ingredient_{1,2,3}_quote,
 *       assets, expiration_date, filing_date
 *     }
 *   }
 *
 * The lot's unique id is `lot_id` (previously `id_lot` in v1). The `brewery`
 * field is now sourced directly from the envelope's `box_name` instead of
 * walking `data.journey` for a step with tipoId:34 — same value for existing
 * data, safer going forward.
 *
 * Fields the sync DOES NOT touch (left for the content team to manage in
 * Webflow Designer): `beer---cap` on Beers, `grains---description` on
 * Scrollytelling, `quiz-data---json` on Quiz.
 *
 * All image fields require asset resolution beforehand: the caller passes
 * a `resolveAsset(rawBlob)` function that returns `{ fileId, url }` (or
 * null). Image fields are only included when resolution succeeds.
 *
 * Field slugs below are the Webflow-assigned slugs (verified 2026-12-07):
 *
 *   Beers:          origino-id, name, slug, brewery, beer---logo,
 *                   beer---image, beer---batch, brewing-date,
 *                   usage-of-pure-malt, co2-footprint-kg, raw-origino-json,
 *                   lot-name, company-name, company-id, box-id,
 *                   expiration-date, filing-date, assets-json
 *                   (hand-managed: beer---cap, scrollytelling, quiz)
 *   Scrollytelling: origino-id, name, slug, beer (ref), journey---json,
 *                   water---description, hops---description, yeast---description
 *                   (hand-managed: grains---description)
 *   Quiz:           origino-id, name, slug, beer (ref)
 *                   (hand-managed: quiz-data---json)
 */

const { ORIGINO_ID_FIELD } = require('./webflow-client');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toSlug(input) {
  return String(input || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Origino sends every number as a string ("66", "10", ...). Strip and parse,
 * returning undefined when not a finite number so callers can omit the field
 * entirely rather than write 0.
 */
function toNumber(value) {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Origino top-level dates are ISO 8601 strings already. Return them as-is
 * (Webflow's DateTime field accepts ISO 8601) or undefined.
 */
function toDateTime(value) {
  if (!value || typeof value !== 'string') return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * Build the Webflow CMS Image field value from a resolved asset.
 * Returns undefined when no asset was resolved, so the caller can omit
 * the field instead of clearing it.
 */
function toImageField(resolved) {
  if (!resolved?.fileId) return undefined;
  return { fileId: resolved.fileId, url: resolved.url };
}

/**
 * Map Origino's `beer_ingredient_N` slots (water / hops / yeast) to the
 * corresponding `*---description` field on Scrollytelling, using the
 * companion `beer_ingredient_N_quote` as the description value.
 */
function extractIngredientDescriptions(data) {
  const out = { water: '', hops: '', yeast: '' };
  for (let i = 1; i <= 3; i += 1) {
    const type = data[`beer_ingredient_${i}`];
    const quote = data[`beer_ingredient_${i}_quote`];
    if (typeof type === 'string' && Object.prototype.hasOwnProperty.call(out, type)) {
      out[type] = typeof quote === 'string' ? quote : '';
    }
  }
  return out;
}

/**
 * Inline-resolve every `logo` blob inside the journey to a permanent Webflow
 * asset URL. The shape of each step is otherwise preserved so the front-end
 * can keep using the same field names. When resolution fails, `logo` is set
 * to null (rather than left as the raw signed S3 URL) so downstream code
 * doesn't try to load a dead URL.
 */
async function resolveJourneyAssets(data, resolveAsset) {
  const journey = Array.isArray(data?.journey) ? data.journey : [];
  return Promise.all(
    journey.map(async (step) => {
      const next = { ...step };
      if (step?.logo) {
        const resolved = await resolveAsset(step.logo);
        next.logo = resolved?.url ? { fileId: resolved.fileId, url: resolved.url } : null;
      }
      return next;
    })
  );
}

// ---------------------------------------------------------------------------
// Skip rule
// ---------------------------------------------------------------------------

/**
 * Origino marks a lot as "complete" by populating the beer-specific fields.
 * Lots without `beer_name` can't render a useful product page, so we skip
 * them and let the caller log the decision.
 */
function shouldSkipLot(lot) {
  const name = lot?.data?.beer_name;
  if (!name || typeof name !== 'string' || !name.trim()) {
    return { skip: true, reason: 'missing_beer_name' };
  }
  return { skip: false };
}

// ---------------------------------------------------------------------------
// Beers / Unlock (master)
// ---------------------------------------------------------------------------

async function mapToUnlock(lot, resolveAsset) {
  const data = lot?.data || {};
  const originoId = String(lot?.lot_id);

  const name = data.beer_name;
  const slug = toSlug(name);

  const [logo, image] = await Promise.all([
    resolveAsset(data.beer_logo),
    resolveAsset(data.beer_image),
  ]);

  const fieldData = {
    name,
    slug,
    [ORIGINO_ID_FIELD]: originoId,
    // Envelope fields (Origino v2) — safe to always write; empty string
    // overwrites any stale value and keeps the UI predictable.
    brewery: String(lot?.box_name || ''),
    'lot-name': String(lot?.lot_name || ''),
    'company-name': String(lot?.company_name || ''),
    'company-id': lot?.company_id != null ? String(lot.company_id) : '',
    'box-id': lot?.box_id != null ? String(lot.box_id) : '',
    'raw-origino-json': JSON.stringify(data),
  };

  const batch = data.beer_batch;
  if (batch != null && batch !== '') fieldData['beer---batch'] = String(batch);

  const brewingDate = toDateTime(data.brewing_date);
  if (brewingDate) fieldData['brewing-date'] = brewingDate;

  const expirationDate = toDateTime(data.expiration_date);
  if (expirationDate) fieldData['expiration-date'] = expirationDate;

  const filingDate = toDateTime(data.filing_date);
  if (filingDate) fieldData['filing-date'] = filingDate;

  const malt = toNumber(data.usage_of_pure_malt);
  if (malt !== undefined) fieldData['usage-of-pure-malt'] = malt;

  const co2 = toNumber(data.co2_footprint_beer_production);
  if (co2 !== undefined) fieldData['co2-footprint-kg'] = co2;

  // `assets` is sometimes a JSON-encoded string (e.g. "[\"30841\",...]")
  // and sometimes a plain array, depending on the lot. Serialize whatever
  // we got so the Webflow text field always contains valid JSON.
  if (data.assets != null) {
    const serialized = typeof data.assets === 'string'
      ? data.assets
      : JSON.stringify(data.assets);
    fieldData['assets-json'] = serialized;
  }

  const logoField = toImageField(logo);
  if (logoField) fieldData['beer---logo'] = logoField;

  const imageField = toImageField(image);
  if (imageField) fieldData['beer---image'] = imageField;

  return fieldData;
}

// ---------------------------------------------------------------------------
// Scrollytelling (satellite — references Beers)
// ---------------------------------------------------------------------------

async function mapToScrollytelling(lot, unlockItemId, resolveAsset) {
  const data = lot?.data || {};
  const originoId = String(lot?.lot_id);
  const name = data.beer_name;
  const slug = toSlug(name);

  const journeyResolved = await resolveJourneyAssets(data, resolveAsset);
  const ingredients = extractIngredientDescriptions(data);

  const fieldData = {
    name,
    slug,
    [ORIGINO_ID_FIELD]: originoId,
    'journey---json': JSON.stringify(journeyResolved),
    'water---description': ingredients.water,
    'hops---description': ingredients.hops,
    'yeast---description': ingredients.yeast,
  };

  if (unlockItemId) fieldData.beer = unlockItemId;
  return fieldData;
}

// ---------------------------------------------------------------------------
// Quiz (satellite — references Beers, content otherwise manual)
// ---------------------------------------------------------------------------

function mapToQuiz(lot, unlockItemId) {
  const data = lot?.data || {};
  const originoId = String(lot?.lot_id);
  const name = data.beer_name;
  const slug = toSlug(name);

  const fieldData = {
    name,
    slug,
    [ORIGINO_ID_FIELD]: originoId,
  };

  if (unlockItemId) fieldData.beer = unlockItemId;
  return fieldData;
}

module.exports = {
  mapToUnlock,
  mapToScrollytelling,
  mapToQuiz,
  shouldSkipLot,
  toSlug,
  extractIngredientDescriptions,
};

/**
 * Neutral text comparison used by the near-duplicate guard of the geometric
 * line reconstruction.
 *
 * The guard needs to tell whether two blocks carry the same recognized line so
 * that a line recognized twice is not torn apart by the horizontal-overlap
 * rule. The package deliberately ships only an ordinary comparison: it folds
 * the case and the whitespace of the text, so two blocks whose recognized text
 * is identical modulo spacing compare as equal. It carries no dictionary, no
 * homoglyph folding and no OCR-specific replacement table, because those are
 * properties of a concrete domain (for example the medical captions), not of
 * the neutral layout.
 *
 * A consumer that needs a stronger equivalence — for instance an application
 * whose OCR confuses Latin homoglyphs with Cyrillic letters — injects its own
 * normalizer through {@link TextNormalizer} instead of extending this module,
 * so the neutral package keeps a single, well-defined default.
 */

/**
 * Fold a text into the canonical form used by the neutral near-duplicate
 * comparison.
 *
 * Args:
 *   text: Raw recognized text.
 *
 * Returns:
 *   The lower-cased text with every run of whitespace collapsed to a single
 *   space and the leading and trailing whitespace removed.
 */
export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/gu, ' ').trim()
}

/**
 * Narrow, typed text normalizer a consumer can inject into the neutral
 * near-duplicate comparison.
 *
 * It receives the raw recognized text of a block and returns the canonical
 * form to compare; the caller owns every domain-specific detail of the
 * transformation.
 */
export type TextNormalizer = (text: string) => string

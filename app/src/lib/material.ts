/**
 * Shared material-token helpers, kept as a dependency-free leaf module so both
 * tray-mismatch.ts and webhook-helpers.ts can normalize material strings without
 * introducing a circular import.
 */

/**
 * Finish words that can lead a material name without being the plastic:
 * "Silk PLA", "Matte PETG", "Matte-ABS", and "Silk-PETG" are PLA, PETG, and ABS.
 */
export const FINISH_WORDS = new Set(['SILK', 'MATTE', 'MARBLE', 'SPARKLE', 'GLOW', 'DUAL']);

const BARE_REINFORCEMENT_SUFFIXES = new Set(['CF', 'GF']);

/**
 * Strip repeated leading `<FINISH>-` prefixes from a single uppercase token
 * (e.g. "MATTE-ABS" -> "ABS", "SILK-PLA-CF" -> "PLA-CF", "SILK-MARBLE-PLA" -> "PLA")
 * only when the remainder is non-empty and not a bare reinforcement suffix ("CF"/"GF").
 */
function stripLeadingFinishPrefixes(word: string): string {
  let current = word;
  while (true) {
    const dash = current.indexOf('-');
    if (dash <= 0) break;
    const prefix = current.slice(0, dash);
    const remainder = current.slice(dash + 1);
    if (!FINISH_WORDS.has(prefix)) break;
    if (!remainder || remainder.startsWith('-')) return word;
    current = remainder;
  }
  if (BARE_REINFORCEMENT_SUFFIXES.has(current)) return word;
  return current;
}

/**
 * Reduce a material string to the token we compare on.
 *
 * ha-bambulab reports "PLA", while Spoolman commonly holds "PLA Matte", "PLA+",
 * "PLA_Basic" or "PLA+WOOD" (SpoolmanDB's name for Bambu PLA Wood, whose tag
 * reports PLA: issue #108) for the same filament — those are the same base
 * material and must not warn. Leading finish words (space- or hyphen-separated)
 * are skipped so "Silk PLA" and "Matte-ABS" resolve to PLA and ABS rather than
 * "SILK" or "MATTE-ABS" (which would misclassify Bambu write-back presets and
 * Creality density fallbacks). Compound materials keep their hyphen ("PLA-CF"
 * stays distinct from "PLA"), and lone finish words or bare finish-reinforcement
 * strings ("Silk", "Silk-CF") stay intact rather than collapsing to empty or "CF".
 */
export function baseMaterialToken(material: string | undefined | null): string {
  const words = (material || '')
    .toUpperCase()
    .trim()
    .split(/[\s_+]+/);
  for (const word of words) {
    if (!word) continue;
    const stripped = stripLeadingFinishPrefixes(word);
    if (stripped && !FINISH_WORDS.has(stripped)) {
      return stripped;
    }
  }
  return words[0] ?? '';
}

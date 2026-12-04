// Confusable handles (#wg-rbac:#137 rule 2): two handles that look alike may
// not both be chosen in one scope. "Look alike" is UTS #39 section 4's
// skeleton(), on the confusables table vendored in generated/confusables.ts
// (Unicode 16.0.0; scripts/generate-confusables.ts). Two keys, and a new or
// renamed handle is refused when EITHER equals the same key of an existing
// handle in scope:
//
// - key A = lower(skeleton(lower(NFKC(name)))): case and digit-for-letter.
//   `Ian`/`ian`, `ring0`/`ringo`, `Adrnin`/`admin` (skeleton(m) = "rn"),
//   Cyrillic `оwner`/`owner`. Lowercasing first keeps case-only pairs
//   together (skeleton maps capital I to l but leaves i alone); lowercasing
//   after folds what skeleton maps to capitals (0 to O).
// - key B = skeleton(NFKC(name)), no case folding: glyph-only pairs that key
//   A's first lowercase splits, capital `I` passing for `l` (`Ian`/`lan`).
//   Capital I and capital L do not collide here.
//
// The table is data, not a dependency; the normalizations (NFKC, NFD) are the
// runtime's own.
import { CONFUSABLES_TABLE } from "./generated/confusables";

let prototypes: Map<number, string> | null = null;

function prototypeTable(): Map<number, string> {
  if (prototypes) return prototypes;
  const table = new Map<number, string>();
  for (const entry of CONFUSABLES_TABLE.split(";")) {
    if (!entry) continue;
    const [source, target] = entry.split(":");
    table.set(
      parseInt(source!, 16),
      String.fromCodePoint(...target!.split(" ").map((cp) => parseInt(cp, 16))),
    );
  }
  prototypes = table;
  return table;
}

/** UTS #39 skeleton(): NFD, each code point replaced by its prototype, NFD again. */
export function confusableSkeleton(text: string): string {
  const table = prototypeTable();
  let mapped = "";
  for (const char of text.normalize("NFD")) {
    mapped += table.get(char.codePointAt(0)!) ?? char;
  }
  return mapped.normalize("NFD");
}

export interface HandleConfusableKeys {
  /** lower(skeleton(lower(NFKC(handle)))) */
  a: string;
  /** skeleton(NFKC(handle)) */
  b: string;
}

/** The two keys of a handle (without a leading `@`; surrounding space ignored). */
export function handleConfusableKeys(handle: string): HandleConfusableKeys {
  const nfkc = handle.trim().replace(/^@/, "").normalize("NFKC");
  return {
    a: confusableSkeleton(nfkc.toLowerCase()).toLowerCase(),
    b: confusableSkeleton(nfkc),
  };
}

/** True when two handles may not both exist in one scope. */
export function handlesAreConfusable(first: string, second: string): boolean {
  const x = handleConfusableKeys(first);
  const y = handleConfusableKeys(second);
  return x.a === y.a || x.b === y.b;
}

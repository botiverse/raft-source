/**
 * One script per handle: UTS #39 "Highly Restrictive" (section 5.2).
 *
 * A handle passes when all its characters share one script, or it is covered
 * by one of the CJK sets UTS #39 allows: Latin + Han + Hiragana + Katakana,
 * Latin + Han + Bopomofo, Latin + Han + Hangul. Characters whose
 * Script_Extensions is Common or Inherited (ASCII digits, `_`, `-`) belong to
 * every script. So `оwner` (a Cyrillic о before Latin "wner") is refused,
 * `bot中文` and `ラフトbot` pass.
 *
 * Built on JS Unicode property escapes, so the script data is the runtime's.
 * A script name the runtime does not know is skipped (its letters are
 * unassigned there, so NAME_REGEX refuses them first); a letter in no listed
 * script counts as a script of its own (handleScript.test.ts checks the list
 * covers every letter and number of the runtime).
 */

/** Unicode Script property values (long names), Common/Inherited excluded. */
export const HANDLE_SCRIPT_NAMES = [
  "Adlam", "Ahom", "Anatolian_Hieroglyphs", "Arabic", "Armenian", "Avestan", "Balinese", "Bamum",
  "Bassa_Vah", "Batak", "Bengali", "Beria_Erfe", "Bhaiksuki", "Bopomofo", "Brahmi", "Braille",
  "Buginese", "Buhid", "Canadian_Aboriginal", "Carian", "Caucasian_Albanian", "Chakma", "Cham",
  "Cherokee", "Chorasmian", "Coptic", "Cuneiform", "Cypriot", "Cypro_Minoan", "Cyrillic", "Deseret",
  "Devanagari", "Dives_Akuru", "Dogra", "Duployan", "Egyptian_Hieroglyphs", "Elbasan", "Elymaic",
  "Ethiopic", "Garay", "Georgian", "Glagolitic", "Gothic", "Grantha", "Greek", "Gujarati",
  "Gunjala_Gondi", "Gurmukhi", "Gurung_Khema", "Han", "Hangul", "Hanifi_Rohingya", "Hanunoo", "Hatran",
  "Hebrew", "Hiragana", "Imperial_Aramaic", "Inscriptional_Pahlavi", "Inscriptional_Parthian",
  "Javanese", "Kaithi", "Kannada", "Katakana", "Kawi", "Kayah_Li", "Kharoshthi", "Khitan_Small_Script",
  "Khmer", "Khojki", "Khudawadi", "Kirat_Rai", "Lao", "Latin", "Lepcha", "Limbu", "Linear_A",
  "Linear_B", "Lisu", "Lycian", "Lydian", "Mahajani", "Makasar", "Malayalam", "Mandaic", "Manichaean",
  "Marchen", "Masaram_Gondi", "Medefaidrin", "Meetei_Mayek", "Mende_Kikakui", "Meroitic_Cursive",
  "Meroitic_Hieroglyphs", "Miao", "Modi", "Mongolian", "Mro", "Multani", "Myanmar", "Nabataean",
  "Nag_Mundari", "Nandinagari", "New_Tai_Lue", "Newa", "Nko", "Nushu", "Nyiakeng_Puachue_Hmong",
  "Ogham", "Ol_Chiki", "Ol_Onal", "Old_Hungarian", "Old_Italic", "Old_North_Arabian", "Old_Permic",
  "Old_Persian", "Old_Sogdian", "Old_South_Arabian", "Old_Turkic", "Old_Uyghur", "Oriya", "Osage",
  "Osmanya", "Pahawh_Hmong", "Palmyrene", "Pau_Cin_Hau", "Phags_Pa", "Phoenician", "Psalter_Pahlavi",
  "Rejang", "Runic", "Samaritan", "Saurashtra", "Sharada", "Shavian", "Siddham", "Sidetic",
  "SignWriting", "Sinhala", "Sogdian", "Sora_Sompeng", "Soyombo", "Sundanese", "Sunuwar",
  "Syloti_Nagri", "Syriac", "Tagalog", "Tagbanwa", "Tai_Le", "Tai_Tham", "Tai_Viet", "Tai_Yo", "Takri",
  "Tamil", "Tangsa", "Tangut", "Telugu", "Thaana", "Thai", "Tibetan", "Tifinagh", "Tirhuta",
  "Todhri", "Tolong_Siki", "Toto", "Tulu_Tigalari", "Ugaritic", "Vai", "Vithkuqi", "Wancho",
  "Warang_Citi", "Yezidi", "Yi", "Zanabazar_Square",
] as const;

/** Common or Inherited Script_Extensions: belongs to every script. */
const SCRIPT_NEUTRAL = /^[\p{scx=Common}\p{scx=Inherited}]$/u;
/** Fast path: a Latin-only handle (most of them) needs no per-script work. */
const LATIN_ONLY = /^[\p{scx=Latin}\p{scx=Common}\p{scx=Inherited}]*$/u;

// UTS #39 5.1 augmented script sets: Han, Hiragana, Katakana, Hangul and
// Bopomofo join the writing systems they are part of. Latin joins all three,
// which is how Highly Restrictive's Latin + CJK combinations resolve to a
// non-empty set.
const JAPANESE = "Jpan";
const KOREAN = "Kore";
const HAN_WITH_BOPOMOFO = "Hanb";
const AUGMENT: Partial<Record<string, readonly string[]>> = {
  Han: [JAPANESE, KOREAN, HAN_WITH_BOPOMOFO],
  Hiragana: [JAPANESE],
  Katakana: [JAPANESE],
  Hangul: [KOREAN],
  Bopomofo: [HAN_WITH_BOPOMOFO],
  Latin: [JAPANESE, KOREAN, HAN_WITH_BOPOMOFO],
};

let scriptTests: ReadonlyArray<{ name: string; test: RegExp }> | null = null;

function knownScriptTests() {
  if (!scriptTests) {
    const tests: { name: string; test: RegExp }[] = [];
    for (const name of HANDLE_SCRIPT_NAMES) {
      try {
        tests.push({ name, test: new RegExp(`^\\p{scx=${name}}$`, "u") });
      } catch {
        // An older runtime that lacks this script: none of its letters are assigned there.
      }
    }
    scriptTests = tests;
  }
  return scriptTests;
}

function augmentedScripts(char: string): Set<string> {
  const scripts = new Set<string>();
  for (const { name, test } of knownScriptTests()) {
    if (!test.test(char)) continue;
    scripts.add(name);
    for (const extra of AUGMENT[name] ?? []) scripts.add(extra);
  }
  // A letter of a script this list does not name yet stands alone.
  if (scripts.size === 0) scripts.add(`unlisted:${char.codePointAt(0)}`);
  return scripts;
}

/** True when `handle` uses one script, per UTS #39 Highly Restrictive. */
export function isSingleScriptHandle(handle: string): boolean {
  if (LATIN_ONLY.test(handle)) return true;
  let resolved: Set<string> | null = null;
  for (const char of handle) {
    if (SCRIPT_NEUTRAL.test(char)) continue;
    const scripts = augmentedScripts(char);
    if (resolved === null) {
      resolved = scripts;
    } else {
      for (const script of resolved) if (!scripts.has(script)) resolved.delete(script);
    }
    if (resolved.size === 0) return false;
  }
  return true;
}

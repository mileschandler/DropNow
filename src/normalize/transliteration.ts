/**
 * The DROP Character Mapping for Greek, Cyrillic and special Latin letters
 * (name standardization, applied after NFKC and lowercasing). Keys are single
 * lowercase characters; "" means the character is removed.
 *
 * Source: CalPrivacy "Operations and API documentation", technical docs v1.3.0
 * (November 2026):
 * https://privacy.ca.gov/drop-for-data-brokers/technical-specifications/working-with-data/
 *
 * The docs publish no hash test vectors for these scripts, so this table was
 * transcribed from the page and has not been confirmed against DROP itself.
 * Check a few names with the hashing tool in the DROP sandbox when one is
 * available (`dropnow hash NDZ ...`).
 */
function table(pairs: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const pair of pairs.trim().split(/\s+/)) {
    const [char, replacement = ""] = pair.split(":");
    map[char!] = replacement;
  }
  return map;
}

const GREEK = table(`
  α:a β:v γ:g δ:d ε:e ζ:z η:i θ:th ι:i κ:k λ:l μ:m ν:n ξ:x ο:o π:p ρ:r σ:s ς:s τ:t υ:y φ:f χ:ch ψ:ps ω:o
  ά:a έ:e ί:i ή:i ύ:y ό:o ώ:o ϊ:i ΐ:i ϋ:y ΰ:y
`);

const CYRILLIC = table(`
  а:a б:b в:v г:g д:d е:e ё:yo ж:zh з:z и:i й:y к:k л:l м:m н:n о:o п:p р:r с:s т:t у:u ф:f х:kh ц:ts ч:ch
  ш:sh щ:shch ъ: ы:y ь: э:e ю:yu я:ya
  є:e і:i ї:i ґ:g ў:u ѐ:e ђ:dj ѓ:gj ѕ:dz ј:j љ:lj њ:nj ћ:c ќ:kj ѝ:i џ:dzh
  ғ:gh ҕ:gh җ:zh ҙ:z қ:q ҝ:g ҟ:q ҡ:q ң:ng ҥ:ng ҧ:p ҩ:h ҫ:s ҭ:t ү:u ұ:u ҳ:h ҵ:ts ҷ:j ҹ:ch һ:h ҽ:ch ҿ:ch
  ӂ:zh ӄ:k ӆ:l ӈ:ng ӊ:ng ӌ:ch ӎ:m ӑ:a ӓ:a ӕ:ae ӗ:e ә:a ӛ:a ӝ:zh ӟ:z ӡ:dz ӣ:i ӥ:i ӧ:o ө:o ӫ:o ӭ:e
  ӯ:u ӱ:u ӳ:u ӵ:ch ӷ:gh ӹ:y ӻ:gh ӽ:kh ӿ:kh ԥ:p ԧ:sh ԩ:ng ԫ:dzzh ԭ:dch ԯ:l
`);

const SPECIAL_LATIN = table(`
  ß:ss æ:ae œ:oe ø:o ð:d þ:th ł:l đ:d ħ:h ŋ:n ı:i ĳ:ij ŀ:l ĸ:q ŧ:t ƒ:f ƙ:k ƴ:y ǝ:e ǥ:g ǿ:o
  ɓ:b ɔ:o ɖ:d ɗ:d ə:a ɛ:e ɨ:i ɲ:n ʉ:u ʊ:u ʋ:v
`);

export const TRANSLITERATION: Readonly<Record<string, string>> = { ...GREEK, ...CYRILLIC, ...SPECIAL_LATIN };

const GREEK_OR_CYRILLIC = /[\p{Script=Greek}\p{Script=Cyrillic}]/u;

export function transliterate(s: string): string {
  let out = "";
  for (const ch of s) out += TRANSLITERATION[ch] ?? ch;
  return out;
}

/**
 * True if `s` has a Greek or Cyrillic letter the table does not list (for
 * example polytonic Greek). DROP leaves such letters as they are, and so do
 * we, but they are worth a second look because a match depends on both sides
 * agreeing exactly.
 */
export function hasUnmappedChars(s: string): boolean {
  for (const ch of s.normalize("NFKC").toLowerCase()) {
    if (GREEK_OR_CYRILLIC.test(ch) && !(ch in TRANSLITERATION)) return true;
  }
  return false;
}

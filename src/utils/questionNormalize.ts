import crypto from "crypto";

export function normalizeContent(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function computeContentHash(html: string): string {
  return crypto.createHash("md5").update(normalizeContent(html)).digest("hex");
}

// Returns a canonical template string for structural duplicate detection, or
// null when the stem doesn't match a known template.
// Templates: "define {X}", "howto {X}", "difference {A} vs {B}", "choose {X}"
export function buildCanonical(normalizedText: string): string | null {
  const defineMatch = normalizedText.match(
    /^(?:what is|define|what do you mean by|explain the term|what are)\s+(.+?)[\?.!]*$/i
  );
  if (defineMatch) return `define {${defineMatch[1]!.trim()}}`;

  const howtoMatch = normalizedText.match(
    /^(?:how (?:to|do you|does|can|is)|describe (?:the process of|how))\s+(.+?)[\?.!]*$/i
  );
  if (howtoMatch) return `howto {${howtoMatch[1]!.trim()}}`;

  const diffMatch = normalizedText.match(
    /^(?:difference between|compare|distinguish|differentiate|contrast)\s+(.+?)\s+(?:and|vs|versus|from|with)\s+(.+?)[\?.!]*$/i
  );
  if (diffMatch) return `difference {${diffMatch[1]!.trim()}} vs {${diffMatch[2]!.trim()}}`;

  const chooseMatch = normalizedText.match(
    /^which\s+(?:of the following|one|option|is|are|statement|among|best)\s+(.+?)[\?.!]*$/i
  );
  if (chooseMatch) return `choose {${chooseMatch[1]!.trim()}}`;

  return null;
}

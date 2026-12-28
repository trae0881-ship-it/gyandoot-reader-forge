/** Encode a value for safe use inside HTML text or a quoted attribute. */
export const escapeHtml = (value: unknown): string =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Storage paths of every post-images file a post's cover or body links to. */
export const postImagePaths = (...sources: Array<string | null | undefined>): string[] => {
  const found = new Set<string>();
  for (const source of sources) {
    for (const m of String(source ?? "").matchAll(/\/storage\/v1\/object\/public\/post-images\/([^"'\s)?#<>]+)/g)) {
      try { found.add(decodeURIComponent(m[1])); } catch { found.add(m[1]); }
    }
  }
  return [...found];
};

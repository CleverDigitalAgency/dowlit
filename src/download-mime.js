// Fetch joins repeated Content-Type headers with a comma. Old transfers
// and receipts may contain the joined value even after an extension update.
export function downloadMime(value) {
  const types = String(value || "")
    .toLowerCase()
    .split(",")
    .map((part) => part.split(";", 1)[0].trim());
  return [...new Set(types)].join(", ");
}

export function unexpectedBookMime(mime, verifiedHtml) {
  if (/application\/(?:[\w.+-]*\+)?json/.test(mime)) return true;
  if (!/text\/html|application\/xhtml/.test(mime)) return false;
  // Conflicting types must not become valid just because one says HTML.
  return (
    !verifiedHtml || !["text/html", "application/xhtml+xml"].includes(mime)
  );
}

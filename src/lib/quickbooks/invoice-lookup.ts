export function normalizeInvoiceLookup(value: string) {
  const number = value.trim();
  if (!number || number.length > 100 || /[\u0000-\u001f\u007f]/.test(number)) {
    throw new Error("Enter a valid QuickBooks invoice number.");
  }
  return number;
}

/** QBO uses backslash escapes, not SQL's doubled apostrophes. */
export function invoiceNumberQuery(value: string, startPosition = 1, pageSize = 200) {
  const number = normalizeInvoiceLookup(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  return `select * from Invoice where DocNumber = '${number}' order by Id startposition ${startPosition} maxresults ${pageSize}`;
}

/** Match the complete saved DocNumber, treating LIKE metacharacters literally. */
export function savedInvoiceNumberPattern(value: string) {
  return normalizeInvoiceLookup(value).replace(/[\\%_]/g, "\\$&");
}

/** Kadie's rule: Misc labels are non-inventory, even with a stale product mapping. */
export function isMiscNonInventoryItem(...labels: Array<string | null | undefined>) {
  return labels.some(label => /(?:^|[^a-z0-9])misc(?:ellaneous)?(?=$|[^a-z0-9])/i.test(label ?? ""));
}

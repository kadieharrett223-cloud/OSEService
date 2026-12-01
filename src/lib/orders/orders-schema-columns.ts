import { unstable_cache } from "next/cache";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

type ProbeError = { code?: string; message: string };
const missingColumn = (error: ProbeError) => error.code === "42703" || error.code === "PGRST204";
const missingTable = (error: ProbeError) => error.code === "42P01" || error.code === "PGRST205";

export async function probeTableColumns(
  probe: (columns: string) => PromiseLike<{ error: ProbeError | null }>,
  candidates: string[],
) {
  if (!candidates.length) return [];
  const { error } = await probe(candidates.join(","));
  if (!error) return candidates;
  if (missingTable(error)) return [];
  if (!missingColumn(error)) throw new Error(error.message);
  // Compatibility with older schemas: only fall back when a column is missing.
  const available = await Promise.all(candidates.map(async column => {
    const result = await probe(column);
    if (result.error && !missingColumn(result.error) && !missingTable(result.error)) throw new Error(result.error.message);
    return result.error ? null : column;
  }));
  return available.filter((column): column is string => column !== null);
}

// Schema metadata only. Order quantities, user authorization and attachments
// remain fresh. A transient database error must never cache a feature as absent.
const getCachedTableColumns = unstable_cache(
  async (table: string, candidates: string[]) => probeTableColumns(
    columns => getSupabaseAdmin().from(table).select(columns).limit(1), candidates,
  ),
  ["order-schema-columns-v1"],
  { revalidate: 300 },
);

export async function loadOrderTableColumnSet(table: string, candidates: string[]) {
  return new Set(await getCachedTableColumns(table, candidates));
}

import { requireUser } from "@/lib/auth";
import { APP_ACRONYM, APP_SHORT_NAME } from "@/lib/constants";
import { signOutAction } from "@/app/(protected)/actions";
import { SidebarNav } from "@/app/(protected)/sidebar-nav";
import { TopbarTools } from "@/app/(protected)/topbar-tools";
import { inferRoleFromName } from "@/lib/roles";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import Link from "next/link";
import { getQuickbooksConnectionStatus } from "@/lib/quickbooks/integration";
import { unstable_cache } from "next/cache";
import { Suspense } from "react";
import { NavigationFeedback } from "@/app/(protected)/navigation-feedback";
import { MobileNavigation } from "@/app/(protected)/mobile-navigation";

const getCachedQuickbooksIndicator = unstable_cache(
  async () => {
    const supabase = getSupabaseAdmin();
    let quickbooksStatus = { connection: null, error: null } as Awaited<ReturnType<typeof getQuickbooksConnectionStatus>>;
    let quickbooksSnapshotCount = 0;

    const [statusResult, snapshotResult] = await Promise.allSettled([
      getQuickbooksConnectionStatus(),
      supabase
        .from("quickbooks_invoices")
        .select("id", { count: "exact", head: true }),
    ]);
    if (statusResult.status === "fulfilled") quickbooksStatus = statusResult.value;
    if (snapshotResult.status === "fulfilled") quickbooksSnapshotCount = snapshotResult.value.count ?? 0;

    const quickbooksTableMissing = quickbooksStatus.error?.code === "42P01";
    return quickbooksTableMissing
      ? quickbooksSnapshotCount > 0
      : Boolean(quickbooksStatus.connection);
  },
  ["protected-layout-qbo-indicator"],
  { revalidate: 30 },
);

async function ProtectedSidebar() {
  const user = await requireUser();
  const userRole = inferRoleFromName(user.fullName);

  return (
    <aside className="border-r border-[#232833] bg-gradient-to-b from-[#10141b] to-[#141c27] px-3 py-4 text-white">
      <div className="mb-4 px-2">
        <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#9aa7bc]">Olympic Equipment</p>
        <div className="mt-1 flex items-start justify-between gap-3">
          <p className="text-xl leading-tight text-white">{APP_SHORT_NAME}</p>
          <span className="mt-0.5 rounded border border-[#718096] px-2 py-0.5 text-[10px] font-semibold tracking-[0.08em] text-[#dbe4f0]">{APP_ACRONYM}</span>
        </div>
      </div>
      <p className="px-2 pb-3 text-[11px] font-semibold uppercase tracking-[0.1em] text-[#9aa7bc]">Workflow Menu</p>
      <SidebarNav role={userRole} />
    </aside>
  );
}

function SidebarFallback() {
  return <aside className="border-r border-[#232833] bg-[#10141b]" />;
}

async function ProtectedHeader() {
  const user = await requireUser();
  const userName = user.fullName ?? "Unknown User";
  const isQboConnected = await getCachedQuickbooksIndicator();

  return (
    <header className="sticky top-0 z-40 border-b border-[#e3e6ea] bg-white px-4 py-3 shadow-sm md:px-6">
      <div className="flex items-center gap-3">
        <TopbarTools />
        <div className="hidden items-center gap-2 rounded-lg border border-[#e5e7eb] bg-white px-2.5 py-1.5 text-xs md:flex">
          <span className={`inline-flex h-2 w-2 rounded-full ${isQboConnected ? "bg-[#16a34a]" : "bg-[#dc2626]"}`} />
          <span className="font-medium text-[#334155]">QBO {isQboConnected ? "Connected" : "Disconnected"}</span>
          {!isQboConnected ? <Link href="/settings" className="font-semibold text-[#d50917] hover:underline">Connect</Link> : null}
        </div>
        <details className="relative">
          <summary className="list-none cursor-pointer [&::-webkit-details-marker]:hidden"><span className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-[#d50917] text-sm font-semibold text-white">{userName.slice(0, 1).toUpperCase()}</span></summary>
          <div className="absolute right-0 z-20 mt-2 w-44 rounded-xl border border-[#e5e7eb] bg-white p-2 shadow-lg">
            <p className="px-2 py-1 text-xs text-[#6b7280]">Signed in as</p><p className="px-2 pb-2 text-sm font-semibold text-[#1f2937]">{userName}</p>
            <form action={signOutAction}><button type="submit" className="btn-danger w-full text-left">Sign Out</button></form>
          </div>
        </details>
      </div>
    </header>
  );
}

function HeaderFallback() {
  return <header className="sticky top-0 z-40 h-[61px] border-b border-[#e3e6ea] bg-white shadow-sm" />;
}

export default function ProtectedLayout({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-screen flex-col bg-[#f5f7fa]"><Suspense fallback={null}><NavigationFeedback /></Suspense><div className="h-1 w-full bg-[#d50917]" /><div className="grid w-full flex-1 md:grid-cols-[264px_minmax(0,1fr)]"><MobileNavigation><Suspense fallback={<SidebarFallback />}><ProtectedSidebar /></Suspense></MobileNavigation><div className="flex min-w-0 flex-col"><Suspense fallback={<HeaderFallback />}><ProtectedHeader /></Suspense><main className="min-w-0 px-3 py-3 sm:px-4 md:px-6 md:py-4">{children}</main></div></div></div>;
}

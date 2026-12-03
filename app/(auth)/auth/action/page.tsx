import { Suspense } from "react";

import { PageContent } from "@/components/system/page-content";
import { AuthAction } from "@/components/auth/auth-action";

/**
 * Where every link we email lands: confirm an address, change it, reset a
 * password (lib/email-identity.ts makes them, /api/auth/action spends them).
 *
 * On the apex: one fixed URL serves every tenant, and getting back to a
 * subdomain afterwards is our own redirect.
 */
export const metadata = {
  title: "Confirming...",
  // Nothing here should ever be indexed: every URL carries a one-time code.
  robots: { index: false, follow: false },
};

export default function AuthActionPage() {
  return (
    <PageContent width="prose" className="py-10">
      {/* The whole page reads the query string, so the boundary wraps all of
          it rather than a fragment. */}
      <Suspense fallback={null}>
        <AuthAction />
      </Suspense>
    </PageContent>
  );
}

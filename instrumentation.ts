/**
 * Runs once when the server starts (Next.js instrumentation). In development it refuses
 * to run against production data or money: lib/dev-environment-guard.ts.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // The server's own zone is the last fallback for reading a router's expiry
  // when its offset is unknown (lib/router-clock.ts), and production has
  // always run in UTC. Pinned so a host set up otherwise, or a laptop in
  // Lagos, cannot quietly change what those reads mean.
  process.env.TZ = "UTC";
  const { guardDevelopmentEnvironment } = await import("@/lib/dev-environment-guard");
  guardDevelopmentEnvironment();
}

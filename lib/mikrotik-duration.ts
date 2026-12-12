/**
 * MikroTik durations look like "4m21s", "1h2m3s" or "2d3h4m5s". Returns
 * seconds, or null when the shape is not recognised - these strings are
 * used for arithmetic (working out when a session began), so a wrong guess
 * is worse than no answer.
 */
export function parseMikrotikDuration(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(
    value.trim()
  );
  if (!match || match.slice(1).every((part) => part === undefined)) return null;

  const [weeks, days, hours, minutes, seconds] = match
    .slice(1)
    .map((part) => (part ? Number(part) : 0));

  return (
    weeks * 604800 + days * 86400 + hours * 3600 + minutes * 60 + seconds
  );
}

/** Google Gemini RPD resets at midnight in this IANA zone, including DST. */
const GOOGLE_QUOTA_TIME_ZONE = 'America/Los_Angeles';
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: GOOGLE_QUOTA_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function partsAt(now: number) {
  const parts = formatter.formatToParts(now);
  const get = (type: string) => Number(parts.find((part) => part.type === type)!.value);
  return { year: get('year'), month: get('month'), day: get('day'),
    hour: get('hour'), minute: get('minute'), second: get('second') };
}

export function googleQuotaDayKey(now: number = Date.now()): string {
  const { year, month, day } = partsAt(now);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function nextGoogleQuotaResetIso(now: number = Date.now()): string {
  const { year, month, day } = partsAt(now);
  const midnight = Date.UTC(year, month - 1, day + 1);
  let candidate = midnight;
  // Resolve local midnight through the zone's offset rather than adding 24h:
  // the Pacific day containing a DST transition has 23 or 25 hours.
  for (let i = 0; i < 2; i += 1) {
    const p = partsAt(candidate);
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    candidate = midnight - (localAsUtc - candidate);
  }
  return new Date(candidate).toISOString();
}

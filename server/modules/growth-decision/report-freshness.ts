const dayMs = 86400000;
const hourMs = 3600000;

// Use Shanghai calendar days, including a catch-up read when D+2 was skipped.
export function reportCutoff(date: string, lastCohort = 0, now = Date.now()) {
  const midnight = Date.parse(date) - 8 * hourMs;
  const age = Math.floor((now - midnight) / dayMs);
  if (age <= 0) return now - 5 * 60000 + 1;
  if (age === 1) return Math.max(midnight + dayMs, now - hourMs + 1);
  const cycle = Math.floor((now - midnight - 10 * hourMs) / dayMs);
  return midnight + Math.min(cycle, lastCohort + 2) * dayMs + 10 * hourMs;
}

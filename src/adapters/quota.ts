import { readJson } from "../files.ts";
import type { QuotaMargin } from "../policy.ts";
import { quotaSnapshotSchema, type QuotaSnapshot } from "../schema.ts";

const MAX_AGE_MS = 15 * 60_000;

/** Margen de un grupo: 0 si está agotado con certeza, o `null` si la lectura no permite saberlo. */
function groupMargin({ measuredAt, complete, exhausted, windows }: QuotaSnapshot["groups"][number], now: number): number | null {
  const age = now - Date.parse(measuredAt);
  if (age < 0 || age > MAX_AGE_MS) return null;
  const current = windows.filter(({ resetsAt }) => Date.parse(resetsAt) > now);
  if (current.some(({ remainingPercent }) => remainingPercent === 0)) return 0;
  // Tras un reinicio, ni el porcentaje ni el agotamiento declarado describen la ventana actual.
  if (current.length < windows.length) return null;
  if (exhausted) return 0;
  return complete && windows.length > 0 ? Math.min(...windows.map(({ remainingPercent }) => remainingPercent)) : null;
}

/** Menor margen de todos los grupos de cada ruta. Un grupo agotado basta para agotarla, aunque falte otro dato. */
export function evaluateQuota({ groups, routes }: QuotaSnapshot, now: number): QuotaMargin {
  const byGroup = new Map(groups.map((group) => [group.id, groupMargin(group, now)]));
  const byRoute = new Map(routes.map((entry) => {
    const margins = entry.groups.map((id) => byGroup.get(id) ?? null);
    const known = margins.filter((margin) => margin !== null);
    return [entry.route, known.includes(0) ? 0 : known.length < margins.length ? null : Math.min(...known)];
  }));
  return ({ id }) => byRoute.get(id) ?? null;
}

export async function readQuota(path: string): Promise<QuotaMargin> {
  const snapshot = await readJson(path, quotaSnapshotSchema, "la lectura de cuotas");
  return evaluateQuota(snapshot, Date.now());
}

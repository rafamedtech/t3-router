import type { Config, Level, Route, Task } from "./schema.ts";

export type RouteSummary = Pick<Route, "id" | "instance" | "model" | "tier">;

export interface Decision {
  status: "proposed" | "needs-review";
  route: RouteSummary | null;
  reason: string;
  confidence: Level;
  confidenceReason: string;
  /** Ruta compatible que se puede ofrecer; nunca se aplica sin confirmación. */
  alternative: RouteSummary | null;
  policyVersion: string;
}

/** La política elige el modelo sin conocer el mecanismo de envío. */
export type PolicyConfig = Omit<Config, "executionMode">;

/** Motivo por el que se descarta una ruta. La política decide por `cause`; `message` solo se muestra. */
export interface Incompatibility {
  cause: "constraint" | "instance" | "missing-model";
  message: string;
}

/** Motivo por el que una ruta no está disponible en T3 Code, o `null` si lo está. */
export type Unavailability = (route: Route) => Incompatibility | null;

/** Porcentaje de cuota restante de una ruta, o `null` si no hay una lectura fiable. 0 es agotamiento confirmado. */
export type QuotaMargin = (route: Route) => number | null;

interface Candidate {
  entry: Route;
  /** Posición de la regla: dos reglas pueden repetir su ID. */
  rule: number;
  id: string;
  reason: string;
  quotaTieBreak: boolean;
  fallback: boolean;
}

const levels: Record<Level, number> = { low: 0, medium: 1, high: 2 };

const summary = ({ id, instance, model, tier }: Route): RouteSummary => ({ id, instance, model, tier });

/**
 * Precedencia: límites, requisitos y disponibilidad filtran siempre; luego opción manual, regla
 * del proyecto y ruta por defecto. Una opción manual incompatible nunca se sustituye en silencio.
 * Con `onMissingModel: "needs-review"`, tampoco la primera ruta elegible de una regla si falta su modelo.
 * Con `quota`, una regla de nivel con `quotaTieBreak` propone la ruta con más margen entre las suyas, y una
 * ruta elegida sin cuota exige revisión.
 */
export function decide(
  task: Task,
  config: PolicyConfig,
  unavailability: Unavailability = () => null,
  quota?: QuotaMargin,
): Decision {
  const { policyVersion } = config;
  const find = (id: string) => config.routes.find((route) => route.id === id);

  const constraint = (message: string): Incompatibility => ({ cause: "constraint", message });
  const incompatibility = (route: Route | undefined): Incompatibility | null => {
    if (!route) return constraint("no existe en el catálogo");
    if (!route.enabled) return constraint("está deshabilitada");
    if (levels[task.risk] > levels[route.maxRisk]) return constraint(`no admite riesgo ${task.risk}`);
    const missing = task.requiredCapabilities.filter((capability) => !route.capabilities.includes(capability));
    if (missing.length > 0) return constraint(`le falta: ${missing.join(", ")}`);
    return unavailability(route);
  };

  const candidates = config.rules.flatMap(({ when, route, tier, id, reason, quotaTieBreak = false }, rule) => {
    if (when.kinds && !when.kinds.includes(task.kind)) return [];
    if (when.complexity && !when.complexity.includes(task.complexity)) return [];
    if (when.risk && !when.risk.includes(task.risk)) return [];
    return config.routes
      .filter((entry) => route ? entry.id === route : entry.tier === tier)
      .map((entry) => ({ entry, rule, id, reason, quotaTieBreak, fallback: false }));
  });
  const base = find(config.defaultRoute);
  if (base) {
    candidates.push({
      entry: base, rule: -1, id: "default", reason: "Ruta por defecto del proyecto.", quotaTieBreak: false, fallback: true,
    });
  }

  const manual = task.manualRoute === undefined ? undefined : find(task.manualRoute);
  const manualProblem = incompatibility(manual);
  const selected = manual && manualProblem === null ? manual : null;
  const skipped: string[] = [];
  let missingModel: string | null = null;
  const seen = new Set<string>();
  const compatible: Candidate[] = [];
  for (const candidate of candidates) {
    const { entry, id } = candidate;
    if (seen.has(entry.id) || entry.id === selected?.id) continue;
    seen.add(entry.id);
    const problem = incompatibility(entry);
    if (problem === null) {
      compatible.push(candidate);
    } else if (compatible.length === 0 && missingModel === null) {
      if (config.onMissingModel === "needs-review" && problem.cause === "missing-model" && !candidate.fallback) {
        // Se sigue recorriendo solo para encontrar la alternativa que se ofrece.
        missingModel = `La ruta ${entry.id} (${id}) ${problem.message}. onMissingModel exige revisión.`;
      } else {
        skipped.push(`Se descartó ${entry.id} (${id}): ${problem.message}.`);
      }
    }
  }

  const isExhausted = (route: Route) => quota?.(route) === 0;
  /** Primera ruta que se puede ofrecer: una agotada volvería a exigir revisión. */
  const offer = (routes: Candidate[]) => {
    const available = routes.find(({ entry }) => !isExhausted(entry));
    return available ? summary(available.entry) : null;
  };
  const alternative = offer(compatible);
  const review = (reason: string): Decision => ({
    status: "needs-review", route: null, reason, alternative, policyVersion,
    confidence: "low", confidenceReason: reason,
  });

  if (task.manualRoute !== undefined) {
    if (!selected) return review(`La selección manual ${task.manualRoute} ${manualProblem?.message}.`);
    if (isExhausted(selected)) return review(`La selección manual ${selected.id} tiene la cuota agotada.`);
    return {
      status: "proposed", route: summary(selected), reason: "Selección manual.", alternative, policyVersion,
      confidence: "high", confidenceReason: "La ruta elegida explícitamente cumple los requisitos.",
    };
  }
  if (task.uncertain) return review("Clasificación incierta: requiere selección manual.");
  if (missingModel !== null) return review([...skipped, missingModel].join(" "));
  const { ordered, note } = quota ? breakTie(compatible, quota) : { ordered: compatible, note: null };
  const [first, ...rest] = ordered;
  if (!first) return review(skipped.join(" "));
  const notes = [...skipped, ...(note === null ? [] : [note])];
  if (isExhausted(first.entry)) {
    return review([...notes, `La ruta ${first.entry.id} (${first.id}) tiene la cuota agotada.`].join(" "));
  }
  return {
    status: "proposed",
    route: summary(first.entry),
    reason: [first.reason, ...notes].join(" "),
    alternative: offer(rest),
    policyVersion,
    confidence: first.fallback || skipped.length > 0 ? "medium" : "high",
    confidenceReason: skipped.length > 0
      ? "Se descartaron rutas de mayor prioridad."
      : first.fallback ? "Se usó la ruta por defecto." : `Coincide la regla ${first.id} sin descartes.`,
  };
}

/** Ordena solo las rutas de la regla ganadora, y solo si se conoce el margen de todas. Un empate conserva su orden. */
function breakTie(compatible: Candidate[], quota: QuotaMargin): { ordered: Candidate[]; note: string | null } {
  const unchanged = (note: string | null) => ({ ordered: compatible, note });
  const [first] = compatible;
  if (!first?.quotaTieBreak) return unchanged(null);
  const tied = compatible.filter(({ rule }) => rule === first.rule);
  if (tied.length < 2) return unchanged(null);
  const measured = tied.flatMap((candidate) => {
    const margin = quota(candidate.entry);
    return margin === null ? [] : [{ candidate, margin }];
  });
  if (measured.length < tied.length) {
    const missing = tied.filter(({ entry }) => quota(entry) === null).map(({ entry }) => entry.id);
    return unchanged(`Sin desempate por cuota (${first.id}): no hay una lectura fiable de ${missing.join(", ")}. Se conserva el orden.`);
  }
  const sorted = measured.toSorted((a, b) => b.margin - a.margin);
  const margins = sorted.map(({ candidate, margin }) => `${candidate.entry.id} ${margin} %`).join(", ");
  const even = sorted[0]?.margin === sorted[1]?.margin ? " Entre las empatadas se conserva el orden." : "";
  return {
    ordered: [...sorted.map(({ candidate }) => candidate), ...compatible.filter(({ rule }) => rule !== first.rule)],
    note: `Desempate por cuota restante (${first.id}): ${margins}.${even}`,
  };
}

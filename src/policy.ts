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

const levels: Record<Level, number> = { low: 0, medium: 1, high: 2 };

const summary = ({ id, instance, model, tier }: Route): RouteSummary => ({ id, instance, model, tier });

/**
 * Precedencia: límites, requisitos y disponibilidad filtran siempre; luego opción manual, regla
 * del proyecto y ruta por defecto. Una opción manual incompatible nunca se sustituye en silencio.
 * Con `onMissingModel: "needs-review"`, tampoco la primera ruta elegible de una regla si falta su modelo.
 */
export function decide(task: Task, config: PolicyConfig, unavailability: Unavailability = () => null): Decision {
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

  const candidates = config.rules.flatMap(({ when, route, tier, id, reason }) => {
    if (when.kinds && !when.kinds.includes(task.kind)) return [];
    if (when.complexity && !when.complexity.includes(task.complexity)) return [];
    if (when.risk && !when.risk.includes(task.risk)) return [];
    return config.routes
      .filter((entry) => route ? entry.id === route : entry.tier === tier)
      .map((entry) => ({ entry, id, reason, fallback: false }));
  });
  const base = find(config.defaultRoute);
  if (base) candidates.push({ entry: base, id: "default", reason: "Ruta por defecto del proyecto.", fallback: true });

  const manual = task.manualRoute === undefined ? undefined : find(task.manualRoute);
  const manualProblem = incompatibility(manual);
  const selected = manual && manualProblem === null ? manual : null;
  const skipped: string[] = [];
  let missingModel: string | null = null;
  const seen = new Set<string>();
  const compatible = [];
  for (const candidate of candidates) {
    const { entry, id } = candidate;
    if (seen.has(entry.id) || entry.id === selected?.id) continue;
    seen.add(entry.id);
    const problem = incompatibility(entry);
    if (problem === null) {
      compatible.push(candidate);
      if (selected || compatible.length === 2) break;
    } else if (compatible.length === 0 && missingModel === null) {
      if (config.onMissingModel === "needs-review" && problem.cause === "missing-model" && !candidate.fallback) {
        // Se sigue recorriendo solo para encontrar la alternativa que se ofrece.
        missingModel = `La ruta ${entry.id} (${id}) ${problem.message}. onMissingModel exige revisión.`;
      } else {
        skipped.push(`Se descartó ${entry.id} (${id}): ${problem.message}.`);
      }
    }
  }

  const [first, second] = compatible;
  const alternative = first ? summary(first.entry) : null;
  const review = (reason: string): Decision => ({
    status: "needs-review", route: null, reason, alternative, policyVersion,
    confidence: "low", confidenceReason: reason,
  });

  if (task.manualRoute !== undefined) {
    if (!selected) return review(`La selección manual ${task.manualRoute} ${manualProblem?.message}.`);
    return {
      status: "proposed", route: summary(selected), reason: "Selección manual.", alternative, policyVersion,
      confidence: "high", confidenceReason: "La ruta elegida explícitamente cumple los requisitos.",
    };
  }
  if (task.uncertain) return review("Clasificación incierta: requiere selección manual.");
  if (missingModel !== null) return review([...skipped, missingModel].join(" "));
  if (!first) return review(skipped.join(" "));
  return {
    status: "proposed",
    route: summary(first.entry),
    reason: [first.reason, ...skipped].join(" "),
    alternative: second ? summary(second.entry) : null,
    policyVersion,
    confidence: first.fallback || skipped.length > 0 ? "medium" : "high",
    confidenceReason: skipped.length > 0
      ? "Se descartaron rutas de mayor prioridad."
      : first.fallback ? "Se usó la ruta por defecto." : `Coincide la regla ${first.id} sin descartes.`,
  };
}

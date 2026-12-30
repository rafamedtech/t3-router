import { describe, expect, test } from "vitest";
import { decide, type PolicyConfig, type QuotaMargin, type Unavailability } from "../src/policy.ts";
import type { Route, Task } from "../src/schema.ts";

const route = (id: string, extra: Partial<Route> = {}): Route => ({
  id,
  instance: `${id}-instancia`,
  model: `${id}-modelo`,
  enabled: true,
  capabilities: ["repo-read"],
  maxRisk: "high",
  ...extra,
});

const task = (extra: Partial<Task> = {}): Task => ({
  id: "T-1",
  kind: "bugfix",
  complexity: "low",
  risk: "low",
  requiredCapabilities: ["repo-read"],
  uncertain: false,
  ...extra,
});

function policy(routes: Route[], input: Task) {
  const config: PolicyConfig = {
    schemaVersion: 1,
    policyVersion: "test",
    project: "demo",
    runtimeMode: "auto-accept-edits",
    defaultRoute: "base",
    routes,
    rules: [{ id: "bugs", when: { kinds: ["bugfix"] }, route: "regla", reason: "Es un bug." }],
  };
  return decide(input, config);
}

test("la regla del proyecto gana a la ruta por defecto", () => {
  const routes = [route("base"), route("regla")];
  expect(policy(routes, task()).route?.id).toBe("regla");
  expect(policy(routes, task({ kind: "docs" })).route?.id).toBe("base");
});

test("una selección manual válida gana a la regla, incluso si la tarea es incierta", () => {
  const decision = policy([route("base"), route("regla")], task({ manualRoute: "base", uncertain: true }));
  expect(decision).toMatchObject({ status: "proposed", route: { id: "base" } });
});

test.each([
  ["inexistente", []],
  ["deshabilitada", [route("manual", { enabled: false })]],
  ["sin capacidades", [route("manual", { capabilities: [] })]],
  ["con riesgo insuficiente", [route("manual", { maxRisk: "low" })]],
])("una selección manual %s pide revisión y no se sustituye", (_name, extra) => {
  const decision = policy([route("base"), route("regla"), ...extra], task({ manualRoute: "manual", risk: "medium" }));
  expect(decision).toMatchObject({ status: "needs-review", route: null, alternative: { id: "regla" } });
});

test("descarta una regla incompatible y explica el motivo", () => {
  const decision = policy([route("base"), route("regla", { enabled: false })], task());
  expect(decision.route?.id).toBe("base");
  expect(decision.reason).toContain("Se descartó regla (bugs): está deshabilitada.");
});

test("sin rutas compatibles pide revisión sin alternativa", () => {
  const decision = policy([route("base"), route("regla")], task({ requiredCapabilities: ["task-read"] }));
  expect(decision).toMatchObject({ status: "needs-review", route: null, alternative: null });
});

test("una tarea incierta nunca aparece como propuesta", () => {
  expect(policy([route("base"), route("regla")], task({ uncertain: true }))).toMatchObject({
    status: "needs-review",
    route: null,
  });
});

const tiers: PolicyConfig = {
  schemaVersion: 1,
  policyVersion: "test",
  project: "demo",
  runtimeMode: "auto",
  defaultRoute: "base",
  routes: [
    route("base", { tier: "standard" }),
    route("uno", { tier: "advanced" }),
    route("dos", { tier: "advanced" }),
  ],
  rules: [{ id: "riesgo", when: { risk: ["high"] }, tier: "advanced", reason: "Riesgo alto." }],
};

test("una regla por riesgo usa el orden del nivel y ofrece otra ruta compatible", () => {
  expect(decide(task({ risk: "high" }), tiers)).toMatchObject({
    route: { id: "uno", tier: "advanced" }, alternative: { id: "dos" }, confidence: "high",
  });
  expect(decide(task(), tiers)).toMatchObject({
    route: { id: "base" }, alternative: null, confidence: "medium",
  });
});

test("la elección manual prevalece y la alternativa nunca repite la ruta elegida", () => {
  expect(decide(task({ risk: "high", manualRoute: "base" }), tiers)).toMatchObject({
    route: { id: "base" }, alternative: { id: "uno" }, confidence: "high",
  });
  expect(decide(task({ risk: "high", manualRoute: "uno" }), tiers).alternative?.id).toBe("dos");
  expect(decide(task({ risk: "high", manualRoute: "ausente" }), tiers)).toMatchObject({
    status: "needs-review", confidence: "low", route: null, alternative: { id: "uno" },
  });
});

test("un descarte reduce la confianza y el inventario también filtra la alternativa", () => {
  const result = decide(task({ risk: "high" }), tiers, ({ id }) =>
    id === "dos" ? null : { cause: "instance", message: "no disponible" });
  expect(result).toMatchObject({ route: { id: "dos" }, confidence: "medium", alternative: null });
  expect(result.reason).toContain("Se descartó uno");
  expect(decide(task({ uncertain: true }), tiers).confidence).toBe("low");
});

describe("onMissingModel", () => {
  const missing = (...ids: string[]): Unavailability => ({ id }) =>
    ids.includes(id) ? { cause: "missing-model", message: "no tiene su modelo" } : null;
  const strict: PolicyConfig = { ...tiers, onMissingModel: "needs-review" };
  const direct: PolicyConfig = {
    ...strict,
    rules: [
      { id: "directa", when: { kinds: ["bugfix"] }, route: "uno", reason: "Es un bug." },
      { id: "siguiente", when: { kinds: ["bugfix"] }, route: "dos", reason: "Otra regla." },
    ],
  };
  const high = task({ risk: "high" });

  test("omitida o con fallback pasa a la siguiente ruta con el mismo resultado", () => {
    const omitted = decide(high, tiers, missing("uno"));
    expect(omitted).toMatchObject({ status: "proposed", route: { id: "dos" }, confidence: "medium" });
    expect(omitted.reason).toBe("Riesgo alto. Se descartó uno (riesgo): no tiene su modelo.");
    expect(decide(high, { ...tiers, onMissingModel: "fallback" }, missing("uno"))).toEqual(omitted);
  });

  test.each([
    ["por nivel, antes de otra ruta", strict, high, ["uno"], "dos"],
    ["por nivel, antes de la ruta por defecto", strict, high, ["uno", "dos"], "base"],
    ["directa, antes de otra regla", direct, task(), ["uno"], "dos"],
    ["directa, antes de la ruta por defecto", direct, task(), ["uno", "dos"], "base"],
    ["sin ninguna alternativa", direct, task(), ["uno", "dos", "base"], null],
  ])("needs-review detiene una regla %s", (_name, config, input, ids, alternative) => {
    const decision = decide(input, config, missing(...ids));
    expect(decision).toMatchObject({ status: "needs-review", route: null, confidence: "low" });
    expect(decision.alternative?.id ?? null).toBe(alternative);
    expect(decision.reason).toContain("no tiene su modelo");
    expect(decision.reason).toContain("onMissingModel");
    expect(decision.reason).not.toContain("Se descartó dos");
  });

  test("con el modelo presente no cambia nada, aunque falte el de una candidata posterior", () => {
    expect(decide(high, strict)).toEqual(decide(high, tiers));
    expect(decide(high, strict, missing("dos"))).toMatchObject({
      status: "proposed", route: { id: "uno" }, alternative: { id: "base" }, confidence: "high",
    });
    expect(decide(task(), direct, missing("dos", "base"))).toMatchObject({
      status: "proposed", route: { id: "uno" }, alternative: null,
    });
  });

  test("otras incompatibilidades siguen pasando a la siguiente ruta", () => {
    const unavailable: Unavailability = ({ id }) =>
      id === "uno" ? { cause: "instance", message: "usa un modelo que no está en el inventario" } : null;
    expect(decide(high, strict, unavailable).route?.id).toBe("dos");
    // `uno` no es elegible por sus propios límites: que además falte su modelo no detiene la decisión.
    for (const limit of [{ enabled: false }, { capabilities: [] }, { maxRisk: "low" }] satisfies Partial<Route>[]) {
      const routes = [route("base"), route("uno", { tier: "advanced", ...limit }), route("dos", { tier: "advanced" })];
      expect(decide(high, { ...strict, routes }, missing("uno")).route?.id).toBe("dos");
    }
    // Tras ese descarte, `dos` pasa a ser la primera elegible.
    const both: Unavailability = (entry) => unavailable(entry) ?? missing("dos")(entry);
    const blocked = decide(high, strict, both);
    expect(blocked).toMatchObject({ status: "needs-review", route: null, alternative: { id: "base" } });
    expect(blocked.reason).toContain("Se descartó uno");
  });

  test("la ruta por defecto sin regla aplicable conserva su resultado", () => {
    expect(decide(task(), strict, missing("base"))).toEqual(decide(task(), tiers, missing("base")));
  });

  test("la selección manual y la incertidumbre conservan su resultado", () => {
    for (const input of [
      task({ risk: "high", manualRoute: "dos" }),
      task({ risk: "high", manualRoute: "uno" }),
      task({ risk: "high", manualRoute: "ausente" }),
      task({ risk: "high", uncertain: true }),
      task({ risk: "high", uncertain: true, manualRoute: "dos" }),
    ]) {
      expect(decide(input, strict, missing("uno"))).toEqual(decide(input, tiers, missing("uno")));
    }
    expect(decide(task({ risk: "high", manualRoute: "dos" }), strict, missing("uno")).route?.id).toBe("dos");
    expect(decide(task({ risk: "high", manualRoute: "uno" }), strict, missing("uno"))).toMatchObject({
      status: "needs-review", route: null, reason: "La selección manual uno no tiene su modelo.", alternative: { id: "dos" },
    });
    expect(decide(task({ risk: "high", uncertain: true }), strict, missing("uno")).reason).toContain("Clasificación incierta");
  });
});

describe("quotaTieBreak", () => {
  const high = task({ risk: "high" });
  const config: PolicyConfig = {
    ...tiers,
    routes: [...tiers.routes, route("tres", { tier: "advanced" })],
    rules: [{ id: "riesgo", when: { risk: ["high"] }, tier: "advanced", quotaTieBreak: true, reason: "Riesgo alto." }],
  };
  const { quotaTieBreak: _, ...plainRule } = config.rules[0] as PolicyConfig["rules"][number];
  const inactive: PolicyConfig = { ...config, rules: [plainRule] };
  const margins = (values: Record<string, number>): QuotaMargin => ({ id }) => values[id] ?? null;
  const choose = (values: Record<string, number>, input = high, using = config, unavailability?: Unavailability) =>
    decide(input, using, unavailability, margins(values));

  test("gana el mayor margen de la regla, incluso el tercero, y explica el orden", () => {
    const decision = choose({ uno: 10, dos: 30, tres: 80, base: 100 });
    expect(decision).toMatchObject({
      status: "proposed", route: { id: "tres" }, alternative: { id: "dos" }, confidence: "high",
    });
    expect(decision.reason).toBe("Riesgo alto. Desempate por cuota restante (riesgo): tres 80 %, dos 30 %, uno 10 %.");
  });

  test("un empate conserva el orden del catálogo", () => {
    expect(choose({ uno: 40, dos: 40, tres: 40 })).toMatchObject({ route: { id: "uno" }, alternative: { id: "dos" } });
    expect(choose({ uno: 10, dos: 40, tres: 40 })).toMatchObject({ route: { id: "dos" }, alternative: { id: "tres" } });
  });

  test("si falta la lectura de una candidata compatible se conserva el orden", () => {
    const decision = choose({ uno: 10, dos: 90 });
    expect(decision).toMatchObject({ status: "proposed", route: { id: "uno" }, alternative: { id: "dos" } });
    expect(decision.reason).toContain("no hay una lectura fiable de tres");
  });

  test("una candidata incompatible no compite ni impide comparar las demás", () => {
    const missing: Unavailability = ({ id }) => (id === "tres" ? { cause: "missing-model", message: "no está" } : null);
    expect(choose({ uno: 10, dos: 30, tres: 99 }, high, config, missing).route?.id).toBe("dos");
    expect(choose({ uno: 10, dos: 30 }, high, config, missing).route?.id).toBe("dos");
    const limited = config.routes.map((entry) => (entry.id === "tres" ? { ...entry, capabilities: [] } : entry));
    expect(choose({ uno: 10, dos: 30, tres: 99 }, high, { ...config, routes: limited }).route?.id).toBe("dos");
  });

  test("sin la opción o sin lectura el resultado es el mismo que antes", () => {
    const before = decide(high, inactive);
    expect(before).toMatchObject({ route: { id: "uno" }, alternative: { id: "dos" }, reason: "Riesgo alto." });
    expect(decide(high, config)).toEqual(before);
    expect(choose({ uno: 10, dos: 30, tres: 80 }, high, inactive)).toEqual(before);
    const off = { ...config, rules: [{ ...plainRule, quotaTieBreak: false }] };
    expect(choose({ uno: 10, dos: 30, tres: 80 }, high, off)).toEqual(before);
  });

  test("no cambia la prioridad entre reglas, la ruta fija ni la ruta por defecto", () => {
    const values = { base: 1, uno: 10, dos: 30, tres: 80 };
    const fixed = { id: "fija", when: { risk: ["high" as const] }, route: "uno", reason: "Fija." };
    expect(choose(values, high, { ...config, rules: [fixed, ...config.rules] })).toMatchObject({
      route: { id: "uno" }, reason: "Fija.",
    });
    // La primera regla gana aunque la segunda, con el mismo ID, tenga más margen.
    const tier = (name: "economy" | "standard") => ({ ...plainRule, tier: name, quotaTieBreak: true });
    const routes = [route("base"), route("a", { tier: "economy" }), route("b", { tier: "standard" })];
    const two = { ...config, routes, rules: [tier("economy"), tier("standard")] };
    expect(choose({ a: 5, b: 95 }, high, two)).toMatchObject({ route: { id: "a" }, alternative: { id: "b" } });
    expect(choose(values, task())).toMatchObject({ route: { id: "base" }, confidence: "medium" });
  });

  test("conserva la selección manual, la incertidumbre y el modelo ausente", () => {
    const values = { uno: 10, dos: 30, tres: 80, base: 50 };
    const strict: PolicyConfig = { ...config, onMissingModel: "needs-review" };
    const missing: Unavailability = ({ id }) => (id === "uno" ? { cause: "missing-model", message: "no está" } : null);
    for (const [input, using, unavailability] of [
      [task({ risk: "high", manualRoute: "uno" }), config, undefined],
      [task({ risk: "high", manualRoute: "ausente" }), config, undefined],
      [task({ risk: "high", uncertain: true }), config, undefined],
      [high, strict, missing],
    ] as const) {
      expect(choose(values, input, using, unavailability)).toEqual(decide(input, using, unavailability));
    }
    expect(choose(values, high, config, missing)).toMatchObject({ route: { id: "tres" }, confidence: "medium" });
  });

  test("una ruta elegida y agotada exige revisión y solo ofrece otra con cuota", () => {
    const stopped = { status: "needs-review", route: null, confidence: "low" };
    const all = choose({ uno: 0, dos: 0, tres: 0 });
    expect(all).toMatchObject({ ...stopped, alternative: { id: "base" } });
    expect(all.reason).toContain("La ruta uno (riesgo) tiene la cuota agotada.");
    // Sin lectura de todas no hay desempate: la primera sigue elegida y no se sustituye.
    expect(choose({ uno: 0, dos: 90 })).toMatchObject({ ...stopped, alternative: { id: "dos" } });
    expect(choose({ uno: 0, dos: 0, tres: 90 }, high, inactive)).toMatchObject({ ...stopped, alternative: { id: "tres" } });
    expect(choose({ base: 0 }, task())).toMatchObject({ ...stopped, alternative: null });
    const manual = choose({ dos: 0, uno: 0 }, task({ risk: "high", manualRoute: "dos" }));
    expect(manual).toMatchObject({ ...stopped, alternative: { id: "tres" } });
    expect(manual.reason).toBe("La selección manual dos tiene la cuota agotada.");
  });

  test("una propuesta no ofrece como alternativa una ruta agotada", () => {
    expect(choose({ uno: 50, dos: 0, tres: 0 })).toMatchObject({ route: { id: "uno" }, alternative: { id: "base" } });
  });
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { evaluateQuota, readQuota } from "../src/adapters/quota.ts";
import { InputError } from "../src/files.ts";
import type { Route } from "../src/schema.ts";

const NOW = Date.parse("2026-01-10T12:00:00.000Z");
const MINUTE = 60_000;
const at = (minutes: number) => new Date(NOW + minutes * MINUTE).toISOString();

const window = (remainingPercent: number, minutes = 60, id = "corta") => ({ id, remainingPercent, resetsAt: at(minutes) });
const group = (id: string, windows: object[], extra: object = {}) => ({
  id, measuredAt: at(-1), complete: true, exhausted: false, windows, ...extra,
}) as Parameters<typeof evaluateQuota>[0]["groups"][number];
const route = (id: string): Route => ({ id, instance: "i", model: "m", enabled: true, capabilities: [], maxRisk: "high" });

/** Margen de una ruta que usa todos los grupos dados. */
const margin = (...groups: ReturnType<typeof group>[]) =>
  evaluateQuota({ schemaVersion: 1, groups, routes: [{ route: "r", groups: groups.map(({ id }) => id) }] }, NOW)(route("r"));

describe("margen", () => {
  test("es el menor de todas las ventanas de todos los grupos de la ruta", () => {
    expect(margin(group("a", [window(70), window(40, 600, "larga")]))).toBe(40);
    expect(margin(group("a", [window(70)]), group("b", [window(25)]))).toBe(25);
  });

  test("una cuota compartida da el mismo margen a sus rutas y repetirla no suma", () => {
    const quota = evaluateQuota({
      schemaVersion: 1,
      groups: [group("comun", [window(40)])],
      routes: [{ route: "a", groups: ["comun"] }, { route: "b", groups: ["comun", "comun"] }],
    }, NOW);
    expect([quota(route("a")), quota(route("b"))]).toEqual([40, 40]);
  });

  test("una ruta sin asociación no tiene lectura, aunque comparta instancia y modelo", () => {
    const quota = evaluateQuota({ schemaVersion: 1, groups: [group("a", [window(40)])], routes: [{ route: "a", groups: ["a"] }] }, NOW);
    expect(quota(route("b"))).toBeNull();
  });

  test("solo sirve una medición de los últimos 15 minutos que no sea futura", () => {
    const measured = (minutes: number) => margin(group("a", [window(40)], { measuredAt: at(minutes) }));
    expect([measured(0), measured(-15)]).toEqual([40, 40]);
    expect([measured(-15 - 1 / MINUTE), measured(1 / MINUTE)]).toEqual([null, null]);
    expect(margin(group("a", [], { measuredAt: at(-16), exhausted: true }))).toBeNull();
  });

  test.each([
    ["incompleto o ambiguo", group("a", [window(40)], { complete: false })],
    ["sin ventanas", group("a", [])],
    ["con una ventana ya reiniciada", group("a", [window(40), window(90, 0, "otra")])],
    ["agotado en una ventana ya reiniciada", group("a", [window(0, 0)])],
    ["declarado agotado antes de un reinicio", group("a", [window(5, -0.5)], { exhausted: true })],
  ])("un grupo %s no tiene margen, y tampoco la ruta", (_name, unknown) => {
    expect(margin(unknown)).toBeNull();
    expect(margin(group("b", [window(80)]), unknown)).toBeNull();
  });

  test("un agotamiento confirmado da 0 aunque falten otros datos", () => {
    expect(margin(group("a", [window(3)], { exhausted: true }))).toBe(0);
    expect(margin(group("a", [], { exhausted: true, complete: false }))).toBe(0);
    expect(margin(group("a", [window(0), window(50, -1, "otra")]))).toBe(0);
    expect(margin(group("a", [window(0)], { complete: false }), group("b", []))).toBe(0);
  });
});

describe("contrato", () => {
  const PRIVATE = "dato-privado";
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "t3-router-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const valid = { schemaVersion: 1, groups: [group("a", [window(40)])], routes: [{ route: "r", groups: ["a"] }] };
  async function read(value: unknown) {
    const path = join(dir, "cuotas.json");
    await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
    return readQuota(path);
  }

  test("lee un archivo válido con la hora actual", async () => {
    // La medición ficticia es antigua para el reloj real.
    expect((await read(valid))(route("r"))).toBeNull();
    const now = Date.now();
    const recent = {
      ...group("a", [{ ...window(40), resetsAt: new Date(now + MINUTE).toISOString() }]),
      measuredAt: new Date(now - 1000).toISOString(),
    };
    expect((await read({ ...valid, groups: [recent] }))(route("r"))).toBe(40);
  });

  test.each<[string, unknown]>([
    ["que no es JSON", `{"${PRIVATE}": ${PRIVATE}`],
    ["que no es un objeto", [PRIVATE]],
    ["de otra versión", { ...valid, schemaVersion: PRIVATE }],
    ["con un campo de más", { ...valid, [PRIVATE]: PRIVATE }],
    ["con un campo de más en un grupo", { ...valid, groups: [{ ...valid.groups[0], [PRIVATE]: PRIVATE }] }],
    ["con un campo de más en una ventana", { ...valid, groups: [group("a", [{ ...window(1), [PRIVATE]: PRIVATE }])] }],
    ["con un campo de más en una ruta", { ...valid, routes: [{ ...valid.routes[0], [PRIVATE]: PRIVATE }] }],
    ["con un porcentaje mayor de 100", { ...valid, groups: [group("a", [window(101)])] }],
    ["con un porcentaje negativo", { ...valid, groups: [group("a", [window(-1)])] }],
    ["con un porcentaje en texto", { ...valid, groups: [group("a", [{ ...window(1), remainingPercent: PRIVATE }])] }],
    ["con un reinicio inválido", { ...valid, groups: [group("a", [{ ...window(1), resetsAt: PRIVATE }])] }],
    ["sin hora de medición", { ...valid, groups: [group("a", [window(1)], { measuredAt: undefined })] }],
    ["con una hora inválida", { ...valid, groups: [group("a", [window(1)], { measuredAt: PRIVATE })] }],
    ["con grupos duplicados", { ...valid, groups: [group(PRIVATE, []), group(PRIVATE, [])], routes: [] }],
    ["con ventanas contradictorias", { ...valid, groups: [group("a", [window(80, 60, PRIVATE), window(20, 60, PRIVATE)])] }],
    ["con una ventana duplicada que declara agotamiento", { ...valid, groups: [group("a", [window(80, 60, PRIVATE), window(0, 60, PRIVATE)])] }],
    ["con rutas duplicadas", { ...valid, routes: [{ route: PRIVATE, groups: ["a"] }, { route: PRIVATE, groups: ["a"] }] }],
    ["con un grupo inexistente", { ...valid, routes: [{ route: "r", groups: [PRIVATE] }] }],
    ["con una ruta sin grupos", { ...valid, routes: [{ route: "r", groups: [] }] }],
  ])("rechaza un archivo %s sin repetir su contenido", async (_name, value) => {
    const error = await read(value).then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(InputError);
    expect(String(error)).toContain("la lectura de cuotas");
    expect(String(error)).not.toContain(PRIVATE);
  });
});

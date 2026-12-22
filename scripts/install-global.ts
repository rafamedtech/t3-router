import { chmod, lstat, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as z from "zod";
import { InputError, readJson } from "../src/files.ts";
import { checkProjects, links, management } from "../src/global.ts";
import { configSchema } from "../src/schema.ts";

async function install() {
  const repo = resolve(import.meta.dirname, "..");
  const args = z.tuple([z.string().min(1)]).or(z.tuple([])).safeParse(process.argv.slice(2));
  if (!args.success) throw new InputError("Uso: pnpm setup:global [configuración inicial]");
  const pending = [];
  for (const link of links(repo)) {
    const target = await realpath(link.target);
    const stat = await lstat(link.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!stat) pending.push(link);
    else if (!stat.isSymbolicLink() || await realpath(link.path) !== target) {
      throw new InputError(`Ya existe otra instalación en ${link.path}. Se conserva sin cambios.`);
    }
  }
  const config = join(homedir(), ".config/t3-router/config.json");
  const source = args.data[0];
  if (source) {
    const { project, runtimeMode, ...defaults } = await readJson(source, configSchema, "la configuración inicial");
    await mkdir(dirname(config), { recursive: true, mode: 0o700 });
    try {
      await writeFile(config, JSON.stringify({ defaults }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new InputError("Ya existe la configuración global. Ejecuta sin ruta para conservarla.");
    }
  }
  await checkProjects();
  await chmod(join(repo, "dist/cli.js"), 0o755);
  for (const { path, target } of pending) {
    await mkdir(dirname(path), { recursive: true });
    await symlink(target, path);
  }
  console.log(await management(["doctor"]));
}

try {
  await install();
} catch (error) {
  if (!(error instanceof InputError)) throw error;
  console.error(error.message);
  process.exitCode = 2;
}

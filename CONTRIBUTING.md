# Contribuir a T3 Router

Usa Node.js 24.11.1 o una versión posterior de la serie 24 y la versión de pnpm indicada en `package.json`. No hace falta instalar el CLI global para desarrollar.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm dry-run
```

Para corregir un fallo, añade primero una prueba que lo reproduzca. En una regla nueva cubre coincidencia, descarte y conflicto con una selección manual. Mantén la política libre de operaciones de entrada y salida. Conserva la compatibilidad de los identificadores de envío y el bloqueo de duplicados entre modos.

Describe el cambio, cómo probarlo y cualquier impacto en configuraciones existentes. Usa únicamente ejemplos inventados. Consulta [Seguridad](SECURITY.md) antes de publicar una incidencia o enviar un PR.

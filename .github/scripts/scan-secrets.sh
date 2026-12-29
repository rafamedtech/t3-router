#!/usr/bin/env bash
# Revisa todo el historial de un repo. Falla si hay secretos o si la revisión queda incompleta.
set -euo pipefail

if [ "$#" -ne 2 ] || [ ! -x "$1" ] || [ ! -d "$2" ]; then
  echo "Uso: $0 <ruta de gitleaks> <ruta del repo>" >&2
  exit 2
fi

gitleaks=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
cd "$2"
cd "$(git rev-parse --show-toplevel)"

fail() {
  echo "Revisión fallida: $1" >&2
  exit 1
}

# Gitleaks siempre aplica este archivo si está en la raíz: ninguna opción lo anula.
if [ -e .gitleaksignore ] || [ -L .gitleaksignore ]; then
  fail "No se admite .gitleaksignore en la raíz porque puede ocultar secretos."
fi

tmp=$(mktemp -d)
completed=0
# Bash 3.2 puede salir con 0 si aborta con un trap activo: solo aprueba si se llegó al final.
trap 'code=$?; rm -rf -- "$tmp"; [ "$completed" -eq 1 ] || [ "$code" -ne 0 ] || code=1; exit "$code"' EXIT

# --text incluye los archivos que Git trata como binarios por sus atributos o su contenido.
log_opts="--all --full-history -m --text --no-textconv --no-ext-diff"

# Gitleaks sale con 0 aunque Git falle. Se ejecuta antes el mismo git log para comprobarlo.
# El mensaje de Git no se muestra porque puede citar contenido del repo.
git_code=0
# shellcheck disable=SC2086 # Son varias opciones separadas por espacios.
git log -p -U0 $log_opts > /dev/null 2> "$tmp/git-stderr" || git_code=$?
if [ "$git_code" -ne 0 ] || [ -s "$tmp/git-stderr" ]; then
  fail "Git no pudo leer todo el historial sin avisos (código $git_code). Ejecuta «git log -p -U0 ${log_opts}» en local para ver el motivo."
fi

# Esta configuración sustituye a cualquier .gitleaks.toml del repo.
printf '[extend]\nuseDefault = true\n' > "$tmp/gitleaks.toml"

scan_code=0
"$gitleaks" git --redact=100 --no-color --ignore-gitleaks-allow \
  --config="$tmp/gitleaks.toml" --log-opts="$log_opts" . > "$tmp/output" 2>&1 || scan_code=$?

# Las líneas de error pueden citar mensajes de Git, así que tampoco se muestran.
grep -v ' ERR ' "$tmp/output" || true

if [ "$scan_code" -ne 0 ]; then
  fail "Gitleaks encontró secretos o falló (código $scan_code)."
fi
if grep -q ' ERR ' "$tmp/output" || ! grep -q 'no leaks found' "$tmp/output"; then
  fail "Gitleaks no completó la revisión."
fi
completed=1

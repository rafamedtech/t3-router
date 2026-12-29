#!/usr/bin/env bash
# Autoprueba de scan-secrets.sh con repos temporales y un token ficticio.
# El token se genera en cada ejecución y nunca se imprime.
set -euo pipefail

if [ "$#" -ne 1 ] || [ ! -x "$1" ]; then
  echo "Uso: $0 <ruta de gitleaks>" >&2
  exit 2
fi

gitleaks=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
scan=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scan-secrets.sh
real_git=$(command -v git)
tmp=$(mktemp -d)
completed=0
# Bash 3.2 puede salir con 0 si aborta con un trap activo: solo aprueba si se llegó al final.
trap 'code=$?; rm -rf -- "$tmp"; [ "$completed" -eq 1 ] || [ "$code" -ne 0 ] || code=1; exit "$code"' EXIT

# Los repos de prueba no dependen de la configuración ni del repo de quien llama.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Prueba GIT_AUTHOR_EMAIL=prueba@example.com
export GIT_COMMITTER_NAME=Prueba GIT_COMMITTER_EMAIL=prueba@example.com

token="ghp_$(head -c 8192 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | cut -c1-36)"
if [ "${#token}" -ne 40 ]; then
  echo "No se pudo generar el token de prueba." >&2
  exit 1
fi

failures=0

new_repo() {
  repo="$tmp/$1"
  git init -q "$repo"
  echo "Texto de ejemplo" > "$repo/LEEME.txt"
  commit
}

commit() {
  git -C "$repo" add -A
  git -C "$repo" commit -qm "Prueba"
}

fail() {
  echo "FALLA  $1: $2"
  failures=$((failures + 1))
}

# check <caso> <pasa|falla> <texto esperado en la salida> [gitleaks]
check() {
  local code=0 output
  output=$(bash "$scan" "${4:-$gitleaks}" "$repo" 2>&1) || code=$?
  if [[ "$output" == *"$token"* ]]; then
    fail "$1" "la salida muestra el token"
  elif [ "$2" = pasa ] && [ "$code" -ne 0 ]; then
    fail "$1" "debía pasar y terminó con código $code"
  elif [ "$2" = falla ] && [ "$code" -eq 0 ]; then
    fail "$1" "debía rechazarse y terminó con código 0"
  elif [[ "$output" != *"$3"* ]]; then
    fail "$1" "código $code, pero falta el motivo «$3»"
  else
    echo "PASA   $1 (código $code)"
  fi
}

new_repo limpio
check "repo limpio" pasa "no leaks found"

new_repo normal
echo "$token" > "$repo/dato.txt"
commit
check "archivo normal" falla "leaks found: 1"

for attribute in -diff binary; do
  new_repo "atributo$attribute"
  echo "dato.txt $attribute" > "$repo/.gitattributes"
  echo "$token" > "$repo/dato.txt"
  commit
  check "atributo $attribute" falla "leaks found: 1"
done

new_repo nulo
printf 'a\0b\n%s\n' "$token" > "$repo/dato.txt"
commit
check "byte nulo" falla "leaks found: 1"

new_repo intermedio
echo "$token" > "$repo/dato.txt"
commit
rm -- "$repo/dato.txt"
commit
check "añadido y borrado" falla "leaks found: 1"

new_repo configuracion
printf '[extend]\nuseDefault = true\n[[allowlists]]\npaths = [".*"]\n' > "$repo/.gitleaks.toml"
echo "$token" > "$repo/dato.txt"
commit
check ".gitleaks.toml" falla "leaks found: 1"

new_repo comentario
echo "$token # gitleaks:allow" > "$repo/dato.txt"
commit
check "comentario gitleaks:allow" falla "leaks found: 1"

new_repo ignorado
echo "dato.txt:github-pat:1" > "$repo/.gitleaksignore"
echo "$token" > "$repo/dato.txt"
commit
check ".gitleaksignore" falla "No se admite .gitleaksignore"

new_repo objeto
echo "Contenido que se perderá" > "$repo/dato.txt"
commit
object=$(git -C "$repo" rev-parse HEAD:dato.txt)
rm -f -- "$repo/.git/objects/${object:0:2}/${object:2}"
check "objeto ausente" falla "Git no pudo leer todo el historial"

# Git termina con 0, pero avisa por stderr.
new_repo aviso
mkdir "$tmp/bin"
printf '#!/bin/sh\necho "aviso de prueba" >&2\nexec "%s" "$@"\n' "$real_git" > "$tmp/bin/git"
chmod +x "$tmp/bin/git"
original_path=$PATH
PATH="$tmp/bin:$PATH"
check "Git escribe en stderr" falla "Git no pudo leer todo el historial"
PATH=$original_path

# Un Gitleaks simulado aísla las comprobaciones sobre su resultado.
new_repo simulado
fake="$tmp/gitleaks-simulado"
printf '#!/bin/sh\necho "0:00AM ERR error de prueba"\necho "0:00AM INF no leaks found"\n' > "$fake"
chmod +x "$fake"
check "Gitleaks informa de un error y sale con 0" falla "Gitleaks no completó la revisión" "$fake"
printf '#!/bin/sh\nexit 0\n' > "$fake"
check "Gitleaks no confirma el resultado" falla "Gitleaks no completó la revisión" "$fake"
printf '#!/bin/sh\necho "0:00AM INF no leaks found"\nexit 3\n' > "$fake"
check "Gitleaks sale con error" falla "Gitleaks encontró secretos o falló" "$fake"

if [ "$failures" -ne 0 ]; then
  echo "Autoprueba fallida: $failures casos."
  exit 1
fi
completed=1
echo "Autoprueba superada."

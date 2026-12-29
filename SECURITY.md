# Seguridad

## Informar de un problema

Usa la opción privada de GitHub «Report a vulnerability» si está habilitada. Si no aparece, solicita un canal privado al responsable del repositorio sin divulgar detalles en público. Incluye versión, impacto y una reproducción con datos ficticios. Nunca adjuntes tokens, sesiones ni configuraciones reales.

## Protección de datos

- Revisa la configuración, la skill y los anexos de cada proyecto antes de dar permisos de escritura. Empieza con `approval-required`.
- Crea una carpeta temporal privada fuera del repositorio para los planes, el inventario y las respuestas de T3. La salida de `config show` también puede incluir información interna.
- Protege `~/.config/t3-router` y `~/.local/state/t3-router`. El registro identifica trabajos, su clasificación, su ruta y su resultado, y puede incluir IDs de hilos. Eliminarlo desactiva la detección de envíos anteriores.
- El CLI no ejecuta el plan. Verificar la ruta no acredita que los cambios cumplan el objetivo. Revisa el diff y las pruebas.
- Si se publica una credencial, revócala o rótala antes de limpiar el historial. Borrarla del último commit deja accesibles las revisiones anteriores.

## Comprobación local

Antes de enviar cambios, revisa el diff preparado y ejecuta Gitleaks con salida censurada. El flujo de GitHub Actions analiza el historial después del envío y no reemplaza la revisión local.

```sh
git diff --cached --check
gitleaks git --pre-commit --staged --redact=100 --no-color --ignore-gitleaks-allow .
```

La revisión de lo preparado no detecta secretos en archivos con el atributo `-diff`. La revisión del historial sí los cubre: ejecútala después del commit y antes de enviarlo.

```sh
bash .github/scripts/scan-secrets.sh "$(command -v gitleaks)" .
```

El script rechaza un `.gitleaksignore` en la raíz, no aplica `.gitleaks.toml` ni los comentarios `gitleaks:allow`, y falla si Git o Gitleaks no completan la revisión. Para comprobarlo con repos temporales, ejecuta `bash .github/scripts/test-scan-secrets.sh "$(command -v gitleaks)"`.

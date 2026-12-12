# timer-travel

Plugin multi-entorno de snapshots automáticos y rebobinado instantáneo para asistentes de programación con IA. Captura el estado de tus archivos antes de cada acción modificadora y te permite volver atrás en segundos sin ensuciar tu historial de Git ni ejecutar comandos complejos.

## Compatibilidad

| Entorno | Captura automática pre-acción | Interfaz / Comandos | Cómo se instala |
| --- | --- | --- | --- |
| **OpenCode v2** | Hooks nativos (`prompt` + `tool.execute.before`) | TUI nativa (`/timer-travel`, `/tt`, `Alt+T`, `Alt+U`, `/tt-config`) | `timer-travel install opencode` o `opencode plugin add` |
| **Claude Code** | Hooks `UserPromptSubmit` + `PreToolUse` | `/timer-travel` + MCP `timer_travel_*` + plugin nativo (`.claude-plugin/`) | `timer-travel install claude-code` o `--plugin-dir` |
| **OpenAI Codex CLI** | Hooks `UserPromptSubmit` + `PreToolUse` (`hooks.json`) | MCP `timer_travel_*` (`config.toml`) + Skill `timer-travel` | `timer-travel install codex` |
| **Gemini CLI** | Hooks `BeforeAgent` + `BeforeTool` | MCP `timer_travel_*` (`settings.json`) | `timer-travel install gemini` |
| **Cursor** | Hooks `beforeSubmitPrompt` + `beforeShellExecution` | MCP `timer_travel_*` (`mcp.json`) | `timer-travel install cursor` |
| **Cualquier otro cliente MCP / editor** | `timer-travel watch` (modo vigilancia opcional) | Servidor MCP (`timer-travel mcp`) + CLI interactivo (`timer-travel`) | `timer-travel mcp` / `npx timer-travel` |

Todos los entornos comparten exactamente el mismo motor de snapshots y el mismo almacén por proyecto, así que puedes cambiar de herramienta sin perder tu historial de snapshots.

## Qué hace

- **Captura automática antes de cada acción**: guarda un snapshot antes de que se ejecuten herramientas que modifican archivos o corren comandos (`edit`, `write`, `patch`, `bash`, `shell`, etc.) y antes de procesar cada prompt.
- **Cero contaminación en Git**: los snapshots se almacenan fuera del repositorio (por defecto en `~/.timer-travel/projects/<proyecto>`), con deduplicación por contenido SHA-256 y compresión gzip. `.git` y `git status` permanecen intactos.
- **Timeline interactivo**: muestra la versión actual en vivo (`● VERSIÓN ACTUAL`), el historial numerado de snapshots con hora, motivo y resumen de archivos cambiados (`+`, `~`, `-`), vista previa de diffs y rebobinado con confirmación.
- **Rebobinado seguro y bidireccional**: antes de viajar a una versión anterior, guarda automáticamente un respaldo de tu estado actual para que puedas volver hacia adelante si cambias de opinión.
- **Límite de snapshots configurable**: define cuántos snapshots conservar (desde 2 hasta 500, con perfiles de 5, 20, 50 o 100) según tu memoria y espacio en disco. Al superar el límite, rota los más antiguos y limpia blobs huérfanos automáticamente.

## Instalación rápida (recomendado)

Compila el paquete (o instálalo globalmente con `npm install -g timer-travel` cuando esté publicado) y ejecuta el instalador automático:

```bash
npm install
npm run build

# Asistente interactivo: detecta automáticamente qué entornos tienes instalados
node dist/cli/index.js install

# O instala directamente en el entorno que prefieras
node dist/cli/index.js install opencode
node dist/cli/index.js install claude-code
node dist/cli/index.js install codex
node dist/cli/index.js install gemini
node dist/cli/index.js install cursor
node dist/cli/index.js install all
```

Añade `--project` si prefieres instalar la configuración solo dentro del repositorio actual en lugar de hacerlo de forma global. Para desinstalar limpiamente sin tocar el resto de tu configuración:

```bash
node dist/cli/index.js uninstall codex
```

## Uso por entorno

### OpenCode v2

Al iniciar OpenCode con el plugin activo, aparecen comandos instantáneos en `/`, en la paleta (`Ctrl+P`) y en atajos de teclado:

| Comando | Alias | Atajo | Acción |
| --- | --- | --- | --- |
| `/tt` | `/timer-travel`, `/rewind`, `/snapshots` | `Alt+T` | Abre el **Timeline interactivo** con la versión actual y los snapshots |
| `/snapshot [nota]` | `/timer-save`, `/checkpoint` | | Crea un checkpoint manual del estado actual |
| `/timer-undo` | `/tt-undo`, `/undo-snapshot` | `Alt+U` | Rebobina rápidamente al snapshot anterior (con confirmación) |
| `/timer-config` | `/tt-config`, `/tt-settings` | | Abre el asistente interactivo de configuración |

Dentro del Timeline (`/timer-travel`): `Enter` abre opciones del snapshot, `Ctrl+D` muestra el diff contra el estado actual, `Ctrl+N` crea un snapshot manual, `Ctrl+G` abre la configuración y `Ctrl+X` elimina el snapshot seleccionado.

Si prefieres configurar OpenCode manualmente en local, registra la ruta del plugin tanto en `~/.config/opencode/opencode.json` (servidor) como en `~/.config/opencode/cli.json` (TUI). Al instalarlo con `opencode plugin add` o `timer-travel install opencode`, esto queda configurado automáticamente.

### Claude Code

Tienes dos opciones equivalentes:
- Ejecutar `timer-travel install claude-code` (configura hooks en `~/.claude/settings.json`, el servidor MCP y el comando `/timer-travel`).
- O cargarlo directamente como plugin nativo de Claude Code usando la raíz del repositorio (contiene `.claude-plugin/plugin.json`, `hooks/hooks.json`, `.mcp.json` y `skills/timer-travel/SKILL.md`):

```bash
claude --plugin-dir /ruta/absoluta/a/timer-travel
```

### OpenAI Codex CLI

Ejecuta `timer-travel install codex`. El instalador añade de forma segura:
- Hooks `UserPromptSubmit` y `PreToolUse` en `~/.codex/hooks.json`.
- El bloque `[mcp_servers.timer-travel]` en `~/.codex/config.toml` (sin alterar tu configuración existente).
- La skill `timer-travel` en `~/.codex/skills/timer-travel/SKILL.md`.

### Gemini CLI y Cursor

Ejecuta `timer-travel install gemini` o `timer-travel install cursor` para registrar los hooks automáticos y el servidor MCP `timer-travel` con las 8 herramientas (`timer_travel_list`, `timer_travel_snapshot`, `timer_travel_diff`, `timer_travel_restore`, `timer_travel_undo`, `timer_travel_config`, `timer_travel_delete`, `timer_travel_clear`).

### CLI independiente y modo Watch

También puedes operar `timer-travel` desde cualquier terminal sin depender de ningún agente:

```bash
# Menú interactivo en el directorio actual
timer-travel

# Subcomandos rápidos
timer-travel list
timer-travel save "antes del refactor"
timer-travel diff #2
timer-travel rewind #2
timer-travel undo
timer-travel config --max 30
timer-travel watch --interval 5000
```

## Configuración

Puedes ajustar la configuración en vivo (desde `/tt-config`, la herramienta MCP `timer_travel_config` o `timer-travel config --max N`) o en `options` dentro de `opencode.json`:

| Opción | Por defecto | Descripción |
| --- | --- | --- |
| `maxSnapshots` | `20` | Cantidad máxima de snapshots guardados por proyecto (rango `2` a `500`) |
| `autoCapture` | `true` | Captura automática antes de herramientas que modifican el workspace |
| `captureBeforePrompt` | `true` | Captura un snapshot previo antes de cada prompt enviado al agente |
| `saveBeforeRewind` | `true` | Guarda un respaldo automático del estado actual antes de rebobinar |
| `maxFileSizeMB` | `10` | Omite archivos individuales mayores a este tamaño |
| `respectGitignore` | `true` | Respeta `.gitignore` además de directorios pesados (`node_modules`, `dist`, `.git`, etc.) |
| `ignore` | `[]` | Lista adicional de patrones a excluir (por ejemplo `["*.log", "tmp/"]`) |

## Arquitectura

```text
timer-travel/
├── .claude-plugin/plugin.json         # Manifiesto nativo de plugin para Claude Code
├── .mcp.json                          # Configuración MCP empaquetada
├── hooks/hooks.json                   # Hooks nativos PreToolUse + UserPromptSubmit
├── skills/timer-travel/SKILL.md       # Skill interactiva universal
└── src/
    ├── core/                          # Motor único agnóstico al entorno (cero deps externas)
    │   ├── config.ts                  # Configuración persistente y perfiles
    │   ├── diff.ts                    # Comparador de árboles y diff LCS por hunks
    │   ├── engine.ts                  # SnapshotEngine (captura, rebobinado seguro, GC)
    │   ├── format.ts                  # Formateadores de tiempo, tamaños y badges
    │   ├── lock.ts                    # Bloqueo atómico entre procesos con recuperación de stale locks
    │   ├── object-store.ts            # Almacén deduplicado SHA-256 + gzip
    │   ├── scanner.ts                 # Escáner rápido con caché stat y soporte de .gitignore
    │   ├── tools.ts                   # Clasificador universal de herramientas modificadoras
    │   └── types.ts                   # Tipos públicos
    ├── adapters/
    │   ├── opencode/                  # Adaptador nativo OpenCode v2 (server + TUI + RPC)
    │   ├── hooks/runner.ts            # Ejecutor universal de hooks (Claude Code, Codex, Gemini, Cursor)
    │   ├── mcp/server.ts              # Servidor MCP universal por stdio (cero deps externas)
    │   └── installer/index.ts         # Instalador y desinstalador automático multi-entorno
    └── cli/index.ts                   # CLI interactivo, watch, install, mcp y hook
```

## Desarrollo y pruebas

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Licencia

[MIT](./LICENSE)

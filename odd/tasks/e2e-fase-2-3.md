# E2E real del shell Tauri — Fases 2 y 3

Corrida manual con ventana Tauri real (XWayland/Hyprland), `conduitd` compilado del repo y ambos plugins compilados, todo aislado en `/tmp/conduit-e2e` (`HOME`, `XDG_CONFIG_HOME`, `CONDUITD_PATH`, `CONDUIT_PLUGIN_DIR`). Datos semilla por SQLite: 3 contactos/canales, 3 conversaciones (una archivada, una fijada), 5 mensajes.

## Flujos ejecutados y resultado
- **Arranque**: `conduit-shell` abre ventana (`class=Conduit-shell`), lanza `conduitd` sidecar (estado "conduitd Sidecar (PID …) OK") y carga los dos plugins: Telegram `vdev v0.1.6 Compatible Habilitado`, WhatsApp `vdev v0.1.5 Compatible Habilitado`.
- **Sidebar Fase 2/3**: conversaciones con badge Fijado, no leídos y Archivado oculto en filtro Todos; filtro rápido **No leídos** filtra a sólo Equipo Producto.
- **Búsqueda global FTS5**: `Ctrl+K` enfoca el buscador; "Fase 4" devuelve 1 mensaje ("Revisemos el roadmap de la Fase 4"); click abre la conversación.
- **Búsqueda dentro del chat**: `Ctrl+F` abre la barra; escribir "roadmap" mantiene el foco, contador `1/1` y resalta la burbuja. **Hallazgo corregido**: re-renderizar la barra en cada tecla destruía el input y perdía el foco (sólo entraba la primera letra); ahora sólo se actualiza `#in-chat-search-counter`.
- **Menú contextual de chat**: el click derecho nativo de WebKitGTK muestra su propio menú en XWayland; se agregó botón visible `⋯` por fila además de `contextmenu`. Abre Archivar / Fijar / Silenciar 8h / 1 semana / siempre / Marcar no leído / Vaciar / Eliminar / Cancelar. "Silenciar siempre" persistió `muted_until=-1` en SQLite y mostró 🔕 en la fila.
- **Ajustes**: pantalla renderizada; toggles Tray/Inicio minimizado/GPU presentes. **Hallazgo corregido**: los `<select>` nativos de WebKitGTK ignoraban el tema oscuro (texto invisible sobre blanco); `select.form-input` ahora fija `appearance:none` y colores del tema. Guardar Cambios persistió `start_minimized=true` en `app_settings` y el shell Tauri escribió `shell-settings.json` (minimize_to_tray, show_unread_badge, hardware_acceleration, language, timezone, start_minimized).
- **Bandeja**: cerrar la ventana con `minimize_to_tray=true` oculta la ventana y mantiene vivos app y daemon.
- **Badge de no leídos**: el título de ventana pasó a `Conduit (1)` con 1 no leído y volvió a `Conduit` al leerlo.
- **Acerca de**: GUI v0.2.0, core vdev, SDK Protocol v1, plugins oficiales listados.

## Limitaciones
- No se completó login real con proveedores (WhatsApp QR / Telegram teléfono): requiere cuenta y dispositivo reales. Los plugins sí arrancan, negocian handshake y aparecen habilitados.
- Right-click nativo de WebKitGTK no suprime el menú del navegador en XWayland; cubierto con el botón `⋯`.

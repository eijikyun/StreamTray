# Arquitectura Modular — StreamTray

StreamTray está diseñado con separación estricta por módulos para que **cualquier pieza pueda actualizarse, probarse o reemplazarse** (almacenamiento, autenticación, pagos, reglas de planes o interfaz) sin tocar el resto del sistema.

> Antes de tocar acceso a salas, sesiones, subidas o cabeceras, lee **[SEGURIDAD.md](SEGURIDAD.md)**: reglas, defensas y errores que ya cometimos.

---

## 1. Mapa de módulos

```text
StreamTray/
├── src/
│   ├── index.ts                 # Entrada del Worker: redirección a https, /ws, rutas y páginas
│   ├── types.ts                 # Contratos y tipos compartidos
│   ├── room.ts                  # Una sala en tiempo real (Durable Object + WebSockets)
│   ├── account-registry.ts      # Cuentas, sesiones, salas de cada cuenta y suscripciones (Durable Object)
│   ├── config/
│   │   └── plans.ts             # Fuente única de los límites (none / free / trial / pro / founder)
│   ├── security/
│   │   ├── validation.ts        # MIME, limpieza de textos, tokens y cabeceras
│   │   ├── session.ts           # Cookie de sesión firmada y revocable
│   │   ├── gif-links.ts         # GIF por enlace (Tenor, Giphy, Imgur)
│   │   └── youtube.ts           # Vídeos de YouTube por enlace
│   ├── storage/
│   │   └── media-store.ts       # Adaptador de archivos (SQLite de la sala <-> Cloudflare R2)
│   └── routes/
│       ├── api.ts               # /api/rooms, /api/media, /api/gif-resolve, /api/chat/youtube
│       ├── auth.ts              # /api/auth: Google OAuth, sesión, perfil y prueba
│       └── billing.ts           # /api/billing: configuración, checkout y webhook de Paddle
├── public/
│   ├── _headers                 # CSP y cabeceras de los assets
│   ├── styles.css               # Sistema de diseño (temas claro y oscuro)
│   ├── shared.js                # Cliente WebSocket, compresor de medios y tablero interactivo
│   ├── js/                      # Un archivo por página, más chat-widget.js y theme-init.js
│   ├── index.html               # Inicio y planes
│   ├── dashboard.html           # Salas de la cuenta y suscripción
│   ├── studio.html              # Panel de control del streamer (2.º monitor / panel de OBS)
│   ├── mod.html                 # Panel de moderadores
│   ├── overlay.html             # Lienzo transparente 1920x1080 para OBS
│   └── privacidad, terminos y reembolsos (.html)
├── test/                        # Pruebas automáticas (npm test)
├── migrations/                  # Esquema D1 del primer diseño. No se usa: los datos están en los Durable Objects
└── docs/
    ├── ARCHITECTURE.md          # Este documento
    ├── BRAND_GUIDELINES.md      # Marca, colores y tono
    ├── FACTURACION.md           # Cobro del plan Pro con Paddle
    └── SEGURIDAD.md             # Permisos, defensas y errores ya cometidos
```

---

## 2. Flujo de datos en tiempo real

```mermaid
flowchart LR
  Mod["Mod (/mod)"] -->|"1. POST /upload (HTTP)"| API["src/routes/api.ts"]
  API -->|"2. Valida MIME y peso"| SEC["src/security/validation.ts"]
  API -->|"3. Guarda binario"| STORE["src/storage/media-store.ts"]
  STORE -->|"Modo gratis"| SQL["Durable Object SQLite"]
  STORE -->|"Modo escala"| R2["Cloudflare R2"]
  API -->|"4. Notifica metadata"| ROOM["StreamRoom (Durable Object)"]
  ROOM <-->|"5. WebSockets (<50ms)"| Studio["Streamer (/studio)"]
  ROOM -->|"6. Coordenadas x,y,z"| OBS["OBS (/overlay)"]
  OBS -->|"7. GET /api/media/* (cache)"| STORE
```

---

## 3. Cómo actualizar cada componente sin romper nada

### A. Cambiar almacenamiento (SQLite gratis → Cloudflare R2)
- Todo el acceso a binarios vive en `src/storage/media-store.ts`.
- Cuando `env.MEDIA_BUCKET` no existe, usa automáticamente la tabla `media_blobs` del Durable Object (y `media_chunks`, en trozos de 1 MB). El tope es el del plan, con un máximo de 200 MB por sala; al llenarse borra lo más antiguo.
- Cuando añades `[[r2_buckets]]` en `wrangler.toml`, `saveMediaObject` y `serveMediaObject` cambian automáticamente a R2 con soporte HTTP `Range` para videos. **Cero cambios en rutas ni en frontend.**

### B. Ajustar límites de planes o precios
- Edita únicamente `src/config/plans.ts` (`PLAN_LIMITS`).
- Todas las validaciones de peso, número de salas, mods simultáneos y retención leen de ahí.

### C. Login con Google
- `src/routes/auth.ts` hace el OAuth (PKCE y `state`) y `src/security/session.ts` firma la cookie. Las cuentas y las sesiones se guardan en el SQLite de `AccountRegistry`.
- Secretos: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` y `SESSION_SECRET` (mínimo 16 caracteres).
- `/overlay` usa su token secreto, porque OBS no comparte las cookies del navegador.

### D. Pagos (Billing)
- `src/routes/billing.ts` (`/api/billing/config`, `/api/billing/checkout` y `/api/billing/webhook`).
- El webhook actualiza `users.plan` en el `AccountRegistry` (`none` | `free` | `pro`), y el resto de módulos respeta automáticamente los nuevos límites.
- **Estado actual, pendientes y lista de comprobación antes de cobrar: [`FACTURACION.md`](./FACTURACION.md).**

### E. Acceso a las salas y límites del plan
- **Studio (admin):** en salas con dueño, solo entra la sesión de Google del dueño (`ownerUserId`). El `adminToken` solo no basta y ya no va en la URL. El Worker pasa el usuario de la sesión a la sala con la cabecera interna `X-Session-Uid`, que borra si llega del cliente.
- **Panel de OBS:** OBS no comparte la sesión del navegador, así que hay un enlace aparte (`dockToken`, en `#dock=` para que no llegue a servidores ni logs). Se puede rotar, y rotarlo desconecta a quien lo use. Quien entra por ese enlace no puede rotar enlaces ni borrar la sala.
- **Eliminar una sala** la destruye de verdad (`/destroy`: tokens, estado, archivos en SQLite y R2). Las salas «eliminadas» antes de este cambio se bloquean solas al comprobar que ya no están en el registro.
- **Límites del plan aplicados en el servidor** (`src/room.ts`, según el plan del dueño, en caché 60 s): `allowModsLive`, `maxConcurrentMods`, `maxRoomStorageBytes` (FIFO, también con R2) y `mediaRetentionHours` (alarma que borra archivos caducados).

### F. Cuentas fundador y VIP
- Se configuran **solo** con secretos de Cloudflare, nunca en el código (el repo es público):
  `npx wrangler secret put FOUNDER_EMAILS` y `npx wrangler secret put VIP_EMAILS` (correos separados por comas).

### G. Versión del overlay de OBS
- OBS guarda en caché la página del overlay y puede seguir con una copia vieja que no sabe pintar lo nuevo (por ejemplo, los dibujos).
- El overlay se conecta con `v=N` y la sala lo compara con `OVERLAY_VERSION` (`src/room.ts`). Si es menor, el estudio muestra «OBS desactualizado» y explica cómo actualizar la caché.
- Historial: 2 = dibujos, 3 = vídeos de YouTube, 4 = espejo, 5 = chat en vivo, 6 = widgets de código, 7 = reproductor de YouTube limpio.
- **Cada vez que el overlay aprenda a pintar algo nuevo, sube `OVERLAY_VERSION` en `src/room.ts` y `extraParams.v` en `public/js/overlay.js`.**

### H. Actualizar diseño visual
- Todos los tokens de color, tipografía y espaciado viven en las variables `:root` de `public/styles.css`.
- La lógica de arrastre, escalado y rotación está encapsulada en la clase `InteractiveStage` dentro de `public/shared.js`, compartida entre `/studio` y `/mod`.

### I. Pruebas automáticas
- `npm test` ejecuta el Worker real en local, con un Google simulado y webhooks firmados con un secreto de prueba. No toca producción ni sale a internet.
- `test/login.test.mjs`, `test/mods.test.mjs`, `test/pagos.test.mjs`, `test/reembolsos.test.mjs` y `test/seguridad.test.mjs`; las utilidades están en `test/helpers.mjs`.
- Al arreglar un error, escribe primero una prueba que falle. Ejecuta `npm test` y `npm run typecheck` antes de desplegar.

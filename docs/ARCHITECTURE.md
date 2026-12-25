# Arquitectura de StreamTray

StreamTray es una web en tiempo real para que un streamer y sus moderadores preparen imágenes, GIF, vídeos, audios, textos y dibujos, y los muestren sobre una fuente transparente en **OBS Studio**.

Todo corre en **un solo Worker de Cloudflare** (`src/index.ts`), que entrega las páginas y la API. El código está separado por módulos. En la carpeta y en partes del código aún aparece el nombre anterior, *StreamStage*.

> Antes de tocar acceso a salas, sesiones, subidas o cabeceras, lee **[SEGURIDAD.md](SEGURIDAD.md)**.

---

## 1. Piezas y cómo se comunican

```mermaid
flowchart LR
  subgraph nav["Navegadores"]
    PANEL["Inicio y panel<br/>(/ y /dashboard)"]
    MOD["Moderador<br/>(/mod)"]
    STUDIO["Streamer<br/>(/studio)"]
    OBS["OBS<br/>(/overlay)"]
  end

  subgraph cf["Cloudflare"]
    WORKER["Worker<br/>src/index.ts"]
    AUTH["routes/auth.ts"]
    BILL["routes/billing.ts"]
    API["routes/api.ts"]
    ROOM["StreamRoom<br/>(una por sala)<br/>estado, bandeja y archivos"]
    REG["AccountRegistry<br/>cuentas, sesiones,<br/>salas y suscripciones"]
    R2["R2 (opcional,<br/>no configurado)"]
  end

  subgraph ext["Servicios externos"]
    GOOGLE["Google OAuth"]
    PADDLE["Paddle"]
    LINKS["YouTube, Tenor,<br/>Giphy, Imgur"]
    TWITCH["Chat de Twitch"]
  end

  PANEL -->|HTTPS| WORKER
  MOD -->|"HTTPS y WebSocket"| WORKER
  STUDIO -->|"HTTPS y WebSocket"| WORKER
  OBS -->|"WebSocket y archivos"| WORKER

  WORKER --> AUTH
  WORKER --> BILL
  WORKER --> API
  WORKER -->|"/ws/sala"| ROOM

  AUTH --> REG
  AUTH <--> GOOGLE
  BILL --> REG
  PADDLE -->|"webhook firmado"| BILL
  BILL -->|"cancelar tras reembolso"| PADDLE
  PANEL -->|"ventana de pago"| PADDLE
  API --> ROOM
  API --> REG
  ROOM <--> REG
  API -.-> R2
  API --> LINKS

  STUDIO -.->|"vista previa WebRTC (P2P)"| MOD
  OBS --> LINKS
  MOD --> TWITCH
  STUDIO --> TWITCH
  OBS --> TWITCH
```

- **`StreamRoom`** (`src/room.ts`) es un Durable Object: hay uno por sala. Guarda el tablero, la bandeja, la cola de aprobación, los mods y los archivos, y avisa a todos los conectados por WebSocket.
- **`AccountRegistry`** (`src/account-registry.ts`) es otro Durable Object, uno solo para toda la web, con su base SQLite.
- **La vista previa** va directa del estudio al moderador (WebRTC, con el servidor STUN de Google). La sala solo pasa los mensajes para conectarlos.

---

## 2. Recorrido principal: de un mod a la pantalla de OBS

```mermaid
sequenceDiagram
  participant M as Mod (/mod)
  participant A as routes/api.ts
  participant S as StreamRoom
  participant E as Streamer (/studio)
  participant O as OBS (/overlay)

  M->>A: POST /api/rooms/sala/upload
  A->>S: /verify (quién es)
  A->>A: tipo, tamaño del plan y primeros bytes
  A->>S: guarda el archivo (media-store.ts)
  A->>S: /tray (añadir el elemento)
  alt Necesita aprobación
    S-->>E: queue:added
    E->>S: queue:approve
    S-->>E: tray:added
    S-->>M: tray:added y queue:resolved
    S-->>O: stage:added (si se pone en el tablero)
  else Entra directo
    S-->>E: tray:added
    S-->>M: tray:added
  end
  E->>S: stage:spawn o stage:update
  S-->>O: stage:added o stage:updated
  O->>A: GET /api/media/... (pide el archivo)
  A-->>O: archivo
```

1. **Entrar a la sala.** El mod inicia sesión con Google, su correo debe estar en la lista de la sala y necesita el enlace o el código de mod.
2. **Comprobaciones.** El servidor revisa permiso, tipo, contenido real del archivo, tamaño del plan y límites por minuto. Antes de subir, el navegador ya comprime imágenes y vídeos grandes (`public/shared.js`).
3. **Aprobación.** Según su nivel: el mod básico pasa todo por la cola; el medio, solo los GIF e imágenes animadas (no puede subir vídeo, audio ni YouTube); el experto entra directo.
4. **Tablero.** El elemento queda en la bandeja. Al ponerlo en el tablero, lo que está en el centro blanco se ve en OBS y el margen gris queda fuera de cámara (lo recién aprobado aparece en ese margen). La posición viaja como porcentajes `x`, `y` y capa `zIndex`. Los mods medio y experto solo pueden mover si el streamer activa «Mods en vivo» y su plan lo incluye.
5. **Overlay.** OBS entra con su token (`?token=`), solo lee y nunca recibe la bandeja.

Los **textos** (`/text`), **GIF por enlace** (`/gif`) y **vídeos de YouTube** (`/youtube`) siguen el mismo camino desde `/tray`, sin subir archivo. Los **dibujos** y textos escritos en el tablero van directos por WebSocket (`stage:draw`, `stage:text`).

---

## 3. Carpetas importantes

```text
StreamStage/
├── src/
│   ├── index.ts               # Entrada: https, /ws, rutas, páginas y cabeceras
│   ├── types.ts               # Tipos compartidos y variables del entorno
│   ├── room.ts                # La sala en tiempo real
│   ├── account-registry.ts    # Cuentas, sesiones, salas y suscripciones
│   ├── config/plans.ts        # Límites de cada plan (none, free, trial, pro, founder)
│   ├── security/              # validation.ts, session.ts, gif-links.ts, youtube.ts
│   ├── storage/media-store.ts # Guarda y sirve archivos (SQLite o R2)
│   └── routes/                # api.ts, auth.ts, billing.ts
├── public/                    # La web: se publica tal cual, sin compilar
│   ├── *.html                 # index, dashboard, studio, mod, overlay y páginas legales
│   ├── js/                    # Código de cada página, chat-widget.js y theme-init.js
│   ├── shared.js              # WebSocket, compresión de archivos y tablero (InteractiveStage)
│   ├── styles.css             # Diseño (temas claro y oscuro)
│   └── _headers               # Cabeceras y CSP de los archivos estáticos
├── test/                      # Pruebas automáticas
├── migrations/                # Esquema D1 antiguo. No se usa
└── docs/                      # Arquitectura, marca, facturación y seguridad
```

Rutas de `src/routes/`:

| Archivo | Rutas |
|---|---|
| `api.ts` | `/api/rooms` (crear, borrar, permisos, subir, texto, GIF, YouTube, rotar enlaces), `/api/media/*`, `/api/gif-resolve`, `/api/chat/youtube` |
| `auth.ts` | `/api/auth/*`: Google, sesión, perfil y prueba de 7 días |
| `billing.ts` | `/api/billing/config`, `/checkout` (solo redirige al panel) y `/webhook` |

---

## 4. Servicios externos

| Servicio | Para qué |
|---|---|
| Cloudflare Workers y Durable Objects | Servidor, tiempo real y datos |
| Cloudflare R2 | Opcional para archivos. Hoy no está en `wrangler.toml` |
| Google OAuth | Inicio de sesión |
| Google STUN | Conectar la vista previa WebRTC |
| Paddle | Cobro del plan Pro ([FACTURACION.md](FACTURACION.md)) |
| YouTube | Reproductor, miniaturas, título del vídeo y chat en vivo |
| Tenor, Giphy, Imgur | GIF por enlace |
| Twitch | Chat en vivo: el navegador se conecta directo |
| Google Fonts | Tipografía |

La CSP también permite la analítica de Cloudflare (`cloudflareinsights.com`). En los archivos no hay ningún script que la cargue, así que desde el repositorio no se puede saber si está activa.

---

## 5. Ejecutar, probar y publicar

```bash
npm install
npm run dev        # wrangler dev en http://localhost:8787
npm run typecheck  # revisa los tipos
npm test           # pruebas automáticas
npm run deploy     # publica con wrangler
```

- **En local**, los secretos van en `.dev.vars` (ignorado por git). Sin las claves de Google no hay inicio de sesión, pero se pueden crear salas de prueba.
- **Las pruebas** ejecutan el Worker con Miniflare, con Google y Paddle simulados. No tocan producción. Están en `test/` (`login`, `mods`, `pagos`, `reembolsos`, `seguridad`; utilidades en `helpers.mjs`). Al arreglar un error, escribe primero una prueba que falle.
- **Publicar** es manual. El repositorio no tiene archivos de publicación automática; si hay una configurada en el panel de Cloudflare, no se puede comprobar desde aquí. La dirección es `app.streamtray.workers.dev`.

### Secretos (`npx wrangler secret put NOMBRE`)

| Secreto | Uso |
|---|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Inicio de sesión |
| `SESSION_SECRET` | Firmar la cookie (mínimo 16 caracteres) |
| `FOUNDER_EMAILS`, `VIP_EMAILS` | Cuentas fundador y VIP, separadas por comas. Nunca en el código |
| `PADDLE_*` | Cobros (lista completa en [FACTURACION.md](FACTURACION.md)) |

---

## 6. Cómo cambiar cada parte

### Almacenamiento (SQLite → R2)
- Hoy los archivos se guardan dentro de cada sala: tabla `media_blobs` y trozos de 1 MB en `media_chunks`. El tope es el del plan, con un máximo de 200 MB por sala; al llenarse borra lo más antiguo.
- Al añadir en `wrangler.toml` un `[[r2_buckets]]` con `binding = "MEDIA_BUCKET"`, `media-store.ts` pasa a usar R2. No hay que cambiar rutas ni páginas. Los archivos ya guardados en SQLite dejarían de servirse, porque no se copian solos.

### Planes y precios
- Los límites están en `src/config/plans.ts` (`PLAN_LIMITS`) y los aplica el servidor. La sala usa el plan del dueño y lo guarda en caché 60 s.
- El precio que se cobra lo define Paddle (`PADDLE_PRICE_MONTHLY`, `PADDLE_PRICE_YEARLY`); si cambia, revisa también los textos de las páginas.
- `FREE_PLAN_OPEN = false`: las cuentas nuevas pueden ser mods, pero no crear salas.

### Acceso a las salas
- **Streamer:** en salas con dueño, solo su sesión de Google. El Worker pasa el usuario a la sala con la cabecera interna `X-Session-Uid`, y la borra si llega del cliente.
- **Panel de OBS:** enlace aparte (`#dock=`), que se puede rotar. No permite gestionar mods, rotar enlaces ni borrar la sala.
- **Borrar una sala** elimina sus tokens, estado y archivos.

### Versión del overlay
OBS puede quedarse con una copia vieja de la página. El overlay se conecta con `v=N` y la sala lo compara con `OVERLAY_VERSION`; si es menor, el estudio avisa «OBS desactualizado».

Cuando el overlay aprenda a pintar algo nuevo, sube el número en **tres sitios**:
1. `OVERLAY_VERSION` en `src/room.ts`
2. `extraParams.v` en `public/js/overlay.js`
3. `/js/overlay.js?v=N` en `public/overlay.html`

Historial: 2 = dibujos, 3 = YouTube, 4 = espejo, 5 = chat en vivo, 6 = widgets de código, 7 = reproductor de YouTube limpio.

### Diseño
Los colores y medidas están en las variables `:root` de `public/styles.css` ([BRAND_GUIDELINES.md](BRAND_GUIDELINES.md)). El arrastre, tamaño y giro están en `InteractiveStage` (`public/shared.js`), compartido por `/studio` y `/mod`.

### Cabeceras (CSP)
Están en dos sitios y hay que cambiar los dos: `pageCsp()` en `src/index.ts` y `public/_headers`.

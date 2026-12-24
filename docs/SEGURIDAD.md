# Seguridad de StreamTray

Qué protege a StreamTray, dónde está cada defensa en el código y qué errores ya cometimos para no repetirlos. Léelo antes de tocar el acceso a salas, las sesiones, las subidas o las cabeceras.

El repositorio es **público**: aquí no van secretos, correos ni detalles de fallos sin arreglar que sirvan para atacar.

---

## 1. Reglas que no se rompen

1. **Ningún secreto ni correo en el código.** Las claves y los correos de fundador y VIP van en secretos de Cloudflare (`npx wrangler secret put NOMBRE`). Si alguno llega a GitHub, hay que rotarlo: aunque se borre del código, sigue en el historial.
2. **El servidor decide; el navegador solo muestra.** Los permisos, los límites del plan y los niveles de mod se comprueban en `src/room.ts` y `src/routes/api.ts`. Ocultar un botón no protege nada.
3. **Un token en la URL es un token filtrado.** Las URL acaban en el historial, en los logs y en las cabeceras `Referer`. Los enlaces con poder van en el `#fragmento`, que el navegador no envía al servidor. La única excepción es el overlay de OBS (`?token=`), que solo puede leer.
4. **Toda entrada del usuario se limpia en el servidor** con las funciones de `src/security/validation.ts`, aunque el cliente ya la haya validado.
5. **Nada de HTML con datos del usuario.** En el cliente se usa `textContent`, nunca `innerHTML` con texto que venga de un usuario. La CSP lo respalda, pero no lo sustituye.
6. **Cada página nueva va con su JS en `public/js/`**, sin `<script>` en línea: la CSP lo bloquearía.
7. **Ningún cambio de acceso sale sin probarlo**, incluidas las salas creadas con versiones antiguas (ver 4.1).

---

## 2. Quién puede hacer qué

| Quién | Cómo entra | Qué puede hacer |
|---|---|---|
| Dueño de la sala | Su sesión de Google (`ownerUserId` de la sala) | Todo: mods, enlaces, ajustes, borrar la sala |
| Panel de OBS (dock) | Enlace `#dock=` (`dockToken`) | Manejar el tablero, la bandeja, la cola y los ajustes. **No** puede gestionar mods, rotar enlaces ni borrar la sala |
| Mod | Sesión de Google con su correo en la lista de mods de la sala, más el código o enlace de mod | Lo que permita su nivel (abajo) y el plan del dueño |
| Overlay de OBS | `?token=` (`overlayToken`) | Solo ver |
| Salas antiguas sin dueño | `adminToken` en `#` | Como el dueño. Existe solo por compatibilidad |

**Niveles de mod** (`modbeginner`, `modmedium`, `modexpert`), comprobados en la sala:
- **Mod básico:** todo lo que envía pasa por la cola de aprobación.
- **Mod medio:** textos e imágenes entran directos; los GIF y las imágenes animadas (WebP o PNG) pasan por la cola. No puede enviar vídeos, audios ni YouTube.
- **Mod experto:** todo entra directo. También configura el chat en pantalla y añade widgets de código.
- **Borrar de la bandeja:** cada mod borra solo lo suyo (`trayOwners`, que se guarda en la sala y nunca se envía a otros clientes); el experto borra cualquier cosa.
- **Mover cosas en el directo** exige que el dueño active «Mods en vivo» y que su plan lo incluya.

Cuando el dueño cambia el nivel de un mod, la sala se lo comunica al instante (`mod:level`) y aplica el nivel nuevo desde el siguiente envío. Al expulsarlo o rotar su enlace, la sala lo desconecta y deja de atender esa conexión.

---

## 3. Defensas y dónde están

### Sesiones e inicio de sesión (`src/security/session.ts`, `src/routes/auth.ts`)
- Google OAuth con PKCE y un `state` guardado en una cookie temporal.
- Solo se aceptan correos que Google marque como verificados (`email_verified`), porque los planes y la lista de mods se fían del correo.
- La cookie `ss_session` va firmada con HMAC (`SESSION_SECRET`) y lleva `HttpOnly`, `SameSite=Lax` y `Secure`.
- Cada sesión tiene un id en el registro (tabla `sessions`). **Cerrar sesión la borra**, así que una cookie copiada deja de valer. No se aceptan cookies sin id de sesión.
- Si Google falla o responde algo inesperado, el usuario vuelve al inicio con un aviso.
- `returnTo` solo admite rutas de la propia web (`safeReturnPath`).
- Una cookie mal codificada se ignora; no tumba la petición con un error 500.

### Usuario de la sesión dentro de la sala
- El Worker comprueba la sesión y pasa el id de usuario a la sala con la cabecera interna `X-Session-Uid` (`SESSION_UID_HEADER`).
- En el WebSocket, `src/index.ts` **borra esa cabecera si viene del cliente** antes de ponerla. En la API, `roomHeaders()` crea cabeceras nuevas y no copia las del cliente. Si añades una ruta que reenvía la petición a la sala, mantén esto: si no, cualquiera podría hacerse pasar por otro usuario.

### WebSocket (`src/index.ts`)
- Se rechazan las conexiones desde otro origen (`Origin` distinto), para que otra web no pueda usar la sesión del visitante.

### Salas (`src/room.ts`, `src/account-registry.ts`)
- El registro global es la fuente de verdad sobre quién es el dueño. Una sala sin dueño que el registro asigna a una cuenta lo adopta; una sala con dueño que ya no está en el registro se bloquea. El resultado se guarda (`registryState`).
- **Borrar una sala la destruye de verdad** (`/destroy`): tokens, estado, SQLite y archivos. Las salas borradas con código antiguo se bloquean y se purgan sus archivos.
- No se pueden listar ni adivinar salas: la API responde igual a «no existe» que a «no tienes acceso», y solo los mods de la lista ven el título. Tener el enlace de mod no basta: `/auth` no devuelve el título ni el dueño a mods y overlays.
- Los tokens se generan con `crypto.getRandomValues` y se comparan en tiempo constante (`constantTimeEqual`).
- Los enlaces de mod, dock y overlay se pueden rotar; al rotarlos se desconecta a quien usaba el anterior.
- **Para echar a alguien se usa `kick()`, nunca solo `ws.close()`:** borra los datos de la conexión antes de pedir el cierre, para que un cliente que lo ignore no pueda seguir enviando.
- El overlay solo recibe lo que está en el tablero, nunca la bandeja.

### Planes (`src/config/plans.ts`)
- La sala aplica en el servidor los límites del plan del dueño (en caché 60 s): mods en vivo, mods simultáneos, tamaño de archivo, espacio total y caducidad de archivos.
- Fundador y VIP salen solo de los secretos `FOUNDER_EMAILS` y `VIP_EMAILS`.
- Con `FREE_PLAN_OPEN = false`, las cuentas nuevas quedan «Sin plan»: pueden iniciar sesión y ser mods, pero no crear salas ni activar la prueba (ver `docs/FACTURACION.md` §5).

### Subidas de archivos (`src/routes/api.ts`, `src/storage/media-store.ts`)
- Solo se admiten los tipos de `ALLOWED_MIME`. Además se comprueban los primeros bytes del archivo (`verifyFileMagicBytes`), porque el tipo que manda el navegador se puede falsificar.
- El tamaño máximo es el del plan.
- **El permiso del mod se comprueba antes de guardar** (`canStoreMedia`): correo en la lista y nivel que admita ese tipo. Guardar expulsa los archivos más antiguos, así que comprobarlo después dejaba borrar los del streamer solo con el enlace de mod.
- Widgets de código: 20 por persona y minuto, y 60 elementos como máximo en la bandeja.
- Sin R2, los archivos se guardan en trozos de 1 MB dentro de la sala, porque SQLite no admite valores de más de 2 MB. Cada sala tiene un tope de 200 MB y se borra lo más antiguo primero.
- **Límites por minuto:** 20 archivos y 30 textos o GIF por persona, y 60 archivos por sala. Al pasarse se responde 429, no 500.
- Las claves de archivo se validan (`validateMediaKey`), así que no se puede leer un archivo de otra sala.

### Dibujar y escribir en el tablero (`stage:draw`, `stage:text` en `src/room.ts`)
- Solo quien puede editar el tablero: el dueño, el dock y los mods medio o experto con «Mods en vivo» activo.
- El servidor rehace el dibujo a partir de números: descarta el trazo si algún punto no es numérico, recorta las coordenadas al tablero y limita cada trazo a 400 puntos. El color tiene que ser `#rrggbb` y el grosor está acotado.
- Como máximo 90 trazos o textos por persona y minuto, y 60 dibujos a la vez en el directo.
- El texto pasa por `sanitizePlainText` y se pinta con `textContent`.
- **Deshacer un borrado** (`stage:restore`) solo devuelve elementos que la propia sala quitó en los últimos 15 minutos (máximo 40, en memoria). El cliente manda solo el id; nunca un elemento completo, que podría estar inventado.

### GIF por enlace (`src/security/gif-links.ts`)
- Solo se aceptan Tenor, Giphy e Imgur. Los dominios se comprueban con expresiones ancladas, para que `media.giphy.com.evil.example` no cuele.
- Se exige `https`, sin usuario, contraseña ni puerto, con un máximo de 600 caracteres y un archivo final `.gif` o `.webp`.
- Las páginas de Tenor las resuelve el servidor, con un tiempo máximo de 5 s, y comprueba que la redirección final siga en `tenor.com`. Así el servidor no puede usarse para pedir otras direcciones (SSRF).
- Resolver un enlace exige haber iniciado sesión.
- Al añadir el GIF a la bandeja, el servidor vuelve a validar la URL; no se fía de lo que resolvió el cliente.

### Vídeos de YouTube por enlace (`src/security/youtube.ts`)
- No se descarga ni se guarda nada: OBS reproduce el vídeo con el reproductor oficial de YouTube (`youtube-nocookie.com`) y la sala solo guarda el id del vídeo y si está en pausa.
- El servidor saca el id con una lista cerrada de dominios de YouTube, solo `https`, y exige un id de 11 caracteres `[A-Za-z0-9_-]`. Con eso se construye la URL; nunca se usa la URL que manda el usuario.
- Sigue las reglas de los vídeos subidos: plan Pro del streamer, Mod medio no puede, Mod básico va a la cola.
- Play, pausa y «volver a empezar» (`stage:media`) solo para quien puede editar el tablero.
- Cada vídeo de YouTube empieza al 5 % de volumen (para no asustar al directo) y se sube con la barra del propio vídeo en el tablero. El overlay reenvía volumen y play/pausa a los 0,8, 2 y 4 s de cargar, porque las órdenes que llegan antes de que el reproductor esté listo se pierden.
- En el tablero (estudio y mods) se ve el vídeo real, pero siempre silenciado (`mute=1` y orden `mute`) para que el sonido salga solo de OBS. El iframe lleva `pointer-events: none`: los clics van al elemento del tablero, nunca a YouTube.
- La CSP permite `frame-src https://www.youtube-nocookie.com` e `img-src https://i.ytimg.com` (miniaturas).
- El sitio manda `Referrer-Policy: no-referrer`, pero YouTube rechaza reproductores sin referrer (error 153). Por eso el iframe lleva `referrerpolicy="strict-origin-when-cross-origin"`, que solo envía el dominio y solo a YouTube.

### Cabeceras y CSP (`src/index.ts` → `pageCsp`, `public/_headers`)
- La CSP permite scripts solo del propio dominio, `object-src 'none'`, `base-uri 'none'` e imágenes solo de los dominios necesarios.
- **Está en dos sitios y hay que cambiar los dos:** las páginas de `run_worker_first` (`wrangler.toml`) pasan por el Worker y usan `pageCsp`; el resto de assets se sirve directo y usa `public/_headers`. Si añades una página, ponla en `run_worker_first`.
- El Worker redirige `http://` a `https://` (308), salvo en localhost o una IP.
- `securityHeaders()` añade `nosniff`, `X-Frame-Options` y las demás cabeceras a las respuestas de la API.

---

## 4. Errores que ya cometimos

### 4.1 Cambiar el acceso sin pensar en las salas antiguas
Al exigir la sesión del dueño, las salas creadas antes no tenían `ownerUserId` y **echaban a su propio dueño** del estudio.
**Lección:** todo cambio de acceso se prueba también con datos creados por la versión anterior. La migración tiene que adoptar el estado viejo (la sala toma el dueño del registro), no rechazarlo.

### 4.2 Poner la CSP solo en el Worker
En local funcionaba, pero en producción las páginas no pasan por el Worker y **la CSP no se aplicaba**.
**Lección:** las cabeceras de las páginas van también en `public/_headers`. Después de desplegar, compruébalas con `curl -sI https://app.streamtray.workers.dev/mod`.

### 4.3 Dar al enlace de OBS más poder del necesario
El enlace del dock podía añadir mods, incluido él mismo, y seguir dentro después de rotar el enlace.
**Lección:** cada credencial tiene solo el poder que necesita. Gestionar mods, rotar enlaces y borrar la sala exigen la sesión del dueño.

### 4.4 Fiarse de un correo sin verificar
**Lección:** si un permiso depende del correo, exige `email_verified`.

### 4.5 Sesiones imposibles de revocar
Las primeras cookies eran firmas sin estado: cerrar sesión no invalidaba una cookie robada.
**Lección:** toda sesión necesita un id en el servidor que se pueda borrar.

### 4.6 Correos de fundador en el código de un repo público
**Lección:** van en secretos. Al cambiarlos, `printf '%s' 'correo' | npx wrangler secret put VIP_EMAILS`, sin salto de línea al final, y revisando bien el correo: uno mal escrito deja a la persona sin su plan.

### 4.7 Errores 500 en lugar del código correcto
Pasarse del límite de subidas daba 500 y una cookie rara también.
**Lección:** los fallos previsibles devuelven su código (400, 401, 403, 413, 429). Un 500 esconde el motivo y despista al depurar.

### 4.8 «Borrar» sin borrar
Eliminar una sala la quitaba de la lista, pero la sala y sus archivos seguían vivos y sus enlaces funcionaban.
**Lección:** borrar significa destruir los datos y los tokens, no esconderlos.

### 4.9 Límites del plan comprobados solo en el navegador
**Lección:** todo límite se aplica en la sala. El cliente solo lo muestra.

### 4.10 Dar por hecho que `close()` desconecta
`close()` solo pide el cierre. La sala seguía atendiendo a quien no lo aceptaba.
**Lección:** quitar el acceso es cambiar el estado en el servidor; cerrar la conexión es un extra.

### 4.11 Comprobar el permiso después de actuar
El archivo se guardaba antes de mirar si el mod estaba autorizado.
**Lección:** primero el permiso, después cualquier efecto.

### 4.12 Una sola suscripción por cuenta
Cancelar la suscripción vieja quitaba Pro aunque la nueva siguiera pagada.
**Lección:** el estado se guarda por suscripción y el plan se calcula con todas.

---

## 5. Lista antes de cada cambio

- [ ] ¿Pasan `npm test` y `npm run typecheck`? Si arreglas un error, añade antes una prueba que falle.
- [ ] ¿Toca acceso o permisos? Prueba como dueño, como dock, con cada nivel de mod, sin sesión y con una sala creada por la versión anterior.
- [ ] ¿Nueva ruta que reenvía a la sala? No copies las cabeceras del cliente; usa `roomHeaders()`.
- [ ] ¿Entrada nueva del usuario? Límpiala en el servidor con `validation.ts` y ponle un límite de frecuencia si se puede repetir.
- [ ] ¿Un servicio externo nuevo recibe datos? Añádelo a `public/privacidad.html`.
- [ ] ¿Carga algo de otro dominio? Añádelo a la CSP **en los dos sitios** y solo para el tipo que haga falta (`img-src`, `media-src`…).
- [ ] ¿El servidor pide una URL que manda el usuario? Lista cerrada de dominios, solo `https`, tiempo máximo y comprobación del destino final.
- [ ] ¿Algún secreto, token o correo en el diff? `git diff --cached | grep -iE "secret|token|@gmail|key"` antes del commit.
- [ ] Después de desplegar: páginas en 200, CSP presente y la función nueva probada en producción.

---

## 6. Pendiente

- Un mod autorizado que sube muchos archivos puede expulsar los más antiguos cuando la sala llega a su tope.
- Los GIF por enlace dependen de Tenor, Giphy e Imgur: si los borran, dejan de verse. No es un fallo de seguridad.

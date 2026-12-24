<p align="center">
  <img src="./public/og-image.jpg" alt="StreamTray" width="100%" />
</p>

# StreamTray

Plataforma web en tiempo real para que streamers y moderadores preparen y proyecten elementos multimedia sobre una fuente transparente en **OBS Studio**.

**Aplicación en vivo:** [app.streamtray.workers.dev](https://app.streamtray.workers.dev)

## Tecnología base

- **Cloudflare Workers y Durable Objects (SQLite + WebSocket Hibernation):** sincronización de estado en tiempo real con latencia mínima por sala aislada.
- **WebRTC P2P:** retransmisión de vista previa de baja latencia (`480p` a `15 fps`) directo entre el estudio y los moderadores autorizados.
- **Proxy de medios y validación binaria:** verificación de *magic bytes*, compresión multimedia en cliente y aislamiento de recursos para proteger la privacidad del streamer.
- **Arquitectura modular en TypeScript:** separación por módulos de enrutamiento, almacenamiento intercambiable, seguridad y control en tiempo real (ver [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)).

## Pruebas

`npm test` prueba en local el inicio de sesión, los permisos de los moderadores, los pagos y la seguridad. No toca producción.

## Licencia

Distribuido bajo licencia **GNU AGPL-3.0**. Consulta [LICENSE](./LICENSE).

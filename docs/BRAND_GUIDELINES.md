# Manual de Marca Profesional: StreamTray

**Versión 1.0** | Guía oficial de identidad visual, tipografía, sistema de interfaz y comunicación para **StreamTray**.

## 1. Estrategia y posicionamiento

- **Nombre oficial:** `StreamTray` (siempre en CamelCase, sin espacio).
- **Propuesta de valor:** *Arrastra memes, GIFs y videos de tus mods directo a tu OBS, sin tocar tu configuración.*
- **Personalidad:** precisa, ágil, confiable y editorial.

## 2. Sistema de identidad: Monograma S

El isotipo oficial (`public/logo.svg`) es un monograma geométrico formado por dos bandas redondeadas entrelazadas que dibujan una **S** y una ranura de bandeja en espacio negativo:
- **Banda superior izquierda:** `#111827` (Ink).
- **Banda inferior derecha:** `#5B4BFF` (Electric Indigo).
- **Versión invertida (fondo `#111827`):** banda superior en `#FFFFFF`, banda inferior en `#5B4BFF` y texto en `#FFFFFF`.
- **Área de respeto:** mínimo `1x` (grosor de una banda) alrededor de todo el logo.
- **Tamaños mínimos:** `16×16 px` (favicon) y `104 px` de ancho para lockup horizontal.

## 3. Paleta de colores y tokens CSS

| Nombre | Hex | Token CSS | Uso oficial |
| :--- | :--- | :--- | :--- |
| Ink | `#111827` | `--ink` | Titulares, texto principal, botones primarios, logo |
| Electric Indigo | `#5B4BFF` | `--accent` | Monograma, acentos de marca |
| Pure White | `#FFFFFF` | `--surface` | Tarjetas, cabecera, lienzo 16:9 visible en OBS |
| Alabaster | `#FAFAFA` | `--bg` | Fondo general de la app |
| Backstage Gray | `#E9ECF1` | `--backstage` | Margen proporcional 16:9 fuera de cámara |
| Hairline Border | `#E5E7EB` | `--border` | Bordes finos de `1px` |
| Muted Slate | `#525866` | `--muted` | Textos secundarios |
| Emerald Live | `#047857` | `--emerald` | Estado `OBS conectado` y `Mods en vivo` |
| Selection Blue | `#2563EB` | `--select-blue` | Marco y tiradores de selección |
| Amber Notice | `#B45309` | `--amber` | Avisos experimentales |
| Panic Red | `#DC2626` | `--danger` | Botón de pánico y rotación de tokens |

## 4. Tipografía

- **Familia:** `Inter` (`400`, `500`, `600`, `700`).
- **Display H1:** `600`, `32px` a `52px`, tracking `-0.035em`.
- **Títulos H2:** `600`, `22px` a `26px`, tracking `-0.025em`.
- **Cuerpo UI:** `400` y `500`, `13px` a `14.5px`.
- **Cifras y resoluciones:** `font-variant-numeric: tabular-nums`.

## 5. Reglas de UI y comunicación

- Tema blanco editorial minimalista, bordes de `1px`, cero ruido de etiquetas decorativas.
- Escritura natural en español: sin guiones largos decorativos ni palabras separadas con puntos medios.
- Frontera estricta de producto: nunca exponer detalles del backend, secretos o infraestructura en la interfaz visible al usuario.
- Firma oficial en el footer: icono personal (`22×22`, radio `6px`) + `Un proyecto de eijjikyun`.

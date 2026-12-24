# Facturación con Paddle Billing v2

Este documento describe cómo funciona el cobro del plan Pro (`src/routes/billing.ts`, `src/account-registry.ts`, `public/js/dashboard.js`) y qué controles están activos en producción. Actualizado el 24-12-2026.

---

## 1. Cómo funciona

1. El dashboard consulta `GET /api/billing/config` y carga `https://cdn.paddle.com/paddle/v2/paddle.js`.
2. Al pulsar en suscripción mensual o anual, se abre el Overlay Checkout de Paddle con `customer.email` y `customData.user_id`.
3. Paddle envía eventos firmados a `POST /api/billing/webhook` con la cabecera `Paddle-Signature: ts=...;h1=...`.
4. El Worker verifica la firma HMAC-SHA256 con `PADDLE_WEBHOOK_SECRET` y rechaza marcas de tiempo con más de 5 minutos de diferencia (protección contra repetición). Si llegan varias `h1`, como al rotar el secreto, basta con que una sea válida.
5. `AccountRegistry` aplica el cambio de plan con idempotencia (`billing_events`) y control de orden (`subscriptions.occurred_at`).
6. Si el cambio no se puede aplicar (por ejemplo, el usuario no existe), el webhook responde 500 para que Paddle reintente y el fallo se vea en su panel. Un cuerpo que no es un evento da 400.

---

## 2. Reglas de negocio y eventos

Solo los eventos de ciclo de vida de suscripción cambian el plan del usuario (`subscription.created`, `subscription.activated`, `subscription.updated`, `subscription.resumed`, `subscription.paused`, `subscription.past_due`, `subscription.canceled`). Los eventos `transaction.*` se ignoran para el cambio de plan, para que un pago suelto no active Pro. Los reembolsos y disputas llegan como `adjustment.*` (ver más abajo).

| Estado en Paddle (`data.status`) | Plan resultante |
|---|---|
| `active`, `trialing` | `pro` |
| `paused`, `past_due`, `canceled` | `signupPlan()` (`none` si `FREE_PLAN_OPEN = false`, `free` si está abierto) |

Una cuenta puede tener varias suscripciones, por ejemplo al pasar de mensual a anual. Mientras quede **alguna** en `active` o `trialing`, mantiene Pro.

Cuando un usuario cancela al final del periodo en Paddle, la suscripción permanece en `active` (con `scheduled_change.action = "cancel"`) hasta el último día pagado; solo cuando vence el periodo llega `subscription.canceled` y baja el plan.

### Reembolsos y disputas

Reembolsar en Paddle devuelve el dinero, pero no cierra la suscripción. Por eso el webhook atiende `adjustment.created` y `adjustment.updated`, solo cuando están en `approved`:

| Ajuste | Qué hace StreamTray |
|---|---|
| `refund` completo | Quita Pro y cancela la suscripción en Paddle al momento, para que no vuelva a cobrar |
| `refund` parcial, `credit`, `chargeback_warning` | Nada |
| `chargeback` (disputa) | Quita Pro, sin cancelar: cancelar no se puede deshacer y la disputa se puede ganar |
| `chargeback_reverse` (disputa ganada) | Devuelve Pro si la suscripción sigue activa |

- Para cancelar hace falta el secreto `PADDLE_API_KEY`. Sin él se quita Pro igualmente, pero **hay que cancelar a mano en Paddle**; la respuesta del webhook lo indica con `cancelManually`.
- Si Paddle no acepta la cancelación, el webhook responde 500 y Paddle lo reintenta.
- El reembolso cuenta para el periodo en curso. Si más tarde se cobra un periodo nuevo (`current_billing_period.starts_at` posterior), vuelve Pro.
- Un reembolso completo de un cobro antiguo también termina la suscripción. Para una compensación, usa un reembolso parcial o un crédito.

Las cuentas en `FOUNDER_EMAILS` y `VIP_EMAILS` conservan siempre su plan designado.

---

## 3. Idempotencia, orden y portal de gestión

- **Idempotencia:** cada `event_id` procesado se guarda en la tabla `billing_events` (con limpieza automática de registros mayores a 90 días). Los reintentos duplicados se ignoran.
- **Orden de eventos:** cada suscripción guarda su último `occurred_at` en la tabla `subscriptions`. Si llega un evento más antiguo que el último de esa misma suscripción, se ignora sin sobrescribir el plan.
- **Tabla antigua:** `billing_subscriptions` tenía una fila por usuario. Ya solo se lee, para copiar sus filas a `subscriptions`.
- **Gestión de suscripción:** las URLs oficiales de Paddle (`management_urls.update_payment_method` y `management_urls.cancel`) se validan contra `https://*.paddle.com` antes de guardarse y aparecen en el botón «Suscripción» del dashboard para usuarios Pro.

---

## 4. CSP y secretos necesarios

Los dominios oficiales de Paddle están autorizados tanto en `public/_headers` como en `pageCsp()` de `src/index.ts` (`cdn.paddle.com`, `buy.paddle.com`, `checkout.paddle.com` y variantes `sandbox-*`).

Secretos configurados en Cloudflare Workers:

- `PADDLE_CLIENT_TOKEN`
- `PADDLE_PRICE_MONTHLY`
- `PADDLE_PRICE_YEARLY`
- `PADDLE_WEBHOOK_SECRET` (si falta, se usa `BILLING_WEBHOOK_SECRET`; sin ninguno, el webhook responde 503)
- `PADDLE_ENV` (opcional): `sandbox` para el entorno de pruebas. También se activa si el token empieza por `test_`.
- `PADDLE_API_KEY` (opcional): clave de API de Paddle con el permiso `subscription.write`, solo para cancelar tras un reembolso completo.

En Paddle, el destino de notificaciones debe tener marcados los eventos `subscription.*` de la sección 2 y también `adjustment.created` y `adjustment.updated`.

---

## 5. Plan gratis cerrado para cuentas nuevas

Con `FREE_PLAN_OPEN = false` en `src/config/plans.ts`, `signupPlan()` asigna `none` («Sin plan»):

- Las cuentas nuevas pueden iniciar sesión y moderar salas de otros streamers.
- No pueden crear salas hasta suscribirse a Pro. La prueba de 7 días solo está disponible para cuentas con plan `free`.
- Si una cuenta Pro cancela su suscripción mientras `FREE_PLAN_OPEN` sigue en `false`, vuelve a `none`.

---

## 6. Cuentas fundador y VIP: tienen prioridad sobre los pagos

Las cuentas de `FOUNDER_EMAILS` y `VIP_EMAILS` no dependen de Paddle y **nada del cobro puede quitarles el plan**:

- Su plan se calcula por el correo **cada vez que se leen sus datos** (`normalizeUser` en `src/account-registry.ts` → `resolveDesignatedPlan`). El plan guardado en la base de datos se ignora para ellas.
- Por eso un webhook de Paddle (pago, cancelación, reembolso) o el fin de una prueba puede escribir otro plan en su fila sin efecto: siguen siendo `founder` o `pro`.
- El panel no les muestra el botón de suscribirse ni abre el pago automático (`dashboard.js` solo lo hace si el plan no es `pro` ni `founder`).
- Si una de estas personas llegara a pagar por error, el plan no cambia, pero el cobro sí se hace: habría que reembolsarlo desde Paddle.

**Al tocar los pagos, no rompas esto:**
- Toda lectura del plan tiene que pasar por `normalizeUser`. No leas `row.plan` directamente para dar o quitar acceso.
- No añadas caminos que quiten a alguien de la lista de VIP o fundador: esa lista solo cambia con `npx wrangler secret put`.
- `npm test` comprueba que una cancelación no quita el plan a fundador ni VIP (`test/pagos.test.mjs`).

---

## 7. Pendiente fuera del código

- Completar la verificación de identidad y método de cobro en Paddle (`Verify your account`).
- Aprobar el dominio `app.streamtray.workers.dev` (o el dominio propio definitivo) en Paddle con las páginas públicas `/#planes`, `/terminos`, `/privacidad` y `/reembolsos`.

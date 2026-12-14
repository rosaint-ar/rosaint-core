# Alta profesional de Rosaint

El solicitante elige perfil, condición IVA, documento y contraseña. El acceso a Odoo se habilita sólo después de una revisión humana en Core. Consumidor final admite DNI, CUIT o CUIL; responsable inscripto, monotributista y exento requieren CUIT.

La contraseña pendiente se cifra con AES-GCM y contexto vinculado al documento y correo. Se guarda en una tabla privada separada, durante un máximo de 30 días, y se elimina al aprobar o rechazar. Un reenvío no reemplaza el correo ni la contraseña originales. Las cuentas activas conservan su contraseña; los registros anteriores o con contraseña vencida usan la invitación nativa de Odoo. Los errores de operaciones con contraseña no devuelven detalles remotos.

La consulta ARCA usa el certificado propio del Core («rosaint-core», CUIT 20310924130, vence el 30/06/2028), guardado en los secretos de Supabase `ARCA_CORE_CERT_B64` y `ARCA_CORE_KEY_B64`. El backend arma el pedido de ticket para `ws_sr_constancia_inscripcion`, lo firma, construye el CMS, obtiene el ticket de WSAA y lo conserva cifrado en una caché privada. Desde el 10/11/2026 no hay ninguna acción de código en Odoo (Odoo cobra mantenimiento por línea de código propio) y la conexión de facturación de Odoo no se usa ni se modifica.

## Estado del 4 de noviembre de 2026

- Formulario y backend desplegados en `https://rosaint.odoo.com/alta`.
- Firma ARCA instalada; WSAA responde «Computador no autorizado a acceder al servicio». Falta autorizar el servicio de constancia para el certificado de Rosaint. La consulta automática todavía no está operativa. Core permite la revisión con constancia adjunta; consumidor final con DNI no requiere consulta ARCA.
- **10/11/2026: consulta ARCA OPERATIVA.** Servicio de constancia autorizado para «rosaint-core»; `diagnostico_arca` devolvió ticket y la consulta del propio CUIT (RI, activo). El padrón está en `aws.afip.gov.ar` (`aws.arca.gov.ar` no existe en DNS).
- `pro.rosaint.online` pendiente de cambio del CNAME en Donweb/Ferozo, asociación en Odoo y verificación HTTPS. La URL operativa sigue siendo la de Odoo.
- Fuentes originales del manual: Sora 400/500, Source Sans 3 400/600 y Bitter Italic 400.

## Verificación

`node --experimental-transform-types supabase/tests/portal-alta.mjs`

36 casos aislados sin red real: permisos, documentos, contraseñas, revisión fiscal, cuentas existentes, duplicados, concurrencia y recuperación de aprobaciones parciales. También se comprobó en una transacción revertida el guardado atómico, la conservación de la primera credencial y su eliminación al resolver, sin eliminar el historial. La primera aprobación de un cliente real deberá verificar la entrega del aviso y el acceso con su contraseña; no se crearon clientes ficticios ni se enviaron correos durante las pruebas.

Las tablas de solicitudes, credenciales y caché tienen RLS y acceso reservado al backend. El aviso de asesoría «RLS sin políticas» es deliberado: no se admite acceso directo de `anon` ni `authenticated`.

## Gestión simplificada · 14/12/2026

Core ofrece Solicitudes (una aprobación con los cambios visibles) y Clientes y accesos (buscar, guardar correo/habilitar y generar enlace nativo de contraseña para compartir). Las rutas administrativas mantienen la misma lista de autorizados. Nunca se muestran ni generan contraseñas en Core. El enlace no envía un correo ni cambia la contraseña actual.

En altas nuevas se admite la condición fiscal declarada con aprobación humana; no se exige una constancia como paso obligatorio. No se modifica la integración ARCA. En fichas existentes se conservan documento, condición fiscal e historial. La contraseña vigente elegida en la solicitud sí se aplica al aprobar, también a un usuario existente; esto reemplaza la descripción histórica de conservación de contraseña de arriba.

Si hay varias fichas coincidentes, el aprobador elige la vigente. Sólo se recupera un usuario archivado de una ficha también archivada cuando coincide el teléfono, la vigente coincide por documento y no hay documentos contradictorios. No se fusionan ni borran fichas. Las cuentas internas, correos de otro titular y revisiones desactualizadas siguen bloqueados.

Pruebas: `node --experimental-transform-types tests/portal-alta.test.mjs`, `tests/access-management.test.mjs` y `tests/access-link.test.mjs`. Las mutaciones se prueban con dobles locales sin crear clientes ni enviar correos reales.

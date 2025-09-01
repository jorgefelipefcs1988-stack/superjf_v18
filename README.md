# SMART STUDENT WEB v13 – Plataforma Integral de Gestión Estudiantil

Versión v13 centrada en robustez de datos (notificaciones y asistencia), filtrado anual, segmentación por asignatura, conteos más precisos y optimizaciones de almacenamiento. Se incorpora poda y reparación automática de notificaciones, guard script preventivo, filtro de Año persistente, filtro de Asignatura en estadísticas, conteo de Secciones como KPI separado, normalización de cursos (1ro–8vo Básico / 1ro–4to Medio) y refuerzos para cálculo dinámico (curso → sección → nivel) preparados para integración de asistencia avanzada.

## 🚀 Resumen
- Framework: Next.js 15.4.1 (React 18 + TypeScript)
- Estilos/UI: Tailwind CSS, Radix UI, lucide-react, next-themes
- IA: Genkit + Google Generative AI (Gemini)
- Datos locales: localStorage + exportación/importación JSON
- Otros: Recharts, date-fns, Cloudinary, Tesseract.js
- Puerto dev: 9002 (con Turbopack)

## 🆕 Novedades clave v13
### 1. Notificaciones
- Reparación temprana (`notification-guard.js` + `NotificationSyncService.repairStoredNotifications`) que:
  - Rellena `targetUsernames` perdidos reconstruyendo estudiantes por curso.
  - Limita tamaño activo (límite duro 3000) y archiva versiones minimizadas (`*-archive`).
  - Poda iterativa si se excede cuota de localStorage con estrategias escalonadas.
  - Fallback extremo garantizando persistencia de últimos eventos críticos.

### 2. Estadísticas (Admin → pestaña “Estadísticas”)
- Filtro de Año persistente (`admin-selected-year`) con navegación ± y validación de catálogo anual.
- Normalización de cursos por nivel con deduplicación inteligente (manejo de tildes / variantes: "Primer", "1º", "1er" → 1ro).
- KPI adicional: Secciones (dinámico con filtros activos y año).
- Filtro de Asignatura (paridad futura con pestaña Calificaciones / Submissions) aplicado a actividad reciente y agregados.
- Eliminación de generación demo automática (solo datos reales cargados por año).
- Soporte de claves segmentadas por año para cursos, secciones y (en progreso) asistencia: `smart-student-*-<YYYY>`.

### 3. Almacenamiento y Rendimiento
- Poda preventiva y archivo de notificaciones para evitar overflow + recuperación en caliente tras `QuotaExceededError`.
- Minimización de campos redundantes (`fromDisplayName`, `readBy` vacíos) para aligerar payloads.

### 4. Robustez de Datos / Preparativos Asistencia
- Infraestructura en `useAdminKPIs` para lectura por año y filtrado jerárquico nivel→curso→sección.
- Ampliación/mapping de cursos y secciones para datos históricos y futuros (nombres vs IDs).
- (WIP) Extensión de parser de asistencia para múltiples formatos y agregación.

### 5. UX / Accesibilidad
- Indicadores visuales para periodo bloqueado en años pasados.
- Tooltips y `aria-label` en controles de cambio de año y periodos.
- Botones de curso/ sección con truncado controlado y estados activos contrastados.

### 6. Scripts utilitarios nuevos
- `public/notification-guard.js` – Saneamiento previo de notificaciones.
- Limpieza / sincronización: `sync-admin-data.js`, `clear-demo-data.js`, `force-reload-fix.js`, `fix-targetusernames-immediately.js`.

> Nota: El gráfico temporal diario, zoom Y y lógica de calendario escolar de v12 se mantienen intactos.

## 🧭 Estructura clave
- `src/app/dashboard/estadisticas/page.tsx`
  - Implementa el gráfico temporal multi-serie, zoom y selector mejorado.
  - KPIs y asistencia temporal alineados a calendario.
- `src/components/common/notifications-panel.tsx` → campana de notificaciones.
- `src/lib/notifications.ts` → TaskNotificationManager.
- `src/lib/ui-colors.ts` → tokens de color.
- `src/ai/` → Genkit + flows de IA.

## 🔔 Notificaciones (tareas, comentarios, calificaciones)
- Lógica principal: `src/lib/notifications.ts` (evento `taskNotificationsUpdated` + `storage`).
- Panel UI: `src/components/common/notifications-panel.tsx`.
- Reglas de asistencia pendiente por curso-sección visibles en campana.

## 🗓️ Asistencia (estado actual)
- Vista principal: `src/app/dashboard/asistencia/page.tsx`.
- Estadísticas: cálculo dinámico (en ajuste) se basará en claves segmentadas por año (`smart-student-attendance-YYYY`) + calendario escolar (`admin-calendar-YYYY`).
- Próximos pasos: integración de rangos personalizados de semestre, conteos por estudiante y normalización de registros masivos (Fecha / Estado / Curso / Sección) → KPI de asistencia.
- Vista: `src/app/dashboard/asistencia/page.tsx` (por curso-sección `courseId-sectionId`).
- Dispara eventos para refrescar dashboard/campana: `updateDashboardCounts`, `notificationsUpdated`, `storage`.

## 🧠 IA (Genkit + Gemini)
- Flujos en `src/ai/flows/*`. Desarrollo local: `npm run genkit:dev` o `npm run genkit:watch`.
- Modo simulación/fallback sin clave donde aplica.

## 🔐 Variables de entorno (ejemplo)
Crea `.env.local` (no se versiona):
```
GOOGLE_API_KEY=tu_api_key
NEXT_PUBLIC_API_URL=http://localhost:3000/api
CLOUDINARY_CLOUD_NAME=...
```

## 🗄️ Claves de almacenamiento local (principales)
- smart-student-users
- smart-student-courses, smart-student-sections
- smart-student-student-assignments, smart-student-teacher-assignments
- smart-student-tasks, smart-student-task-comments, smart-student-task-notifications
- smart-student-evaluations, smart-student-evaluation-results
- smart-student-communications
- smart-student-attendance

## 📤 Exportación / 📥 Importación
- UI consolidada: `src/components/admin/user-management/configuration.tsx`.
- Soporta respaldo/restore de asistencia, tareas, evaluaciones, comunicaciones y usuarios.

## ▶️ Ejecución local
1) Instala dependencias
```
npm install
```
2) Levanta el entorno dev (http://localhost:9002)
```
npm run dev
```

## 🧪 Verificaciones rápidas v13
- Notificaciones nuevas crecen sin exceder límite duro (ver consola logs de poda si se stress-test).
- Al cambiar el Año desaparecen cursos/secciones inexistentes y se resetean filtros inválidos.
- KPI “Secciones” refleja cambios al alternar filtros (nivel / curso / sección / año).
- Filtro de Asignatura modifica actividad reciente.
- Poda de notificaciones: forzar llenado >3000 ítems y verificar archivo minimizado.
- “Comparación de Cursos”: eje X por días; cambia entre Notas/Asistencia; zoom Y funciona; leyenda refleja filtros.
- Campana y dashboard muestran el mismo conteo de asistencia pendiente tras marcar/desmarcar.
- Notificaciones de tareas: creación/comentarios crean y limpian entradas en `smart-student-task-notifications`.

## 🛠️ Troubleshooting
- Asistencia siempre en 0%: confirmar datos en `smart-student-attendance-<AÑO>` y formato de fecha (se está ampliando parser dd-mm-yyyy). Ver consola `[Asistencia][Diagnóstico]`.
- Notificaciones no aparecen: revisar que `notification-guard.js` cargue antes que `notification-sync-service.js` en `layout.tsx`.
- Filtros de año no persisten: inspeccionar `localStorage.getItem('admin-selected-year')`.
- Sin datos en gráfico temporal: confirma `admin-calendar-YYYY` y datos en las claves locales; el gráfico muestra una serie demo si no hay señal para validar UI.
- Colores: revisar `ui-colors.ts` (evitar clases Tailwind no listadas).
- Campana: verificar listeners a `storage` y eventos personalizados.

## 🕒 Historial de Versiones
### v13 (Sept 2025)
- Reparación y poda avanzada de notificaciones; filtro Año + Asignatura; KPI Secciones; normalización de cursos/secciones; scripts de saneamiento.
### v12 (Ago 2025)
- Gráfico temporal “Comparación de Cursos”, zoom Y, calendario escolar, selector Notas/Asistencia mejorado.
### v11
- Pendientes de Calificación, heurísticas curso-sección, i18n ampliado.
### v10
- Asistencia unificada, notificaciones dinámicas, IA (Genkit + Gemini), export/import reforzada.

## 📜 Créditos y alcance
- Autoría original: Felipe (superjf)
- Uso interno/educativo; ajusta licencia si publicarás.

---
Este README refleja el estado actual (v13) de la plataforma.

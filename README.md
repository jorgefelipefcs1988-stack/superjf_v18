# SMART STUDENT WEB v12 – Plataforma Integral de Gestión Estudiantil

Versión v12 enfocada en analítica temporal y usabilidad: gráfico “Comparación de Cursos” con eje X por días (calendario escolar), métricas en %, leyenda dinámica por filtro, zoom de datos, y mejor visibilidad del selector Notas/Asistencia. Se mantienen IA, asistencia unificada, notificaciones y exportación/importación.

## 🚀 Resumen
- Framework: Next.js 15.4.1 (React 18 + TypeScript)
- Estilos/UI: Tailwind CSS, Radix UI, lucide-react, next-themes
- IA: Genkit + Google Generative AI (Gemini)
- Datos locales: localStorage + exportación/importación JSON
- Otros: Recharts, date-fns, Cloudinary, Tesseract.js
- Puerto dev: 9002 (con Turbopack)

## 🆕 Novedades clave v12
- Estadísticas (Admin → pestaña “Estadísticas”):
  - “Comparación de Cursos” ahora es un gráfico de líneas temporal diario.
  - Eje X por días hábiles L–V usando el calendario escolar (`admin-calendar-YYYY`), excluye feriados y vacaciones (verano/invierno).
  - Métrica en porcentaje: Notas (%) o Asistencia (%) con escala unificada.
  - Filtros conectados: semestre/periodo, nivel, curso y sección.
    - Sin selección: 2 series (Básica vs Media).
    - Nivel: una serie por grado (Básica 1–8, Media 1–4; etiquetas cortas 1ero, 2do, 3ro…).
    - Curso: una serie por sección del curso.
    - Sección: una serie única del curso-sección.
  - Título con resumen de filtros activos.
  - Selector Notas/Asistencia con flecha nativa oculta, mejor padding y contraste.
  - Botón Zoom: autoescala el eje Y según datos, con líneas guía y etiquetas dinámicas; “Restaurar” vuelve a 0–100%.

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

## 🗓️ Asistencia unificada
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

## 🧪 Verificaciones rápidas
- “Comparación de Cursos”: eje X por días; cambia entre Notas/Asistencia; zoom Y funciona; leyenda refleja filtros.
- Campana y dashboard muestran el mismo conteo de asistencia pendiente tras marcar/desmarcar.
- Notificaciones de tareas: creación/comentarios crean y limpian entradas en `smart-student-task-notifications`.

## 🛠️ Troubleshooting
- Sin datos en gráfico temporal: confirma `admin-calendar-YYYY` y datos en las claves locales; el gráfico muestra una serie demo si no hay señal para validar UI.
- Colores: revisar `ui-colors.ts` (evitar clases Tailwind no listadas).
- Campana: verificar listeners a `storage` y eventos personalizados.

## � Historial de Versiones
### v12 (Agosto 2025)
- Gráfico “Comparación de Cursos” temporal por días (calendario escolar), filtros conectados, % unificado, zoom Y y selector mejorado.

### v11
- Panel “Pendientes de Calificación” con filtrado correcto por sección, etiquetas legibles (sin UUID), heurísticas de mapeo curso-sección e i18n reforzado.

### v10
- Asistencia unificada + notificaciones dinámicas, IA (Genkit + Gemini), exportación/importación robusta.

## 📜 Créditos y alcance
- Autoría original: Felipe (superjf)
- Uso interno/educativo; ajusta licencia si publicarás.

---
Este README refleja el estado actual (v12) de la plataforma.

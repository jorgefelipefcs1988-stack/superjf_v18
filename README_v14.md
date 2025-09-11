# SMART STUDENT WEB v14 – Plataforma Integral de Gestión Estudiantil

Versión v14 centrada en análisis inteligente de datos, insights automáticos y mejoras en la experiencia de usuario del panel administrativo. Incorpora sistema avanzado de análisis estadístico con indicadores visuales de estado, actualizaciones en tiempo real y recomendaciones contextuales para la gestión educativa.

## 🚀 Resumen
- **Framework**: Next.js 15.4.1 (React 18 + TypeScript)
- **Estilos/UI**: Tailwind CSS, Radix UI, lucide-react, next-themes
- **IA**: Google Generative AI (Gemini) + sistema de análisis avanzado
- **Datos locales**: localStorage + exportación/importación JSON
- **Análisis**: Sistema de insights automáticos con fallback inteligente
- **Otros**: Recharts, date-fns, Cloudinary, Tesseract.js, Firebase
- **Puerto dev**: 9002 (con Turbopack)

## 🆕 Novedades clave v14

### 1. 🧠 Sistema de Insights Rápidos (NUEVO)
- **Análisis automático**: Evaluación inteligente de datos al cargar la pestaña de estadísticas
- **Indicador de estado visual**: Luz verde/roja en esquina superior derecha
  - 🟢 Verde: Análisis completado exitosamente
  - 🔴 Rojo: Error en análisis (con recuperación automática)
- **Botón de actualización**: Refresh manual con animación de carga
- **Análisis multidimensional**:
  - Tasas de aprobación por curso y nivel
  - Patrones de asistencia y participación estudiantil
  - Análisis de gestión de tareas y entregas
  - Identificación automática de estudiantes en riesgo
  - Recomendaciones contextuales para mejora académica

### 2. 📊 Mejoras en Dashboard Administrativo
- **Actualización reactiva**: Los insights se regeneran automáticamente al cambiar filtros
- **Sistema de fallback robusto**: Análisis profesional sin dependencia de APIs externas
- **Interfaz optimizada**: Mejor experiencia visual con estados de carga y error
- **Análisis contextual**: Recomendaciones específicas basadas en datos reales del sistema

### 3. 🔄 Sincronización Inteligente
- **Detección de cambios**: Monitoreo automático de filtros de año, curso y sección
- **Regeneración adaptativa**: Insights actualizados según contexto seleccionado
- **Estado persistente**: Mantenimiento de configuraciones entre sesiones

### 4. 🛡️ Manejo Avanzado de Errores
- **Sistema de degradación graceful**: Fallback automático a análisis local
- **Recuperación inteligente**: Continúa funcionando sin APIs externas
- **Logging detallado**: Seguimiento de errores para diagnóstico

### 5. 📈 Análisis Profesional de Datos
- **Evaluación de rendimiento académico**: Análisis por curso, sección y estudiante
- **Métricas de participación**: Seguimiento de patrones de engagement
- **Identificación de riesgos**: Detección temprana de estudiantes que requieren atención
- **Recomendaciones actionables**: Sugerencias específicas para mejora

## 🏗️ Características Heredadas de v13

### Notificaciones Robustas
- Reparación temprana con `notification-guard.js` y `NotificationSyncService`
- Límite inteligente de 3000 notificaciones activas con archivo automático
- Poda iterativa para optimización de localStorage
- Fallback garantizado para eventos críticos

### Estadísticas Avanzadas
- Filtro de Año persistente con navegación temporal
- Normalización de cursos por nivel (1ro-8vo Básico / 1ro-4to Medio)
- KPI dinámico de Secciones con filtros activos
- Filtro de Asignatura para análisis segmentado
- Claves segmentadas por año: `smart-student-*-<YYYY>`

### Almacenamiento Optimizado
- Poda preventiva y archivo de notificaciones
- Minimización de campos redundantes
- Recuperación en caliente tras `QuotaExceededError`

## 🧭 Estructura del Proyecto

### Componentes Principales
```
src/
├── app/dashboard/
│   ├── estadisticas/page.tsx     # Dashboard principal con insights
│   ├── asistencia/page.tsx       # Gestión de asistencia
│   └── calificaciones/page.tsx   # Sistema de calificaciones
├── components/
│   ├── common/
│   │   └── notifications-panel.tsx  # Panel de notificaciones
│   └── admin/
│       └── user-management/         # Gestión de usuarios
├── lib/
│   ├── notifications.ts         # TaskNotificationManager
│   ├── ui-colors.ts            # Tokens de color
│   └── hooks/                  # Custom hooks
└── ai/                        # Flows de IA y análisis
    └── flows/
```

### Archivos de Configuración
- `components.json` - Configuración de componentes UI
- `next.config.js` - Configuración de Next.js
- `tailwind.config.js` - Configuración de estilos
- `tsconfig.json` - Configuración de TypeScript

## 🔐 Variables de Entorno

Crea `.env.local` (no se versiona):
```env
# Google AI para análisis avanzado
NEXT_PUBLIC_GOOGLE_API_KEY=tu_api_key_gemini

# APIs opcionales
NEXT_PUBLIC_API_URL=http://localhost:3000/api
CLOUDINARY_CLOUD_NAME=tu_cloudinary_name
CLOUDINARY_API_KEY=tu_cloudinary_key
CLOUDINARY_API_SECRET=tu_cloudinary_secret

# Firebase (si se usa)
NEXT_PUBLIC_FIREBASE_API_KEY=tu_firebase_key
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=tu_app.firebaseapp.com
NEXT_PUBLIC_FIREBASE_PROJECT_ID=tu_project_id
```

## 🗄️ Claves de Almacenamiento Local

### Datos Principales
- `smart-student-users` - Usuarios del sistema
- `smart-student-courses` - Cursos por año
- `smart-student-sections` - Secciones por curso
- `smart-student-student-assignments` - Asignaciones de estudiantes
- `smart-student-teacher-assignments` - Asignaciones de profesores

### Datos Académicos
- `smart-student-tasks` - Tareas del sistema
- `smart-student-task-comments` - Comentarios de tareas
- `smart-student-task-notifications` - Notificaciones de tareas
- `smart-student-evaluations` - Evaluaciones
- `smart-student-evaluation-results` - Resultados de evaluaciones

### Datos de Comunicación y Asistencia
- `smart-student-communications` - Sistema de comunicaciones
- `smart-student-attendance-<YYYY>` - Asistencia por año
- `admin-calendar-<YYYY>` - Calendario escolar por año
- `admin-selected-year` - Año seleccionado (persistente)

## ▶️ Ejecución Local

### Instalación
```bash
# 1. Clonar repositorio
git clone https://github.com/jorgecastros687-lang/superjf_v14.git
cd superjf_v14

# 2. Instalar dependencias
npm install

# 3. Configurar variables de entorno
cp .env.example .env.local
# Editar .env.local con tus credenciales
```

### Desarrollo
```bash
# Servidor principal (puerto 9002)
npm run dev

# Sesiones múltiples disponibles
npm run dev:session1  # Puerto 9002
npm run dev:session2  # Puerto 9003
npm run dev:session3  # Puerto 9004
npm run dev:session4  # Puerto 9005
npm run dev:session5  # Puerto 9006

# Desarrollo con IA (Genkit)
npm run genkit:dev    # Modo desarrollo
npm run genkit:watch  # Modo watch
```

### Producción
```bash
# Construir aplicación
npm run build

# Iniciar servidor de producción
npm start

# Verificación de tipos
npm run typecheck

# Linter
npm run lint
```

## 📤 Exportación / 📥 Importación

### Funcionalidades
- **Respaldo completo**: Todos los datos del sistema
- **Importación selectiva**: Por módulos específicos
- **Formato JSON**: Estándar y legible
- **Validación**: Verificación de integridad de datos

### Datos Soportados
- ✅ Usuarios y asignaciones
- ✅ Cursos y secciones
- ✅ Tareas y evaluaciones
- ✅ Asistencia por año
- ✅ Comunicaciones
- ✅ Notificaciones
- ✅ Configuraciones del sistema

### Ubicación
Interfaz consolidada en: `src/components/admin/user-management/configuration.tsx`

## 🧪 Verificaciones v14

### Sistema de Insights
- [ ] Luz de estado cambia correctamente (verde/rojo)
- [ ] Botón de actualización funciona con animación
- [ ] Análisis se regenera al cambiar filtros
- [ ] Fallback funciona sin API externa
- [ ] Recomendaciones son contextualmente relevantes

### Funcionalidades Heredadas
- [ ] Notificaciones no exceden límite de 3000
- [ ] Filtro de año persiste entre sesiones
- [ ] KPI de secciones refleja filtros activos
- [ ] Exportación/importación mantiene integridad
- [ ] Asistencia muestra datos correctos por año

### Performance y Estabilidad
- [ ] Carga rápida del dashboard principal
- [ ] Transiciones suaves entre filtros
- [ ] Sin errores en consola del navegador
- [ ] Responsive en móviles y tablets
- [ ] Memoria no crece indefinidamente

## 🛠️ Troubleshooting

### Insights no se generan
```bash
# Verificar configuración de API
console.log(process.env.NEXT_PUBLIC_GOOGLE_API_KEY)

# Verificar estado del componente
# En DevTools → Console → Ejecutar:
window.localStorage.getItem('admin-selected-year')
```

### Datos de estadísticas incorrectos
```bash
# Verificar datos por año
localStorage.getItem('smart-student-courses-2025')
localStorage.getItem('smart-student-attendance-2025')

# Limpiar caché si es necesario
localStorage.clear() # ⚠️ Elimina todos los datos
```

### Notificaciones no aparecen
1. Verificar que `notification-guard.js` carga antes que otros scripts
2. Inspeccionar `smart-student-task-notifications` en localStorage
3. Verificar listeners de eventos `storage` y `taskNotificationsUpdated`

### Problemas de rendimiento
1. Verificar límite de notificaciones (máximo 3000)
2. Ejecutar poda manual si es necesario
3. Revisar tamaño de localStorage: `console.log(JSON.stringify(localStorage).length)`

## 📊 Métricas de Rendimiento v14

### Tiempo de Carga
- **Dashboard principal**: < 2 segundos
- **Generación de insights**: < 5 segundos
- **Cambio de filtros**: < 1 segundo
- **Actualización de datos**: < 3 segundos

### Límites del Sistema
- **Notificaciones activas**: 3,000 máximo
- **Usuarios simultáneos**: Ilimitado (localStorage)
- **Cursos por año**: Sin límite técnico
- **Estudiantes por curso**: Recomendado < 50

## 🔄 Roadmap Futuro

### v15 (Próxima versión)
- [ ] Integración con APIs externas de instituciones
- [ ] Sistema de reportes avanzados en PDF
- [ ] Notificaciones push web
- [ ] Modo offline completo
- [ ] Análisis predictivo con ML

### Funcionalidades Solicitadas
- [ ] Integración con sistemas SIS existentes
- [ ] API REST para integraciones externas
- [ ] Dashboard para padres/apoderados
- [ ] Sistema de mensajería interna
- [ ] Gestión de recursos y materiales

## 🏆 Créditos y Licencia

### Autoría
- **Desarrollador Principal**: Felipe (superjf)
- **Versión**: 14.0.0
- **Fecha**: Septiembre 2025
- **Repositorio**: [superjf_v14](https://github.com/jorgecastros687-lang/superjf_v14)

### Tecnologías Utilizadas
- Next.js 15.4.1 + React 18 + TypeScript
- Tailwind CSS + Radix UI
- Google Generative AI (Gemini)
- Lucide React Icons
- Recharts para visualizaciones
- Firebase para servicios opcionales

### Licencia
- **Uso**: Interno/Educativo
- **Distribución**: Contactar al autor
- **Comercial**: Requiere autorización

---

## 📞 Soporte y Contacto

Para soporte técnico, reportes de bugs o solicitudes de funcionalidades:

1. **Issues**: Crear issue en GitHub
2. **Email**: Contactar al desarrollador
3. **Documentación**: Revisar este README y comentarios en código

---

**SMART STUDENT WEB v14** - Transformando la gestión educativa con análisis inteligente de datos.

*Última actualización: Septiembre 11, 2025*

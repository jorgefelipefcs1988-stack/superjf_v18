import { NextRequest, NextResponse } from 'next/server';

/**
 * API Route: POST /api/firebase/bulk-upload-grades
 * 
 * Carga masiva de calificaciones a Firestore usando Firebase Admin SDK.
 * IMPORTANTE: Este endpoint debe estar protegido por autenticación de admin.
 * 
 * Body: FormData con archivo CSV
 * Headers: Authorization con token de admin
 * 
 * Formato CSV esperado (encabezados flexibles):
 * - nombre | student | studentName
 * - rut | studentId
 * - curso | course | courseId
 * - seccion | section | sectionId (opcional)
 * - asignatura | subject | subjectId (opcional)
 * - profesor | teacher | teacherName (opcional)
 * - fecha | gradedAt | date (formato: YYYY-MM-DD)
 * - tipo | type (evaluacion/tarea/prueba)
 * - nota | score (número 0-100 o 1.0-7.0)
 */

// Función helper para normalizar nombres de columnas
function norm(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

// Función para obtener valor de columna con múltiples alias
function getColumnValue(row: any, aliases: string[]): string {
  const normalizedAliases = aliases.map(norm);
  // Primero intentar con la estructura actual (keys normalizadas)
  for (const alias of normalizedAliases) {
    const key = Object.keys(row).find(k => norm(k) === alias);
    if (key && row[key]) {
      return String(row[key]).trim();
    }
  }
  // Fallback: búsqueda directa sin normalización (por si está ya normalizado)
  for (const alias of aliases) {
    if (row[alias]) {
      return String(row[alias]).trim();
    }
  }
  return '';
}

// Generar ID único para documentos
function toId(...parts: string[]): string {
  return parts
    .map(p => String(p || '').toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_\-]/g, ''))
    .filter(Boolean)
    .join('-');
}

// Parseo flexible de fechas: admite YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY
function parseFlexibleDate(input: string): Date | null {
  const s = String(input || '').trim();
  if (!s) return null;
  // Normalizar separadores
  const t = s.replaceAll('.', '/').replaceAll('-', '/');
  // Formato YYYY/MM/DD
  const ymd = /^\d{4}\/\d{1,2}\/\d{1,2}$/;
  // Formato DD/MM/YYYY
  const dmy = /^\d{1,2}\/\d{1,2}\/\d{4}$/;
  let iso = '';
  if (ymd.test(t)) {
    iso = t.replaceAll('/', '-');
  } else if (dmy.test(t)) {
    const [d, m, y] = t.split('/');
    const dd = d.padStart(2, '0');
    const mm = m.padStart(2, '0');
    iso = `${y}-${mm}-${dd}`;
  } else {
    // Intento directo
    const d = new Date(s);
    if (!isNaN(d.getTime())) return d;
    return null;
  }
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

// Convierte nota de string a número; acepta 0-100 o 1.0-7.0
function parseScore(notaStr: string): number | null {
  if (notaStr == null) return null;
  const raw = Number(String(notaStr).replace(',', '.'));
  if (!Number.isFinite(raw)) return null;
  // Aceptar ambos rangos (no convertimos 1-7 a 0-100 aquí; se guarda tal cual)
  if (raw >= 0 && raw <= 100) return raw;
  return null;
}

export async function POST(request: NextRequest) {
  try {
    // TODO: Verificar autenticación de admin aquí
    // const auth = request.headers.get('authorization');
    // if (!auth || !verifyAdminToken(auth)) {
    //   return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    // }

    // Obtener archivo del FormData
    const formData = await request.formData();
    const file = formData.get('file') as File | null;
    const yearStr = (formData.get('year') as string) || '';
    // jobId opcional para reportar progreso en tiempo real
    const jobId = ((formData.get('jobId') as string) || '').trim() || `import-grades-${Date.now()}`;
    
    if (!file) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }

  const year = yearStr ? Number(yearStr) : new Date().getFullYear();
    
    // Leer contenido del archivo
    const text = await file.text();
    console.log(`📁 Archivo recibido: ${file.name} (${(file.size / 1024).toFixed(1)}KB)`);

    // ===== PARSER CSV PERSONALIZADO que maneja comillas correctamente =====
    // Esto reemplaza csv-parse para evitar problemas con comillas
    const parseCSVManually = (csvText: string): any[] => {
      // Normalizar saltos de línea
      let normalized = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      
      // Usar parseador robusto que maneja quoted fields
      const parseLine = (line: string): string[] => {
        const result: string[] = [];
        let current = '';
        let inQuotes = false;
        
        for (let i = 0; i < line.length; i++) {
          const char = line[i];
          const nextChar = line[i + 1];
          
          if (char === '"') {
            if (inQuotes && nextChar === '"') {
              // Comilla escapada: ""
              current += '"';
              i++; // Saltar siguiente comilla
            } else {
              // Toggle de estado de comillas
              inQuotes = !inQuotes;
            }
          } else if (char === ',' && !inQuotes) {
            // Fin de campo
            result.push(current.trim());
            current = '';
          } else {
            current += char;
          }
        }
        
        // Agregar último campo
        result.push(current.trim());
        
        // Limpiar comillas de los campos finales
        return result.map(field => {
          field = field.trim();
          if (field.startsWith('"') && field.endsWith('"')) {
            field = field.slice(1, -1).replace(/""/g, '"');
          }
          return field;
        });
      };
      
      const lines = normalized.split('\n').filter(line => line.trim());
      if (lines.length === 0) return [];

      // Parsear encabezados
      const headers = parseLine(lines[0]);
      
      // Parsear filas
      return lines.slice(1).map((line, idx) => {
        const fields = parseLine(line);
        const row: any = {};
        headers.forEach((header, i) => {
          // Normalizar header keys
          const normalizedHeader = header.toLowerCase().trim();
          row[normalizedHeader] = fields[i] || '';
        });
        return row;
      });
    };

    // Usar parser personalizado
    const rows = parseCSVManually(text);

  console.log(`📊 Filas a procesar: ${rows.length}`);

    // Mostrar headers detectados para debug
    if (rows.length > 0) {
      const headers = Object.keys((rows[0] as any) || {});
      console.log(`🔬 HEADERS DETECTADOS: [${headers.map(h => `"${h}"`).join(', ')}]`);
      console.log(`🔬 PRIMERA FILA COMPLETA:`, JSON.stringify(rows[0], null, 2));
      
      // Mostrar primeras 3 filas para debugging
      console.log(`📋 Primeras 3 filas parseadas:`);
      for (let i = 0; i < Math.min(3, rows.length); i++) {
        console.log(`  Fila ${i+1}:`, JSON.stringify(rows[i], null, 2));
      }
    }

    // Verificar que hay datos
    if (!rows || rows.length === 0) {
      return NextResponse.json({ error: 'CSV vacío o inválido' }, { status: 400 });
    }

    // Inicializar Firebase Admin
    const admin = (await import('firebase-admin')).default;
    const fs = await import('fs/promises');
    const path = await import('path');
    
    if (admin.apps.length === 0) {
      try {
        let credential: any;
        let projectId: string | undefined;
        
        // Estrategia 1: Leer desde variable de entorno
        if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
          try {
            const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
            credential = admin.credential.cert(serviceAccount);
            projectId = serviceAccount.project_id;
            console.log('✅ Credenciales cargadas desde FIREBASE_SERVICE_ACCOUNT_JSON');
            console.log('🔧 ProjectId detectado:', projectId);
          } catch (e) {
            console.error('❌ Error parseando FIREBASE_SERVICE_ACCOUNT_JSON:', e);
          }
        }
        
        // Estrategia 2: Leer desde archivo directo (fallback)
        if (!credential) {
          try {
            const credentialPath = path.join(process.cwd(), 'superjf1234-e9cbc-firebase-adminsdk-fbsvc-bb61d6f53d.json');
            const credentialFile = await fs.readFile(credentialPath, 'utf-8');
            const serviceAccount = JSON.parse(credentialFile);
            credential = admin.credential.cert(serviceAccount);
            projectId = serviceAccount.project_id;
            console.log('✅ Credenciales cargadas desde archivo JSON directo');
            console.log('🔧 ProjectId detectado:', projectId);
          } catch (e) {
            console.error('❌ Error leyendo archivo de credenciales:', e);
          }
        }
        
        // Estrategia 3: Credenciales por defecto
        if (!credential) {
          credential = admin.credential.applicationDefault();
          projectId = process.env.FIREBASE_PROJECT_ID 
            || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID 
            || process.env.GOOGLE_CLOUD_PROJECT 
            || process.env.GCLOUD_PROJECT;
          console.log('✅ Usando credenciales por defecto del entorno');
        }
        
        if (!credential) {
          throw new Error('No se pudieron cargar las credenciales de Firebase Admin');
        }
        
        // Inicializar app con projectId explícito
        const appOptions: any = { credential };
        if (projectId) {
          appOptions.projectId = projectId;
          // Configurar también en variables de entorno para que Firestore las encuentre
          process.env.GOOGLE_CLOUD_PROJECT = projectId;
          process.env.GCLOUD_PROJECT = projectId;
          process.env.FIREBASE_CONFIG = JSON.stringify({ projectId });
        }
        
        admin.initializeApp(appOptions);
        console.log('✅ Firebase Admin inicializado correctamente');
        console.log('🔧 Project ID configurado:', projectId);
      } catch (initError: any) {
        console.error('❌ Error al inicializar Firebase Admin:', initError);
        return NextResponse.json({ 
          error: 'Error de configuración del servidor',
          details: initError.message,
          hint: 'Verifica que el archivo superjf1234-e9cbc-firebase-adminsdk-fbsvc-bb61d6f53d.json exista en la raíz del proyecto'
        }, { status: 500 });
      }
    }

  const db = admin.firestore();
  let batch = db.batch();
  let opsInBatch = 0;
    
  let processed = 0;
  let errors: string[] = [];
  const grades: any[] = [];
  const activitiesMap = new Map<string, any>(); // key por (courseId|subject|type|fecha)

  console.log(`📦 Total de filas a procesar: ${rows.length}`);

    // ===== Documento de progreso (Firestore) =====
    const progressRef = db.doc(`imports/${jobId}`);
    await progressRef.set({
      id: jobId,
      type: 'grades',
      status: 'running',
      year,
      totalRows: rows.length,
      processed: 0,
      activities: 0,
      errors: 0,
      message: 'Iniciando importación de calificaciones...',
      startedAt: admin.firestore.Timestamp.now(),
      updatedAt: admin.firestore.Timestamp.now(),
    }, { merge: true });
    const progressInterval = Math.max(1, Math.floor(rows.length / 20)); // Log cada 5%
    let lastProgressUpdate = Date.now();
    
    // ===== PASO 1: Extraer cursos únicos =====
    console.log('🔍 Extrayendo cursos únicos del CSV...');
    const tempCoursesSet = new Set<string>();
    for (const row of rows) {
      const curso = getColumnValue(row, ['curso', 'course', 'courseid']);
      if (curso) {
        tempCoursesSet.add(toId(curso));
      }
    }
    
    // ===== PASO 2: Crear documentos de curso en Firestore =====
    console.log(`📚 Creando ${tempCoursesSet.size} cursos en Firebase...`);
    let coursesBatch = db.batch();
    let coursesOps = 0;
    for (const courseId of tempCoursesSet) {
      const courseRef = db.doc(`courses/${courseId}`);
      coursesBatch.set(courseRef, {
        id: courseId,
        year,
        createdAt: admin.firestore.Timestamp.now(),
        updatedAt: admin.firestore.Timestamp.now()
      }, { merge: true });
      coursesOps++;
      
      if (coursesOps >= 200) { // Reducido de 450 a 200
        await coursesBatch.commit();
        console.log(`✅ Creados ${coursesOps} cursos...`);
        await new Promise(resolve => setTimeout(resolve, 100)); // Delay entre batches
        coursesBatch = db.batch();
        coursesOps = 0;
      }
    }
    if (coursesOps > 0) await coursesBatch.commit();
    console.log(`✅ Todos los cursos creados en Firebase`);

    // Reporte intermedio de progreso tras crear cursos
    await progressRef.set({
      message: `Cursos preparados (${tempCoursesSet.size}). Importando calificaciones...`,
      updatedAt: admin.firestore.Timestamp.now(),
    }, { merge: true });
    
    // ===== PASO 3: Procesar calificaciones =====
    console.log(`📝 Procesando calificaciones...`);
    // Procesar cada fila
    for (let i = 0; i < rows.length; i++) {
      // Log de progreso cada 5%
      if (i % progressInterval === 0 && i > 0) {
        const percent = Math.floor((i / rows.length) * 100);
        console.log(`⏳ Progreso: ${percent}% (${i}/${rows.length} procesadas, ${processed} guardadas, ${errors.length} errores)`);
      }
      const row = rows[i];
      const rowNumber = i + 2; // +2 por header y índice 0-based

      try {
        // Extraer datos con aliases flexibles
        const nombre = getColumnValue(row, ['nombre', 'student', 'studentname']);
        const rut = getColumnValue(row, ['rut', 'studentid', 'id']);
        const curso = getColumnValue(row, ['curso', 'course', 'courseid']);
        const seccion = getColumnValue(row, ['seccion', 'section', 'sectionid']);
        const asignatura = getColumnValue(row, ['asignatura', 'subject', 'subjectid']);
        const profesor = getColumnValue(row, ['profesor', 'teacher', 'teachername']);
        const fechaStr = getColumnValue(row, ['fecha', 'gradedat', 'date']);
        const tipoStr = getColumnValue(row, ['tipo', 'type']);
        const notaStr = getColumnValue(row, ['nota', 'score']);

        // Debug para primeras filas problemáticas
        if (i < 20 && (!nombre || !rut || !curso || !fechaStr || !notaStr)) {
          const rowAny = row as any;
          console.warn(`⚠️ Fila ${rowNumber} tiene datos incompletos:`, {
            nombre: [nombre, Object.keys(rowAny)],
            rut: [rut, rowAny.RUT],
            curso: [curso, rowAny.Curso],
            fechaStr: [fechaStr, rowAny.Fecha],
            notaStr: [notaStr, rowAny.Nota],
            rowKeys: Object.keys(rowAny),
            rowValues: rowAny
          });
        }

        // Validaciones
        if (!nombre || !rut || !curso || !fechaStr || !notaStr) {
          errors.push(`Fila ${rowNumber}: Faltan campos requeridos (nombre=${nombre||'?'}, rut=${rut||'?'}, curso=${curso||'?'}, fecha=${fechaStr||'?'}, nota=${notaStr||'?'})`);
          continue;
        }

        // Parsear nota
        const score = parseScore(notaStr);
        if (score == null) {
          errors.push(`Fila ${rowNumber}: Nota inválida: ${notaStr}`);
          continue;
        }

        // Parsear fecha
        const gradedAt = parseFlexibleDate(fechaStr);
        if (!gradedAt) {
          errors.push(`Fila ${rowNumber}: Fecha inválida: ${fechaStr}`);
          continue;
        }

        // Normalizar tipo
        const type = ['tarea', 'prueba', 'evaluacion'].includes(tipoStr.toLowerCase())
          ? tipoStr.toLowerCase()
          : 'evaluacion';

        // Generar IDs
        const courseId = toId(curso);
        const docId = toId(rut, courseId, String(+gradedAt));
        const testId = toId(asignatura || 'general', type, String(+gradedAt));

        const now = new Date();

        // ===== Construcción de Activity (una por combinación curso+asignatura+tipo+fecha) =====
        if (asignatura) {
          const actKey = [courseId, toId(asignatura), type, gradedAt.toISOString().slice(0,10)].join('|');
          if (!activitiesMap.has(actKey)) {
            const activityId = toId(asignatura, type, String(+gradedAt));
            const activityDoc = {
              id: activityId,
              taskType: type,
              title: `${type.toUpperCase()} ${asignatura} ${gradedAt.toISOString().slice(0,10)}`,
              subjectId: toId(asignatura),
              subjectName: asignatura,
              courseId,
              sectionId: seccion ? toId(seccion) : null,
              createdAt: admin.firestore.Timestamp.fromDate(now),
              startAt: admin.firestore.Timestamp.fromDate(gradedAt),
              openAt: admin.firestore.Timestamp.fromDate(gradedAt),
              dueDate: admin.firestore.Timestamp.fromDate(gradedAt),
              status: 'completed',
              assignedById: 'system',
              assignedByName: profesor || 'System',
              year,
            };
            activitiesMap.set(actKey, activityDoc);
          }
        }
        
        // Preparar documento
        const gradeDoc = {
          id: docId,
          testId,
          studentId: rut,
          studentName: nombre,
          score,
          courseId,
          sectionId: seccion ? toId(seccion) : null,
          subjectId: asignatura ? toId(asignatura) : null,
          title: `${asignatura || 'Evaluación'} ${gradedAt.toISOString().slice(0, 10)}`,
          gradedAt: admin.firestore.Timestamp.fromDate(gradedAt),
          year,
          type,
          createdAt: admin.firestore.Timestamp.fromDate(now),
          updatedAt: admin.firestore.Timestamp.fromDate(now),
          teacherName: profesor || null,
        };

        // Agregar al batch
  const docRef = db.doc(`courses/${courseId}/grades/${docId}`);
  batch.set(docRef, gradeDoc, { merge: true });
  opsInBatch++;

  // Aplazar escritura de activities hasta el final (después de loop) para agrupar
        
        grades.push(gradeDoc);
        processed++;

        // Firestore batch tiene límite de 500 operaciones - usar lotes más pequeños
        if (opsInBatch >= 200) { // Reducido de 450 a 200 para evitar sobrecarga
          await batch.commit();
          console.log(`✅ Guardadas ${processed}/${rows.length} calificaciones`);
          batch = db.batch();
          opsInBatch = 0;
          
          // Pequeño delay entre batches para no sobrecargar el stream
          await new Promise(resolve => setTimeout(resolve, 50));
          
          // Actualizar progreso solo cada 5 segundos para reducir escrituras
          const now = Date.now();
          if (now - lastProgressUpdate > 5000) {
            await progressRef.set({
              processed,
              errors: errors.length,
              percent: Math.min(100, Math.floor((processed / Math.max(1, rows.length)) * 100)),
              message: `Guardadas ${processed}/${rows.length} calificaciones` ,
              updatedAt: admin.firestore.Timestamp.now(),
            }, { merge: true });
            lastProgressUpdate = now;
          }
        }

      } catch (error: any) {
        errors.push(`Fila ${rowNumber}: ${error.message}`);
        continue;
      }
    }

    // Commit final de calificaciones
    if (opsInBatch > 0) {
      await batch.commit();
      console.log(`✅ Batch final guardado. Total procesado: ${processed} calificaciones`);
      await progressRef.set({
        processed,
        errors: errors.length,
        percent: Math.min(100, Math.floor((processed / Math.max(1, rows.length)) * 100)),
        message: `Procesadas ${processed}/${rows.length} calificaciones. Generando actividades...`,
        updatedAt: admin.firestore.Timestamp.now(),
      }, { merge: true });
    }

    // ===== Escribir actividades (cada una 1 doc) =====
    const activities = Array.from(activitiesMap.values());
    console.log(`🗂 Generando ${activities.length} actividades únicas derivadas de las calificaciones`);
    if (activities.length) {
      let actBatch = db.batch();
      let actOps = 0; let actProcessed = 0;
      for (const activity of activities) {
        const actRef = db.doc(`courses/${activity.courseId}/activities/${activity.id}`);
        actBatch.set(actRef, activity, { merge: true });
        actOps++; actProcessed++;
        if (actOps >= 200) { // Reducido de 450 a 200
          await actBatch.commit();
            console.log(`✅ Guardadas ${actProcessed}/${activities.length} actividades`);
          await new Promise(resolve => setTimeout(resolve, 50)); // Delay entre batches
          actBatch = db.batch();
          actOps = 0;
        }
      }
      if (actOps > 0) await actBatch.commit();
      console.log(`✅ Actividades completadas: ${activities.length}`);
      await progressRef.set({
        activities: activities.length,
        message: `Actividades creadas: ${activities.length}`,
        updatedAt: admin.firestore.Timestamp.now(),
      }, { merge: true });
    }

  console.log(`\n🎉 ===== IMPORTACIÓN COMPLETADA =====`);
  console.log(`   ✅ Calificaciones procesadas: ${processed}`);
  console.log(`   🗂️  Actividades generadas: ${activitiesMap.size}`);
  console.log(`   ❌ Errores encontrados: ${errors.length}`);
  if (errors.length > 0) {
    console.log(`   📋 Primeros errores:`, errors.slice(0, 5));
  }
  console.log(`=====================================\n`);

    // Progreso final en Firestore
    await progressRef.set({
      status: 'completed',
      processed,
      activities: activitiesMap.size,
      errors: errors.length,
      percent: 100,
      message: `Importación completada: ${processed} calificaciones, ${activitiesMap.size} actividades`,
      finishedAt: admin.firestore.Timestamp.now(),
      updatedAt: admin.firestore.Timestamp.now(),
    }, { merge: true });
    // Responder al cliente
    return NextResponse.json({
      success: true,
      processed,
      activities: activitiesMap.size,
      errors: errors.length > 0 ? errors.slice(0, 10) : [],
      totalErrors: errors.length,
      message: `Importadas ${processed} calificaciones y ${activitiesMap.size} actividades a Firebase${errors.length > 0 ? `. Errores: ${errors.length}` : ''}`
    });

  } catch (error: any) {
    console.error('❌ Error en bulk upload:', error);
    try {
      const adminMod = (await import('firebase-admin')).default;
      if (adminMod?.apps?.length) {
        const db = adminMod.firestore();
        const jobId = ((await (async () => { try { const form = await (await request.formData()); return (form.get('jobId') as string) || ''; } catch { return ''; } })()) as string) || `import-grades-error-${Date.now()}`;
        const progressRef = db.doc(`imports/${jobId}`);
        await progressRef.set({
          id: jobId,
          type: 'grades',
          status: 'failed',
          message: error?.message || 'Error desconocido durante la importación',
          updatedAt: adminMod.firestore.Timestamp.now(),
        }, { merge: true });
      }
    } catch {}
    return NextResponse.json(
      { error: error?.message || 'Error al procesar la carga masiva' },
      { status: 500 }
    );
  }
}

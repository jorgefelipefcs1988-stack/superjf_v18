import { NextRequest, NextResponse } from 'next/server';
import { parse } from 'csv-parse/sync';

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
  for (const alias of aliases) {
    const key = Object.keys(row).find(k => norm(k) === alias);
    if (key && row[key]) {
      return String(row[key]).trim();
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

export async function POST(request: NextRequest) {
  try {
    // TODO: Verificar autenticación de admin aquí
    // const auth = request.headers.get('authorization');
    // if (!auth || !verifyAdminToken(auth)) {
    //   return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    // }

    // Obtener archivo del FormData
    const formData = await request.formData();
    const file = formData.get('file') as File;
    const yearParam = formData.get('year') as string;
    
    if (!file) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }

    const year = yearParam ? Number(yearParam) : new Date().getFullYear();
    
    // Leer contenido del archivo
    const text = await file.text();
    console.log(`📁 Archivo recibido: ${file.name} (${(file.size / 1024).toFixed(1)}KB)`);

    // Parsear CSV
    const rows = parse(text, {
      columns: true,
      skip_empty_lines: true,
      bom: true,
      trim: true,
      relax_quotes: true,
      relax_column_count: true,
    });

    console.log(`📊 Filas a procesar: ${rows.length}`);

    // Verificar que hay datos
    if (!rows || rows.length === 0) {
      return NextResponse.json({ error: 'CSV vacío o inválido' }, { status: 400 });
    }

    // Inicializar Firebase Admin
    const admin = (await import('firebase-admin')).default;
    
    if (admin.apps.length === 0) {
      try {
        // Intentar cargar credenciales desde múltiples fuentes
        let credential;
        
        if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
          // Opción 1: JSON completo en variable de entorno
          credential = admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON));
          console.log('✅ Credenciales cargadas desde FIREBASE_SERVICE_ACCOUNT_JSON');
        } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
          // Opción 2: Ruta a archivo JSON
          credential = admin.credential.applicationDefault();
          console.log('✅ Credenciales cargadas desde GOOGLE_APPLICATION_CREDENTIALS');
        } else {
          // Opción 3: Default credentials (para Cloud Run, GCE, etc.)
          credential = admin.credential.applicationDefault();
          console.log('✅ Usando credenciales por defecto del entorno');
        }
        
        admin.initializeApp({ credential });
        console.log('✅ Firebase Admin inicializado correctamente');
      } catch (initError: any) {
        console.error('❌ Error al inicializar Firebase Admin:', initError);
        return NextResponse.json({ 
          error: 'Error de configuración del servidor',
          details: 'Firebase Admin no pudo inicializarse. Verifica las credenciales.',
          hint: 'Configura FIREBASE_SERVICE_ACCOUNT_JSON o GOOGLE_APPLICATION_CREDENTIALS'
        }, { status: 500 });
      }
    }

    const db = admin.firestore();
    const batch = db.batch();
    
    let processed = 0;
    let errors: string[] = [];
    const grades: any[] = [];

    // Procesar cada fila
    for (let i = 0; i < rows.length; i++) {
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

        // Validaciones
        if (!nombre || !rut || !curso || !fechaStr || !notaStr) {
          errors.push(`Fila ${rowNumber}: Faltan campos requeridos`);
          continue;
        }

        // Parsear nota
        const score = Number(String(notaStr).replace(',', '.'));
        if (isNaN(score) || score < 0 || score > 100) {
          errors.push(`Fila ${rowNumber}: Nota inválida: ${notaStr}`);
          continue;
        }

        // Parsear fecha
        const gradedAt = new Date(fechaStr.includes('-') ? fechaStr : fechaStr.replaceAll('/', '-'));
        if (isNaN(gradedAt.getTime())) {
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
        
        grades.push(gradeDoc);
        processed++;

        // Firestore batch tiene límite de 500 operaciones
        if (processed % 500 === 0) {
          await batch.commit();
          console.log(`✅ Guardadas ${processed}/${rows.length} calificaciones`);
        }

      } catch (error: any) {
        errors.push(`Fila ${rowNumber}: ${error.message}`);
        continue;
      }
    }

    // Commit final
    if (processed % 500 !== 0) {
      await batch.commit();
    }

    console.log(`✅ Importación completada: ${processed} registros`);
    
    return NextResponse.json({
      success: true,
      processed,
      errors: errors.length > 0 ? errors.slice(0, 10) : [],
      totalErrors: errors.length,
      message: `Importadas ${processed} calificaciones${errors.length > 0 ? `. Errores: ${errors.length}` : ''}`
    });

  } catch (error: any) {
    console.error('❌ Error en bulk upload:', error);
    return NextResponse.json(
      { error: error.message || 'Error al procesar la carga masiva' },
      { status: 500 }
    );
  }
}

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { getSQLConfig, isSupabaseEnabled, setForceIDB } from './sql-config';

export type GradeRecord = {
  id: string;
  testId: string;
  studentId: string;
  studentName: string;
  score: number;
  courseId: string | null;
  sectionId: string | null;
  subjectId: string | null;
  title: string;
  gradedAt: string; // ISO
  year: number;
  type: 'tarea' | 'prueba' | 'evaluacion';
  createdAt: string;
  updatedAt: string;
};

export class SQLDatabaseService {
  private static _instance: SQLDatabaseService | null = null;
  private client: SupabaseClient | null = null;

  static instance() {
    if (!this._instance) this._instance = new SQLDatabaseService();
    return this._instance;
  }

  connect() {
    if (!isSupabaseEnabled()) return null;
    if (this.client) return this.client;
    const cfg = getSQLConfig();
    this.client = createClient(cfg.supabaseUrl!, cfg.supabaseAnonKey!, {
      auth: { persistSession: false },
      db: { schema: 'public' }
    });
    return this.client;
  }

  async testConnection(): Promise<{ success: boolean; error?: string }>{
    try {
      const client = this.connect();
      if (!client) return { success: false, error: 'Supabase no configurado' };
      // Verificar existencia/permiso de las tablas críticas
      const tables = ['grades', 'attendance', 'activities'];
      const missing: string[] = [];
      const rlsBlocked: string[] = [];

      for (const t of tables) {
        const { error } = await client.from(t).select('id', { head: true, count: 'exact' }).limit(1);
        if (error) {
          const code = (error as any)?.code || '';
          const msg = error.message || String(error);
          // PGRST116 = relation not found (tabla no existe)
          if (code === 'PGRST116' || /relation .* not found/i.test(msg)) {
            missing.push(t);
          // PGRST301/401 = RLS/No autorizado
          } else if (code === 'PGRST301' || code === '401' || /not authorized|rls/i.test(msg)) {
            rlsBlocked.push(t);
          } else {
            // Otro error: reportarlo directamente y detener
            return { success: false, error: `${t}: ${code || 'ERR'}: ${msg}` };
          }
        }
      }

      if (missing.length > 0) {
        return { success: false, error: `Faltan tablas en Supabase: ${missing.join(', ')}. Crea las tablas antes de usar SQL.` };
      }
      if (rlsBlocked.length > 0) {
        return { success: false, error: `RLS bloquea acceso en: ${rlsBlocked.join(', ')}. Ajusta políticas para SELECT/UPSERT con la clave ANON.` };
      }

  // Verificación adicional: columnas requeridas en 'activities' (snake_case)
      // Esto evita errores en tiempo de carga como "Could not find the 'assignedById' column..."
      const requiredActivityCols = [
        'task_type', 'title', 'subject_id', 'subject_name', 'course_id', 'section_id',
        'created_at', 'start_at', 'open_at', 'due_date', 'status', 'assigned_by_id',
        'assigned_by_name', 'year'
      ];
      const missingCols: string[] = [];
      for (const col of requiredActivityCols) {
        const { error } = await client
          .from('activities')
          .select(`id, ${col}`, { head: true, count: 'exact' })
          .limit(1);
        if (error) {
          const msg = error.message || '';
          // PostgREST típicamente devuelve 400 si la columna no existe
          if (/column .* not found|Could not find the '.*' column|does not exist/i.test(msg)) {
            missingCols.push(col);
          } else if (!/(PGRST301|401)/.test((error as any)?.code || '')) {
            // Si es otro error no relacionado con permisos, devolverlo para visibilidad
            return { success: false, error: `activities.${col}: ${(error as any)?.code || 'ERR'}: ${msg}` };
          }
        }
      }
      if (missingCols.length > 0) {
        return {
          success: false,
          error: `La tabla 'activities' no tiene columnas requeridas: ${missingCols.join(', ')}. ` +
                 `Asegúrate de usar snake_case (p. ej., assigned_by_id) y recarga el caché de esquema.`
        };
      }

      // Verificación adicional: columnas requeridas en 'grades' (snake_case)
      const requiredGradesCols = [
        'test_id', 'student_id', 'student_name', 'score', 'course_id', 'section_id',
        'subject_id', 'title', 'graded_at', 'year', 'type', 'created_at', 'updated_at'
      ];
      const missingGradeCols: string[] = [];
      for (const col of requiredGradesCols) {
        const { error } = await client
          .from('grades')
          .select(`id, ${col}`, { head: true, count: 'exact' })
          .limit(1);
        if (error) {
          const msg = error.message || '';
          if (/column .* not found|Could not find the '.*' column|does not exist/i.test(msg)) {
            missingGradeCols.push(col);
          } else if (!/(PGRST301|401)/.test((error as any)?.code || '')) {
            return { success: false, error: `grades.${col}: ${(error as any)?.code || 'ERR'}: ${msg}` };
          }
        }
      }
      if (missingGradeCols.length > 0) {
        return {
          success: false,
          error: `La tabla 'grades' no tiene columnas requeridas: ${missingGradeCols.join(', ')}. ` +
                 `Asegúrate de usar snake_case (course_id, section_id, ...) y recarga el caché de esquema.`
        };
      }

      // Verificación adicional: columnas requeridas en 'attendance' (snake_case)
      const requiredAttendanceCols = [
        'date','course_id','section_id','student_id','status','present','comment','created_at','updated_at','year'
      ];
      const missingAttCols: string[] = [];
      for (const col of requiredAttendanceCols) {
        const { error } = await client
          .from('attendance')
          .select(`id, ${col}`, { head: true, count: 'exact' })
          .limit(1);
        if (error) {
          const msg = error.message || '';
          if (/column .* not found|Could not find the '.*' column|does not exist/i.test(msg)) {
            missingAttCols.push(col);
          } else if (!/(PGRST301|401)/.test((error as any)?.code || '')) {
            return { success: false, error: `attendance.${col}: ${(error as any)?.code || 'ERR'}: ${msg}` };
          }
        }
      }
      if (missingAttCols.length > 0) {
        return {
          success: false,
          error: `La tabla 'attendance' no tiene columnas requeridas: ${missingAttCols.join(', ')}. ` +
                 `Usa snake_case (course_id, section_id, student_id, created_at, updated_at) y recarga el caché.`
        };
      }

      return { success: true };
    } catch (e: any) { return { success: false, error: e?.message || 'error' }; }
  }

  async createTables(): Promise<{ success: boolean; error?: string }>{
    // No podemos crear tablas desde el cliente pública de Supabase; se asume migración en servidor.
    // Retornamos ok para no bloquear el flujo.
    return { success: true };
  }

  async insertGrades(grades: GradeRecord[]) {
    const client = this.connect();
    if (!client) throw new Error('Supabase no configurado');
    // Adaptar a snake_case para el esquema SQL
    const mapGrade = (g: GradeRecord) => ({
      id: g.id,
      test_id: g.testId,
      student_id: g.studentId,
      student_name: g.studentName,
      score: g.score,
      course_id: g.courseId,
      section_id: g.sectionId,
      subject_id: g.subjectId,
      title: g.title,
      graded_at: g.gradedAt,
      year: g.year,
      type: g.type,
      created_at: g.createdAt,
      updated_at: g.updatedAt,
    });
    // Filtro de seguridad: mantener solo claves válidas snake_case
    const allowedKeys = new Set([
      'id', 'test_id', 'student_id', 'student_name', 'score', 'course_id', 'section_id',
      'subject_id', 'title', 'graded_at', 'year', 'type', 'created_at', 'updated_at'
    ]);
    const sanitize = (obj: any) => Object.fromEntries(Object.entries(obj).filter(([k]) => allowedKeys.has(k)));

    // Upsert por lotes de 1000
    const batchSize = 1000;
    for (let i = 0; i < grades.length; i += batchSize) {
      const raw = grades.slice(i, i + batchSize).map(mapGrade);
      const batch = raw.map(sanitize);
      if (i === 0 && batch.length > 0) {
        try {
          // Log de diagnóstico: confirma claves snake_case que se envían a Supabase
          console.log('[SQL] Upsert grades payload sample keys:', Object.keys(batch[0]));
          const hasCamel = Object.keys(batch[0]).some(k => /[A-Z]/.test(k));
          if (hasCamel) {
            console.warn('[SQL] Advertencia: payload de grades contenía claves camelCase; se depuraron a snake_case');
          }
        } catch {}
      }
      const { error } = await client.from('grades').upsert(batch, { onConflict: 'id' });
      if (error) throw error;
    }
    return { success: true, logs: [`📤 Insertados ${grades.length} registros en Supabase`] };
  }

  async getGradesByYear(year: number) {
    const client = this.connect();
    if (!client) throw new Error('Supabase no configurado');
    const { data, error } = await client
      .from('grades')
      .select('*')
      .eq('year', year);
    if (error) throw error;
    const rows = (data || []).map((g: any) => ({
      id: g.id,
      testId: g.test_id,
      studentId: g.student_id,
      studentName: g.student_name,
      score: g.score,
      courseId: g.course_id,
      sectionId: g.section_id,
      subjectId: g.subject_id,
      title: g.title,
      gradedAt: g.graded_at,
      year: g.year,
      type: g.type,
      createdAt: g.created_at,
      updatedAt: g.updated_at,
    })) as GradeRecord[];
    return { grades: rows };
  }

  async deleteGradesByYear(year: number) {
    const client = this.connect();
    if (!client) throw new Error('Supabase no configurado');
    const { count, error } = await client
      .from('grades')
      .delete({ count: 'exact' })
      .eq('year', year);
    if (error) throw error;
    return { success: true, deleted: count || 0 };
  }

  async clearAllData() {
    const client = this.connect();
    if (!client) throw new Error('Supabase no configurado');
    const { count, error } = await client.from('grades').delete({ count: 'exact' }).neq('id', '');
    if (error) throw error;
    return { success: true, logs: [`🗑️ Eliminados ${count || 0} registros de grades`] };
  }

  // Limpiezas globales adicionales
  async clearAllActivities() {
    const client = this.connect();
    if (!client) throw new Error('Supabase no configurado');
    const { count, error } = await client.from('activities').delete({ count: 'exact' }).neq('id', '');
    if (error) throw error;
    return { success: true, logs: [`🗑️ Eliminadas ${count || 0} actividades`] };
  }

  async clearAllAttendance() {
    const client = this.connect();
    if (!client) throw new Error('Supabase no configurado');
    const { count, error } = await client.from('attendance').delete({ count: 'exact' }).neq('id', '');
    if (error) throw error;
    return { success: true, logs: [`🗑️ Eliminados ${count || 0} registros de asistencia`] };
  }

  async countGradesByYear(year: number) {
    const client = this.connect();
    if (!client) throw new Error('Supabase no configurado');
    const { count, error } = await client.from('grades').select('id', { count: 'exact', head: true }).eq('year', year);
    if (error) throw error;
    return { count: count || 0, year };
  }

  async countAllGrades() {
    const client = this.connect();
    if (!client) throw new Error('Supabase no configurado');
    const { count, error } = await client.from('grades').select('id', { count: 'exact', head: true });
    if (error) throw error;
    return { total: count || 0 };
  }
}

export const sqlDatabase = SQLDatabaseService.instance();
 
// Extensiones: actividades académicas (tarea/evaluación/prueba)
export type ActivityRecord = {
  id: string;
  taskType: 'tarea' | 'prueba' | 'evaluacion';
  title: string;
  subjectId: string | null;
  subjectName?: string | null;
  courseId: string | null;
  sectionId: string | null;
  createdAt: string; // ISO
  startAt?: string | null;
  openAt?: string | null;
  dueDate?: string | null;
  status?: string | null;
  assignedById?: string | null;
  assignedByName?: string | null;
  year: number;
};

declare module './sql-database' {
  interface SQLDatabaseService {
    insertActivities(activities: ActivityRecord[]): Promise<{ success: boolean; logs: string[] }>
    getActivitiesByYear(year: number): Promise<{ activities: ActivityRecord[] }>
    deleteActivitiesByYear(year: number): Promise<{ success: boolean; deleted: number }>
    clearAllActivities(): Promise<{ success: boolean; logs: string[] }>
  }
}

SQLDatabaseService.prototype.insertActivities = async function(activities: ActivityRecord[]) {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  const batchSize = 1000;
  for (let i = 0; i < activities.length; i += batchSize) {
    // Mapear a snake_case y sanitizar claves permitidas para evitar fugas camelCase
    const raw = activities.slice(i, i + batchSize).map(a => ({
      id: a.id,
      task_type: a.taskType,
      title: a.title,
      subject_id: a.subjectId,
      subject_name: a.subjectName ?? null,
      course_id: a.courseId,
      section_id: a.sectionId,
      created_at: a.createdAt,
      start_at: a.startAt ?? null,
      open_at: a.openAt ?? null,
      due_date: a.dueDate ?? null,
      status: a.status ?? null,
      assigned_by_id: a.assignedById ?? null,
      assigned_by_name: a.assignedByName ?? null,
      year: a.year,
    }));
    const allowedKeys = new Set([
      'id','task_type','title','subject_id','subject_name','course_id','section_id',
      'created_at','start_at','open_at','due_date','status','assigned_by_id','assigned_by_name','year'
    ]);
    const sanitize = (obj: any) => Object.fromEntries(Object.entries(obj).filter(([k]) => allowedKeys.has(k)));
    const batch = raw.map(sanitize);
    if (i === 0 && batch.length > 0) {
      try {
        console.log('[SQL] Upsert activities payload sample keys:', Object.keys(batch[0]));
        const hasCamel = Object.keys(batch[0]).some(k => /[A-Z]/.test(k));
        if (hasCamel) console.warn('[SQL] Advertencia: payload de activities contenía claves camelCase; se depuraron a snake_case');
      } catch {}
    }
    const { error } = await client.from('activities').upsert(batch, { onConflict: 'id' });
    if (error) throw error;
  }
  return { success: true, logs: [`📤 Insertadas ${activities.length} actividades en Supabase`] };
};

SQLDatabaseService.prototype.getActivitiesByYear = async function(year: number) {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  const { data, error } = await client.from('activities').select('*').eq('year', year);
  if (error) throw error;
  const rows = (data || []).map((a: any) => ({
    id: a.id,
    taskType: a.task_type,
    title: a.title,
    subjectId: a.subject_id,
    subjectName: a.subject_name ?? null,
    courseId: a.course_id,
    sectionId: a.section_id,
    createdAt: a.created_at,
    startAt: a.start_at ?? null,
    openAt: a.open_at ?? null,
    dueDate: a.due_date ?? null,
    status: a.status ?? null,
    assignedById: a.assigned_by_id ?? null,
    assignedByName: a.assigned_by_name ?? null,
    year: a.year,
  })) as ActivityRecord[];
  return { activities: rows };
};

SQLDatabaseService.prototype.deleteActivitiesByYear = async function(year: number) {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  const { count, error } = await client.from('activities').delete({ count: 'exact' }).eq('year', year);
  if (error) throw error;
  return { success: true, deleted: count || 0 };
};

SQLDatabaseService.prototype.clearAllActivities = async function() {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  const { count, error } = await client.from('activities').delete({ count: 'exact' }).neq('id', '');
  if (error) throw error;
  return { success: true, logs: [`🗑️ Eliminadas ${count || 0} actividades`] };
};

// ======================
// Extensiones: Asistencia
// ======================
export type AttendanceRecord = {
  id: string;
  date: string; // ISO
  courseId: string | null;
  sectionId: string | null;
  studentId: string;
  status: 'present' | 'absent' | 'late' | 'excused';
  present?: boolean;
  comment?: string;
  createdAt: string;
  updatedAt: string;
  year: number;
};

declare module './sql-database' {
  interface SQLDatabaseService {
    insertAttendance(records: AttendanceRecord[]): Promise<{ success: boolean; logs: string[] }>;
    getAttendanceByYear(year: number): Promise<{ attendance: AttendanceRecord[] }>;
    deleteAttendanceByYear(year: number): Promise<{ success: boolean; deleted: number }>;
    countAttendanceByYear(year: number): Promise<{ count: number; year: number }>;
    countAllAttendance(): Promise<{ total: number }>;
    deleteAttendanceByDateCourseSection(year: number, ymd: string, courseId: string | null, sectionId: string | null): Promise<{ success: boolean; deleted: number }>;
    clearAllAttendance(): Promise<{ success: boolean; logs: string[] }>;
  }
}

SQLDatabaseService.prototype.insertAttendance = async function(records: AttendanceRecord[]) {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  // Lotes optimizados para máximo rendimiento.
  // Nota: Supabase maneja bien 8k-20k en upsert dependiendo del tamaño del registro; usar 10k como valor seguro.
  const batchSize = 10000;
  for (let i = 0; i < records.length; i += batchSize) {
    const raw = records.slice(i, i + batchSize).map(r => ({
      id: r.id,
      date: r.date,
      course_id: r.courseId,
      section_id: r.sectionId,
      student_id: r.studentId,
      status: r.status,
      present: r.present ?? (r.status === 'present'),
      comment: r.comment ?? null,
      created_at: r.createdAt,
      updated_at: r.updatedAt,
      year: r.year,
    }));
    // Sanitizar: solo columnas snake_case válidas
    const allowed = new Set(['id','date','course_id','section_id','student_id','status','present','comment','created_at','updated_at','year']);
    const sanitize = (o: any) => Object.fromEntries(Object.entries(o).filter(([k]) => allowed.has(k)));
    const batch = raw.map(sanitize);
    if (i === 0 && batch.length > 0) {
      try {
        console.log('[SQL] Upsert attendance payload sample keys:', Object.keys(batch[0]));
        const hasCamel = Object.keys(batch[0]).some(k => /[A-Z]/.test(k));
        if (hasCamel) console.warn('[SQL] Advertencia: payload de attendance tenía camelCase; se depuró a snake_case');
      } catch {}
    }
    const { error } = await client.from('attendance').upsert(batch, { 
      onConflict: 'id',
      count: 'exact'
    });
    if (error) throw error;
  }
  return { success: true, logs: [`📤 Insertados ${records.length} registros de asistencia en Supabase (optimizado)`] };
};

SQLDatabaseService.prototype.getAttendanceByYear = async function(year: number) {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  const { data, error } = await client.from('attendance').select('*').eq('year', year);
  if (error) throw error;
  const rows = (data || []).map((r: any) => ({
    id: r.id,
    date: r.date,
    courseId: r.course_id,
    sectionId: r.section_id,
    studentId: r.student_id,
    status: r.status,
    present: r.present,
    comment: r.comment ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    year: r.year,
  })) as AttendanceRecord[];
  return { attendance: rows };
};

SQLDatabaseService.prototype.deleteAttendanceByYear = async function(year: number) {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  // Borrado directo y contabilizado en una sola operación
  const { count, error } = await client
    .from('attendance')
    .delete({ count: 'exact' })
    .eq('year', year);
  if (error) throw error;
  return { success: true, deleted: count || 0 };
};

SQLDatabaseService.prototype.countAttendanceByYear = async function(year: number) {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  const { count, error } = await client.from('attendance').select('id', { count: 'exact', head: true }).eq('year', year);
  if (error) throw error;
  return { count: count || 0, year };
};

SQLDatabaseService.prototype.countAllAttendance = async function() {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  const { count, error } = await client.from('attendance').select('id', { count: 'exact', head: true });
  if (error) throw error;
  return { total: count || 0 };
};

SQLDatabaseService.prototype.deleteAttendanceByDateCourseSection = async function(year: number, ymd: string, courseId: string | null, sectionId: string | null) {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  const datePrefix = String(ymd).slice(0, 10);
  // Filtrar por rango de fecha del día para cubrir posibles tiempos
  const from = `${datePrefix}T00:00:00.000Z`;
  const to = `${datePrefix}T23:59:59.999Z`;
  let query = client.from('attendance').delete({ count: 'exact' }).eq('year', year).gte('date', from).lte('date', to);
  if (courseId != null) query = query.eq('course_id', courseId);
  if (sectionId != null) query = query.eq('section_id', sectionId);
  const { count, error } = await query;
  if (error) throw error;
  return { success: true, deleted: count || 0 };
};

SQLDatabaseService.prototype.clearAllAttendance = async function() {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  const { count, error } = await client.from('attendance').delete({ count: 'exact' }).neq('id', '');
  if (error) throw error;
  return { success: true, logs: [`🗑️ Eliminados ${count || 0} registros de attendance`] };
};

// ======================
// Extensiones: Estadísticas Precomputadas
// ======================
export type StatsKPIYear = {
  year: number;
  total_students: number;
  active_students: number;
  total_courses: number;
  active_courses: number;
  total_grades: number;
  average_grade: number;
  total_attendance_records: number;
  attendance_rate: number;
  last_updated: string;
};

export type StatsAttendanceMonthly = {
  year: number;
  month: number;
  attendance_rate: number;
  total_records: number;
  present_count: number;
  absent_count: number;
  late_count: number;
  excused_count: number;
  last_updated: string;
};

export type StatsAttendanceSection = {
  year: number;
  course_id: string;
  section_id: string;
  attendance_rate: number;
  total_records: number;
  present_count: number;
  absent_count: number;
  late_count: number;
  excused_count: number;
  last_updated: string;
};

declare module './sql-database' {
  interface SQLDatabaseService {
    // Métodos de lectura de estadísticas precomputadas
    getKPIsByYear(year: number): Promise<StatsKPIYear | null>;
    getAttendanceMonthly(year: number): Promise<StatsAttendanceMonthly[]>;
    getAttendanceSectionAgg(year: number): Promise<StatsAttendanceSection[]>;
    
    // Métodos de refreso de estadísticas
    refreshAttendanceStatsForYear(year: number): Promise<{ success: boolean; logs: string[] }>;
    refreshGradesKpisForYear(year: number): Promise<{ success: boolean; logs: string[] }>;
    refreshAllStatsForYear(year: number): Promise<{ success: boolean; logs: string[] }>;
  }
}

SQLDatabaseService.prototype.getKPIsByYear = async function(year: number): Promise<StatsKPIYear | null> {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  
  const { data, error } = await client
    .from('stats_kpis_year')
    .select('*')
    .eq('year', year)
    .single();
  
  if (error) {
    if (error.code === 'PGRST116') return null; // No rows found
    throw error;
  }
  
  return data as StatsKPIYear;
};

SQLDatabaseService.prototype.getAttendanceMonthly = async function(year: number): Promise<StatsAttendanceMonthly[]> {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  
  const { data, error } = await client
    .from('stats_attendance_monthly')
    .select('*')
    .eq('year', year)
    .order('month', { ascending: true });
  
  if (error) throw error;
  
  return (data || []) as StatsAttendanceMonthly[];
};

SQLDatabaseService.prototype.getAttendanceSectionAgg = async function(year: number): Promise<StatsAttendanceSection[]> {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  
  const { data, error } = await client
    .from('stats_attendance_section')
    .select('*')
    .eq('year', year)
    .order('course_id', { ascending: true });
  
  if (error) throw error;
  
  return (data || []) as StatsAttendanceSection[];
};

SQLDatabaseService.prototype.refreshAttendanceStatsForYear = async function(year: number): Promise<{ success: boolean; logs: string[] }> {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  
  try {
    // Llamar función SQL para refrescar estadísticas de asistencia
    const { data, error } = await client.rpc('refresh_attendance_stats_for_year', { target_year: year });
    
    if (error) throw error;
    
    return { 
      success: true, 
      logs: [`📊 Estadísticas de asistencia refrescadas para el año ${year}`] 
    };
  } catch (error) {
    throw new Error(`Error refrescando estadísticas de asistencia: ${error}`);
  }
};

SQLDatabaseService.prototype.refreshGradesKpisForYear = async function(year: number): Promise<{ success: boolean; logs: string[] }> {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  
  try {
    // Llamar función SQL para refrescar KPIs de calificaciones
    const { data, error } = await client.rpc('refresh_grades_kpis_for_year', { target_year: year });
    
    if (error) throw error;
    
    return { 
      success: true, 
      logs: [`📊 KPIs de calificaciones refrescados para el año ${year}`] 
    };
  } catch (error) {
    throw new Error(`Error refrescando KPIs de calificaciones: ${error}`);
  }
};

SQLDatabaseService.prototype.refreshAllStatsForYear = async function(year: number): Promise<{ success: boolean; logs: string[] }> {
  const client = this.connect();
  if (!client) throw new Error('Supabase no configurado');
  
  try {
    // Llamar función SQL para refrescar todas las estadísticas
    const { data, error } = await client.rpc('refresh_all_stats_for_year', { target_year: year });
    
    if (error) throw error;
    
    return { 
      success: true, 
      logs: [`📊 Todas las estadísticas refrescadas para el año ${year}`] 
    };
  } catch (error) {
    throw new Error(`Error refrescando todas las estadísticas: ${error}`);
  }
};

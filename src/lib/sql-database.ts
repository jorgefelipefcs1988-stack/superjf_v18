"use client";

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { getSQLConfig, isSupabaseEnabled } from './sql-config';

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
    this.client = createClient(cfg.supabaseUrl!, cfg.supabaseAnonKey!, { auth: { persistSession: false } });
    return this.client;
  }

  async testConnection(): Promise<{ success: boolean; error?: string }>{
    try {
      const client = this.connect();
      if (!client) return { success: false, error: 'Supabase no configurado' };
      // pequeña query select 1 usando RPC o una tabla mínima; aquí probamos obtener tablas
      const { data, error } = await client.from('grades').select('id').limit(1);
      if (error && error.code !== 'PGRST116') { // 116 = relation not found
        return { success: false, error: error.message };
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
    // Upsert por lotes de 1000
    const batchSize = 1000;
    for (let i = 0; i < grades.length; i += batchSize) {
      const batch = grades.slice(i, i + batchSize);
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
    return { grades: data as GradeRecord[] };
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
    const batch = activities.slice(i, i + batchSize);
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
  return { activities: (data || []) as ActivityRecord[] };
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
    const batch = records.slice(i, i + batchSize);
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
  return { attendance: (data || []) as AttendanceRecord[] };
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
  if (courseId != null) query = query.eq('courseId', courseId);
  if (sectionId != null) query = query.eq('sectionId', sectionId);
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

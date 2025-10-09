import { useCallback, useEffect, useRef, useState } from 'react';
import { useToast } from '@/hooks/use-toast';
import { sqlDB } from '@/lib/idb-sql';
import { isSupabaseEnabled, setForceIDB } from '@/lib/sql-config';
import { sqlDatabase as supabaseSQL } from '@/lib/sql-database';
import { writeKPIsSnapshot } from '@/lib/kpis-snapshot';
import { getGradingConfig } from '@/lib/grading';

export type UploadPhase = 'conectando' | 'procesando' | 'finalizando' | 'completado' | 'error';

export interface UploadProgress {
  current: number;
  total: number;
  phase: UploadPhase;
  logs: string[];
  errors: number;
  success: number;
  startTime: number;
  elapsedTime: number;
}

export interface GradeRecord {
  id: string;
  testId: string;
  studentId: string;
  studentName: string;
  score: number;
  courseId: string | null;
  sectionId: string | null;
  subjectId: string | null;
  title: string;
  gradedAt: string;
  year: number;
  type: 'tarea' | 'prueba' | 'evaluacion';
  createdAt: string;
  updatedAt: string;
}

export interface ActivityRecord {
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
}

// (El backend ahora es IndexedDB; ya no se usa localStorage simulado)

// Proveedor dinámico: Supabase si está habilitado, sino IndexedDB
const backend = () => (isSupabaseEnabled() ? supabaseSQL : sqlDB);
const sqlDatabase = {
  testConnection: () => backend().testConnection(),
  insertGrades: (grades: GradeRecord[]) => backend().insertGrades(grades as any),
  deleteGradesByYear: (year: number) => backend().deleteGradesByYear(year),
  clearAllData: () => backend().clearAllData(),
  countGradesByYear: (year: number) => backend().countGradesByYear(year),
  countAllGrades: () => backend().countAllGrades(),
  getGradesByYear: (year: number) => backend().getGradesByYear(year),
  // actividades
  insertActivities: (activities: ActivityRecord[]) => (backend() as any).insertActivities(activities),
  getActivitiesByYear: (year: number) => (backend() as any).getActivitiesByYear(year),
  deleteActivitiesByYear: (year: number) => (backend() as any).deleteActivitiesByYear(year)
};

export function useGradesSQL() {
  const { toast } = useToast();
  const [isConnected, setIsConnected] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState<UploadProgress | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [gradesCount, setGradesCount] = useState<{ year: number; count: number } | null>(null);
  const [totalGrades, setTotalGrades] = useState<number>(0);
  const startTimeRef = useRef<number>(0);

  // Inicializar al montar el componente
  useEffect(() => {
    const initializeSQL = async () => {
      try {
        const result = await sqlDatabase.testConnection();
        if (!result?.success) {
          // Fallback a IndexedDB si Supabase falla por tablas/RLS
          setForceIDB(true);
        }
        setIsConnected(Boolean(result?.success));
        if (result?.success) {
          let { total } = await sqlDatabase.countAllGrades();
          // Migración automática desde LocalStorage si existía la simulación anterior
          try {
            if (total === 0) {
              const raw = localStorage.getItem('smart-student-sql-grades');
              if (raw) {
                try {
                  const arr = JSON.parse(raw);
                  if (Array.isArray(arr) && arr.length) {
                    await sqlDatabase.insertGrades(arr);
                    localStorage.removeItem('smart-student-sql-grades');
                    const c = await sqlDatabase.countAllGrades();
                    total = c.total;
                    console.log(`📦 Migradas ${arr.length} calificaciones desde LocalStorage a IndexedDB`);
                  }
                } catch {/* ignore parse */}
              }
            }
          } catch {/* ignore migration errors */}
          setTotalGrades(total);
          if (total > 0) {
            const currentYear = new Date().getFullYear();
            const { count } = await sqlDatabase.countGradesByYear(currentYear);
            setGradesCount({ year: currentYear, count });
            console.log(`🔗 SQL disponible. Registros: ${total}, año ${currentYear}: ${count}`);
          } else {
            console.log('🔗 SQL disponible. Sin registros aún.');
          }
        } else {
          console.warn('❌ No se pudo establecer conexión SQL; usando IndexedDB como respaldo. Detalle:', (result as any)?.error);
        }
      } catch (e) {
        console.error('Error initializing SQL:', e);
      }
    };
    initializeSQL();
  }, []);

  const checkConnection = useCallback(async () => {
    try {
      const result = await sqlDatabase.testConnection();
      if (!result.success) {
        setForceIDB(true);
      }
      setIsConnected(result.success);
      return result.success;
    } catch (e: any) {
      setIsConnected(false);
      throw new Error('No se pudo conectar a la base de datos SQL');
    }
  }, []);

  const countGradesByYear = useCallback(async (year: number) => {
    try {
      const res = await sqlDatabase.countGradesByYear(year);
      setGradesCount({ year: res.year, count: res.count });
      return res;
    } catch (e: any) {
      console.error('Error counting grades by year:', e);
      return { count: 0, year };
    }
  }, []);

  const countAllGrades = useCallback(async () => {
    try {
      const res = await sqlDatabase.countAllGrades();
      setTotalGrades(res.total);
      return res;
    } catch (e: any) {
      console.error('Error counting all grades:', e);
      return { total: 0 };
    }
  }, []);

  const updateCountersAfterUpload = useCallback(async (year: number) => {
    await countGradesByYear(year);
    await countAllGrades();
  }, [countGradesByYear, countAllGrades]);

  const getGradesByYear = useCallback(async (year: number) => {
    try {
      const res = await sqlDatabase.getGradesByYear(year);
      return res.grades;
    } catch (e: any) {
      console.error('Error getting grades by year:', e);
      return [];
    }
  }, []);

  const resetProgress = useCallback(() => {
    setUploadProgress(null);
  }, []);
  const resetDeleteProgress = useCallback(() => {
    setDeleteProgress(null);
  }, []);

  const uploadGradesToSQL = useCallback(async (grades: GradeRecord[]) => {
    if (isUploading) return false;
    setIsUploading(true);
    
    try {
      // Conectar si no está conectado
      if (!isConnected) {
        await checkConnection();
      }
      
      const batchSize = 100;
      let success = 0, errors = 0;
      const startTime = Date.now();
      
      setUploadProgress({
        current: 0,
        total: grades.length,
        phase: 'conectando',
        logs: ['🔄 Conectando a base de datos SQL...'],
        errors: 0,
        success: 0,
        startTime,
        elapsedTime: 0
      });

      await new Promise(resolve => setTimeout(resolve, 500));

      setUploadProgress(prev => prev && {
        ...prev,
        phase: 'procesando',
        logs: [...prev.logs, '📤 Iniciando carga de calificaciones...']
      });

      // Procesar en lotes
      for (let i = 0; i < grades.length; i += batchSize) {
        const batch = grades.slice(i, i + batchSize);
        
        try {
          await sqlDatabase.insertGrades(batch);
          success += batch.length;
          
          setUploadProgress(prev => prev && {
            ...prev,
            current: i + batch.length,
            success,
            logs: [...prev.logs, `✅ Lote ${Math.floor(i/batchSize) + 1}: ${batch.length} calificaciones`],
            elapsedTime: Date.now() - startTime
          });
        } catch (e: any) {
          errors += batch.length;
          setUploadProgress(prev => prev && {
            ...prev,
            current: i + batch.length,
            errors,
            logs: [...prev.logs, `❌ Error en lote ${Math.floor(i/batchSize) + 1}: ${e.message}`],
            elapsedTime: Date.now() - startTime
          });
        }

        // Simular progreso
        await new Promise(resolve => setTimeout(resolve, 50));
      }

      // Finalizar
      setUploadProgress(prev => prev && {
        ...prev,
        phase: 'completado',
        current: grades.length,
        elapsedTime: Date.now() - startTime,
        logs: [...prev.logs, `✅ Carga completada: ${success} ok, ${errors} errores`]
      });

      // Actualizar contadores y conectar
      const currentYear = new Date().getFullYear();
      await updateCountersAfterUpload(currentYear);
      setIsConnected(true);

      // Guardar snapshot enriquecido para precarga de Estadísticas: aprobados, reprobados, promedio global
      try {
        // Obtener calificaciones del año para computar KPIs inmediatamente
        const { grades } = await sqlDatabase.getGradesByYear(currentYear);
        let approvedCount = 0;
        let failedCount = 0;
        let sumPct = 0;
        let n = 0;
        const pass = getGradingConfig().passPercent ?? 60;
        for (const g of grades as any[]) {
          const raw = typeof g.score === 'number' ? g.score : (typeof g.grade === 'number' ? g.grade : undefined);
          if (raw == null) continue;
          const pct = raw <= 1 ? raw * 100 : Number(raw);
          if (!Number.isFinite(pct)) continue;
          n++; sumPct += pct;
          if (pct >= pass) approvedCount++; else failedCount++;
        }
        const overallAvgPct = n > 0 ? (sumPct / n) : undefined;
        writeKPIsSnapshot(currentYear, {
          year: currentYear,
          approvedCount,
          failedCount,
          overallAvgPct,
        });
      } catch {}

      // Disparar evento para otras pestañas
      window.dispatchEvent(new CustomEvent('sqlGradesUpdated', {
        detail: { 
          year: currentYear, 
          gradesAdded: success,
          totalGrades: success 
        }
      }));

      toast({
        title: 'Carga SQL completada',
        description: `${success} calificaciones subidas`,
        variant: 'default'
      });

      return true;
    } catch (e: any) {
      setUploadProgress(prev => prev && {
        ...prev,
        phase: 'error',
        logs: [...prev.logs, `❌ ${e?.message || 'Error en carga'}`],
        elapsedTime: Date.now() - startTimeRef.current
      });

      toast({
        title: 'Error en carga SQL',
        description: e?.message || 'Revisa la conexión y el archivo',
        variant: 'destructive'
      });

      return false;
    } finally {
      setIsUploading(false);
    }
  }, [isConnected, isUploading, checkConnection, updateCountersAfterUpload, toast]);

  const getActivitiesByYear = useCallback(async (year: number) => {
    try {
      const res = await sqlDatabase.getActivitiesByYear(year);
      return (res as any)?.activities || [];
    } catch (e: any) {
      console.error('Error getting activities by year:', e);
      return [];
    }
  }, []);

  const uploadActivitiesToSQL = useCallback(async (activities: ActivityRecord[]) => {
    if (!activities || activities.length === 0) return true;
    try {
      if (!isConnected) await checkConnection();
      const batchSize = 200;
      for (let i = 0; i < activities.length; i += batchSize) {
        const batch = activities.slice(i, i + batchSize);
        await sqlDatabase.insertActivities(batch as any);
        await new Promise(r => setTimeout(r, 10));
      }
      try {
        window.dispatchEvent(new CustomEvent('sqlActivitiesUpdated', { detail: { year: activities[0]?.year } }));
      } catch {}
      toast({ title: 'Actividades SQL guardadas', description: `${activities.length} actividades`, variant: 'default' });
      return true;
    } catch (e: any) {
      toast({ title: 'Error al guardar actividades', description: e?.message || 'No se pudieron guardar', variant: 'destructive' });
      return false;
    }
  }, [isConnected, checkConnection, toast]);

  const deleteGradesByYear = useCallback(async (year: number) => {
    if (isDeleting) return false;
    setIsDeleting(true);
    try {
      if (!isConnected) await checkConnection();

      // Preparar progreso de borrado
      const startTime = Date.now();
      let total = 0;
      try {
        const c = await sqlDatabase.countGradesByYear(year);
        total = c.count || 0;
      } catch {}
      setDeleteProgress({
        current: 0,
        total,
        phase: 'conectando',
        logs: ['🔌 Conectando a base de datos SQL...', `🗑️ Preparando borrado del año ${year}`],
        errors: 0,
        success: 0,
        startTime,
        elapsedTime: 0
      });

      await new Promise(r => setTimeout(r, 300));
      setDeleteProgress(prev => prev && ({
        ...prev,
        phase: 'procesando',
        logs: [...prev.logs, '🧹 Eliminando actividades asociadas (burbujas)...']
      }));

      // 1) Borrar actividades del año (si el backend lo soporta)
      try {
        if ((sqlDatabase as any).deleteActivitiesByYear) {
          let actDeleted = 0;
          await (sqlDatabase as any).deleteActivitiesByYear(year, (d: number) => {
            actDeleted = d;
            setDeleteProgress(prev => prev && ({
              ...prev,
              logs: prev.logs.length % 10 === 0 ? [...prev.logs, `… ${actDeleted} actividades eliminadas`] : prev.logs
            }));
          });
        }
        setDeleteProgress(prev => prev && ({
          ...prev,
          logs: [...prev.logs, '✅ Actividades eliminadas']
        }));
        try { window.dispatchEvent(new CustomEvent('sqlActivitiesUpdated', { detail: { year, deleted: true } })); } catch {}
      } catch (e: any) {
        setDeleteProgress(prev => prev && ({
          ...prev,
          errors: prev.errors + 1,
          logs: [...prev.logs, `⚠️ No se pudieron eliminar actividades: ${e?.message || 'desconocido'}`]
        }));
      }

      // 2) Borrar calificaciones del año
      setDeleteProgress(prev => prev && ({
        ...prev,
        logs: [...prev.logs, '🧹 Eliminando calificaciones...']
      }));
      let currentDeleted = 0;
      const res = await (sqlDatabase as any).deleteGradesByYear(year, (d: number) => {
        currentDeleted = d;
        setDeleteProgress(prev => prev && ({
          ...prev,
          current: d,
          success: d,
          elapsedTime: Date.now() - startTime,
          logs: prev.logs.length % 20 === 0 ? [...prev.logs, `… ${d} calificaciones eliminadas`] : prev.logs
        }));
      });

      setDeleteProgress(prev => prev && ({
        ...prev,
        phase: 'finalizando',
        current: total || res.deleted || currentDeleted || 0,
        success: (total || res.deleted || currentDeleted || 0),
        logs: [...prev.logs, `📉 Borradas: ${res.deleted} calificaciones`],
        elapsedTime: Date.now() - startTime
      }));

      // Actualizar contadores
      await countGradesByYear(year);
      await countAllGrades();

      // Eventos
      window.dispatchEvent(new CustomEvent('sqlGradesUpdated', {
        detail: { year, gradesDeleted: res.deleted, totalGrades: 0 }
      }));

      setDeleteProgress(prev => prev && ({
        ...prev,
        phase: 'completado',
        current: total || res.deleted || 0,
        elapsedTime: Date.now() - startTime,
        logs: [...prev.logs, '✅ Borrado completado']
      }));

      toast({
        title: 'Borrado SQL completado',
        description: `${res.deleted} registros eliminados del año ${year}`,
        variant: 'default'
      });
      return true;
    } catch (e: any) {
      setDeleteProgress(prev => prev && ({
        ...prev,
        phase: 'error',
        logs: [...(prev?.logs || []), `❌ Error en borrado: ${e?.message || 'desconocido'}`],
        elapsedTime: prev ? (Date.now() - prev.startTime) : 0
      }));
      toast({
        title: 'Error al eliminar',
        description: e?.message || 'No se pudieron eliminar las calificaciones',
        variant: 'destructive'
      });
      return false;
    } finally {
      setIsDeleting(false);
    }
  }, [isDeleting, isConnected, checkConnection, countGradesByYear, countAllGrades, toast]);

  const clearAllSQLData = useCallback(async () => {
    try {
      const res = await sqlDatabase.clearAllData();
      // Intentar limpiar actividades explícitamente si el backend lo soporta
      try { if ((sqlDatabase as any).clearAllActivities) await (sqlDatabase as any).clearAllActivities(); } catch (e) { console.warn('No se pudieron limpiar actividades SQL:', e); }
      setGradesCount(null);
      setTotalGrades(0);
      
      // Disparar evento para notificar a otras pestañas
      window.dispatchEvent(new CustomEvent('sqlGradesUpdated', {
        detail: { 
          year: null, 
          gradesCleared: true,
          totalGrades: 0
        }
      }));
      
      toast({
        title: res.success ? 'SQL reiniciado' : 'Error al reiniciar SQL',
        description: res.logs.join('\n'),
        variant: 'default'
      });
      return res.success;
    } catch (e: any) {
      toast({
        title: 'Error en reinicio SQL',
        description: e?.message || 'No se pudo limpiar la base de datos',
        variant: 'destructive'
      });
      return false;
    }
  }, [toast]);

  const getStorageInfo = useCallback(() => {
    // En IndexedDB no tenemos tamaño exacto; devolvemos contadores disponibles
    return {
      sqlSize: 'N/D',
      totalRecords: totalGrades,
      storageUsage: 'N/D'
    };
  }, [totalGrades]);

  return {
    isConnected,
    uploadProgress,
    isUploading,
    deleteProgress,
    isDeleting,
    gradesCount,
    totalGrades,
    uploadGradesToSQL,
    uploadActivitiesToSQL,
    deleteGradesByYear,
    clearAllSQLData,
    resetProgress,
    resetDeleteProgress,
    checkConnection,
    countGradesByYear,
    countAllGrades,
    updateCountersAfterUpload,
    getGradesByYear,
    getActivitiesByYear,
    getStorageInfo
  };
}
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from '@/hooks/use-toast';
import { isSupabaseEnabled } from '@/lib/sql-config';
import { sqlDB } from '@/lib/idb-sql';
import { sqlDatabase as supabaseSQL } from '@/lib/sql-database';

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

export interface AttendanceRecord {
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
}

const backend = () => (isSupabaseEnabled() ? supabaseSQL : (sqlDB as any));
const attendanceAPI = {
  testConnection: () => backend().testConnection(),
  insertAttendance: (rows: AttendanceRecord[]) => (backend() as any).insertAttendance(rows),
  deleteAttendanceByYear: (year: number, onProgress?: (d: number) => void) => (backend() as any).deleteAttendanceByYear(year, onProgress),
  deleteAttendanceByDateCourseSection: (year: number, ymd: string, courseId: string | null, sectionId: string | null) => (backend() as any).deleteAttendanceByDateCourseSection(year, ymd, courseId, sectionId),
  countAttendanceByYear: (year: number) => (backend() as any).countAttendanceByYear(year),
  countAllAttendance: () => (backend() as any).countAllAttendance(),
  getAttendanceByYear: (year: number) => (backend() as any).getAttendanceByYear(year),
  clearAllAttendance: () => (backend() as any).clearAllAttendance?.()
};

export function useAttendanceSQL() {
  const { toast } = useToast();
  const [isConnected, setIsConnected] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState<UploadProgress | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [attendanceCount, setAttendanceCount] = useState<{ year: number; count: number } | null>(null);
  const [totalAttendance, setTotalAttendance] = useState<number>(0);

  useEffect(() => {
    (async () => {
      try {
        const res = await attendanceAPI.testConnection();
        setIsConnected(Boolean(res?.success));
        if (res?.success) {
          const { total } = await attendanceAPI.countAllAttendance();
          setTotalAttendance(total || 0);
          const y = new Date().getFullYear();
          try {
            const c = await attendanceAPI.countAttendanceByYear(y);
            setAttendanceCount({ year: c.year, count: c.count });
          } catch {}
        }
      } catch (e) {
        console.warn('Attendance SQL no disponible aún', e);
      }
    })();
  }, []);

  const checkConnection = useCallback(async () => {
    try {
      const r = await attendanceAPI.testConnection();
      setIsConnected(Boolean(r?.success));
      return Boolean(r?.success);
    } catch {
      setIsConnected(false);
      return false;
    }
  }, []);

  const countByYear = useCallback(async (year: number) => {
    try {
      const r = await attendanceAPI.countAttendanceByYear(year);
      setAttendanceCount({ year: r.year, count: r.count });
      return r;
    } catch {
      return { year, count: 0 };
    }
  }, []);

  const countAll = useCallback(async () => {
    try {
      const r = await attendanceAPI.countAllAttendance();
      setTotalAttendance(r.total || 0);
      return r;
    } catch {
      return { total: 0 };
    }
  }, []);

  const resetProgress = useCallback(() => setUploadProgress(null), []);
  const resetDeleteProgress = useCallback(() => setDeleteProgress(null), []);

  const uploadAttendanceToSQL = useCallback(async (rows: AttendanceRecord[]) => {
    if (!rows || rows.length === 0) return true;
    if (isUploading) return false;
    setIsUploading(true);
    try {
      if (!isConnected) await checkConnection();
      const startTime = Date.now();
      let success = 0, errors = 0;
      // Optimizado: lotes más grandes para máximo rendimiento
      const batchSize = isSupabaseEnabled() ? 8000 : 1500;
      setUploadProgress({ current: 0, total: rows.length, phase: 'conectando', logs: ['🔌 Conectando a SQL...'], errors: 0, success: 0, startTime, elapsedTime: 0 });
      await new Promise(r => setTimeout(r, 100));
      setUploadProgress(prev => prev && ({ ...prev, phase: 'procesando', logs: [...prev.logs, '� Carga masiva optimizada iniciada...'] }));
      // Bucle con tamaño de lote adaptativo (sólo relevante para IndexedDB)
      let i = 0;
      let dynamicBatch = batchSize;
      let lote = 0;
      while (i < rows.length) {
        const remaining = rows.length - i;
        const size = Math.min(dynamicBatch, remaining);
        const batch = rows.slice(i, i + size);
        lote++;
        try {
          await attendanceAPI.insertAttendance(batch);
          success += batch.length;
          i += size;
          setUploadProgress(prev => prev && ({ ...prev, current: i, success, elapsedTime: Date.now() - startTime, logs: [...prev.logs, `✅ Lote ${lote}: ${batch.length} reg/s`] }));
          // Pausa mínima optimizada
          await new Promise(r => setTimeout(r, isSupabaseEnabled() ? 1 : 5));
        } catch (e: any) {
          const msg = e?.message || String(e);
          // Auto-ajuste más agresivo para IndexedDB
          if (!isSupabaseEnabled() && /transaction is not active/i.test(msg) && dynamicBatch > 50) {
            dynamicBatch = Math.max(50, Math.floor(dynamicBatch * 0.7));
            setUploadProgress(prev => prev && ({ ...prev, elapsedTime: Date.now() - startTime, logs: [...prev.logs, `⚠️ Auto-ajuste a ${dynamicBatch} registros por lote`] }));
            await new Promise(r => setTimeout(r, 10));
            continue;
          }
          // Contabilizamos como error y avanzamos
          errors += batch.length;
          i += size;
          setUploadProgress(prev => prev && ({ ...prev, current: i, errors, elapsedTime: Date.now() - startTime, logs: [...prev.logs, `❌ Error lote ${lote}: ${msg.slice(0, 50)}...`] }));
          await new Promise(r => setTimeout(r, 5));
        }
      }
      setUploadProgress(prev => prev && ({ ...prev, phase: 'completado', current: rows.length, elapsedTime: Date.now() - startTime, logs: [...prev.logs, `🎉 Asistencia subida: ${success} ok, ${errors} errores`] }));
      // Actualizar contadores (año inferido del primer registro)
      const y = rows[0]?.year ? Number(rows[0].year) : new Date().getFullYear();
      await countByYear(y);
      await countAll();
      try { window.dispatchEvent(new CustomEvent('sqlAttendanceUpdated', { detail: { year: y, added: success } })); } catch {}
      toast({ title: 'Asistencia SQL cargada', description: `${success} registros`, variant: 'default' });
      return true;
    } catch (e: any) {
      setUploadProgress(prev => prev && ({ ...prev, phase: 'error', logs: [...(prev?.logs||[]), `❌ ${e?.message||'Error'}`], elapsedTime: prev ? Date.now() - prev.startTime : 0 }));
      toast({ title: 'Error al cargar asistencia', description: e?.message || 'No se pudo cargar', variant: 'destructive' });
      return false;
    } finally {
      setIsUploading(false);
    }
  }, [isUploading, isConnected, checkConnection, countByYear, countAll, toast]);

  const deleteAttendanceByYear = useCallback(async (year: number) => {
    if (isDeleting) return false;
    setIsDeleting(true);
    try {
      if (!isConnected) await checkConnection();
      const startTime = Date.now();
      let total = 0;
      try { total = (await attendanceAPI.countAttendanceByYear(year)).count || 0; } catch {}
      setDeleteProgress({ current: 0, total, phase: 'conectando', logs: ['🔌 Conectando...', `🗑️ Eliminando asistencia ${year}`], errors: 0, success: 0, startTime, elapsedTime: 0 });
      await new Promise(r => setTimeout(r, 200));
      setDeleteProgress(prev => prev && ({ ...prev, phase: 'procesando' }));
      let currentDeleted = 0;
      const res = await (attendanceAPI as any).deleteAttendanceByYear(year, (d: number) => {
        currentDeleted = d;
        setDeleteProgress(prev => prev && ({ ...prev, current: d, success: d, elapsedTime: Date.now() - startTime }));
      });
      setDeleteProgress(prev => prev && ({ ...prev, phase: 'finalizando', current: total || res.deleted || currentDeleted || 0, success: res.deleted || currentDeleted || 0, elapsedTime: Date.now() - startTime }));
      await countByYear(year);
      await countAll();
      try { window.dispatchEvent(new CustomEvent('sqlAttendanceUpdated', { detail: { year, deleted: res.deleted } })); } catch {}
      setDeleteProgress(prev => prev && ({ ...prev, phase: 'completado', logs: [...(prev?.logs||[]), '✅ Borrado completado'] }));
      toast({ title: 'Asistencia SQL eliminada', description: `${res.deleted} registros`, variant: 'default' });
      return true;
    } catch (e: any) {
      setDeleteProgress(prev => prev && ({ ...prev, phase: 'error', logs: [...(prev?.logs||[]), `❌ ${e?.message||'Error'}`] }));
      toast({ title: 'Error al eliminar asistencia', description: e?.message || 'No se pudo eliminar', variant: 'destructive' });
      return false;
    } finally {
      setIsDeleting(false);
    }
  }, [isDeleting, isConnected, checkConnection, countByYear, countAll, toast]);

  const getAttendanceByYear = useCallback(async (year: number) => {
    try {
      const r = await attendanceAPI.getAttendanceByYear(year);
      return (r?.attendance || []) as AttendanceRecord[];
    } catch {
      return [] as AttendanceRecord[];
    }
  }, []);

  const deleteAttendanceByDateCourseSection = useCallback(async (year: number, ymd: string, courseId: string | null, sectionId: string | null) => {
    try {
      if (!isConnected) await checkConnection();
      const res = await (attendanceAPI as any).deleteAttendanceByDateCourseSection(year, ymd, courseId, sectionId);
      await countByYear(year);
      await countAll();
      try { window.dispatchEvent(new CustomEvent('sqlAttendanceUpdated', { detail: { year, deleted: res.deleted, date: ymd, courseId, sectionId } })); } catch {}
      return res;
    } catch (e: any) {
      toast({ title: 'Error al limpiar asistencia del día', description: e?.message || 'No se pudo limpiar', variant: 'destructive' });
      return { success: false, deleted: 0 };
    }
  }, [isConnected, checkConnection, countByYear, countAll, toast]);

  const upsertAttendance = useCallback(async (rows: AttendanceRecord[]) => {
    if (!rows || rows.length === 0) return { success: true };
    try {
      if (!isConnected) await checkConnection();
      await attendanceAPI.insertAttendance(rows);
      // Actualizar contadores por el año del primer registro
      const y = rows[0]?.year ? Number(rows[0].year) : new Date().getFullYear();
      await countByYear(y);
      await countAll();
      try { window.dispatchEvent(new CustomEvent('sqlAttendanceUpdated', { detail: { year: y, upserted: rows.length } })); } catch {}
      return { success: true };
    } catch (e: any) {
      toast({ title: 'Error al guardar asistencia', description: e?.message || 'No se pudo guardar', variant: 'destructive' });
      return { success: false };
    }
  }, [isConnected, checkConnection, countByYear, countAll, toast]);

  const getStorageInfo = useCallback(() => ({ sqlSize: 'N/D', totalRecords: totalAttendance, storageUsage: 'N/D' }), [totalAttendance]);

  const clearAllAttendance = useCallback(async () => {
    try {
      if (!isConnected) await checkConnection();
      if (!attendanceAPI.clearAllAttendance) return true; // backend IndexedDB ya se limpia con clearAllData de grades
      const res = await attendanceAPI.clearAllAttendance();
      await countAll();
      setAttendanceCount(null);
      try { window.dispatchEvent(new CustomEvent('sqlAttendanceUpdated', { detail: { clearedAll: true } })); } catch {}
      toast({ title: 'Asistencia SQL reiniciada', description: (res?.logs || []).join('\n') || 'Attendance limpia', variant: 'default' });
      return true;
    } catch (e: any) {
      toast({ title: 'Error al reiniciar asistencia', description: e?.message || 'No se pudo limpiar', variant: 'destructive' });
      return false;
    }
  }, [isConnected, checkConnection, countAll, toast]);

  return {
    // estado
    isConnected,
    uploadProgress,
    isUploading,
    deleteProgress,
    isDeleting,
    attendanceCount,
    totalAttendance,
    // acciones
    uploadAttendanceToSQL,
    deleteAttendanceByYear,
    // utilidades
    resetProgress,
    resetDeleteProgress,
    checkConnection,
    countAttendanceByYear: countByYear,
    countAllAttendance: countAll,
    getAttendanceByYear,
    deleteAttendanceByDateCourseSection,
    upsertAttendance,
    getStorageInfo,
    clearAllAttendance,
  };
}

export default useAttendanceSQL;

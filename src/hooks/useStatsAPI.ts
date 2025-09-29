"use client";

import { useState, useEffect } from 'react';

// Tipos para los datos de la API de estadísticas
export interface StatsKPIYear {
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
}

export interface StatsAttendanceMonthly {
  year: number;
  month: number;
  attendance_rate: number;
  total_records: number;
  present_count: number;
  absent_count: number;
  late_count: number;
  excused_count: number;
  last_updated: string;
}

export interface StatsAttendanceSection {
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
}

export interface StatsSummaryResponse {
  success: boolean;
  kpis: StatsKPIYear | null;
  attendanceMonthly: StatsAttendanceMonthly[];
  attendanceSection: StatsAttendanceSection[];
  cached: boolean;
  timestamp: string;
}

// Hook para obtener estadísticas precomputadas de la API
export function useStatsAPI(year?: number) {
  const [data, setData] = useState<StatsSummaryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentYear = year ?? new Date().getFullYear();

  const fetchStats = async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/stats/summary?year=${currentYear}`, {
        cache: 'no-store' // Permitir que Next.js ISR maneje el caché
      });

      if (!response.ok) {
        throw new Error(`Error ${response.status}: ${response.statusText}`);
      }

      const result: StatsSummaryResponse = await response.json();
      setData(result);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Error desconocido al obtener estadísticas';
      setError(errorMsg);
      console.error('Error fetching stats:', err);
    } finally {
      setLoading(false);
    }
  };

  // Trigger para refrescar estadísticas después de uploads masivos
  const triggerStatsRefresh = async () => {
    try {
      await fetch('/api/stats/rebuild', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year: currentYear })
      });
      // Esperar un momento y volver a cargar
      setTimeout(() => {
        fetchStats();
      }, 2000);
    } catch (err) {
      console.warn('Error triggering stats refresh:', err);
    }
  };

  useEffect(() => {
    fetchStats();
  }, [currentYear]);

  // Escuchar eventos de actualización SQL para refrescar automáticamente
  useEffect(() => {
    const handleSQLUpdate = () => {
      // Esperar un poco para que el servidor procese los cambios
      setTimeout(() => {
        fetchStats();
      }, 1000);
    };

    window.addEventListener('sqlAttendanceUpdated', handleSQLUpdate);
    window.addEventListener('sqlGradesUpdated', handleSQLUpdate);
    window.addEventListener('sqlActivitiesUpdated', handleSQLUpdate);

    return () => {
      window.removeEventListener('sqlAttendanceUpdated', handleSQLUpdate);
      window.removeEventListener('sqlGradesUpdated', handleSQLUpdate);
      window.removeEventListener('sqlActivitiesUpdated', handleSQLUpdate);
    };
  }, []);

  return {
    data,
    loading,
    error,
    refetch: fetchStats,
    triggerRefresh: triggerStatsRefresh,
    // Datos individuales para fácil acceso
    kpis: data?.kpis,
    attendanceMonthly: data?.attendanceMonthly ?? [],
    attendanceSection: data?.attendanceSection ?? [],
    cached: data?.cached ?? false,
    timestamp: data?.timestamp
  };
}

// Hook auxiliar para transformar datos de API a formato legacy para compatibilidad
export function useStatsLegacyFormat(year?: number) {
  const { kpis, attendanceMonthly, attendanceSection, loading, error, refetch, cached } = useStatsAPI(year);

  // Transformar a formato legacy de KPIs snapshot
  const legacyKPIs = kpis ? {
    year: kpis.year,
    studentsCount: kpis.active_students,
    attendancePct: kpis.attendance_rate,
    approvedCount: Math.floor(kpis.total_grades * kpis.average_grade / 100), // Estimación
    failedCount: kpis.total_grades - Math.floor(kpis.total_grades * kpis.average_grade / 100),
    overallAvgPct: kpis.average_grade
  } : null;

  // Transformar asistencia mensual a formato legacy
  const legacyAttendanceMonthly = attendanceMonthly.reduce((acc, item) => {
    const monthKey = `${item.year}-${item.month.toString().padStart(2, '0')}`;
    acc[monthKey] = {
      present: item.present_count,
      total: item.total_records
    };
    return acc;
  }, {} as Record<string, { present: number; total: number }>);

  // Transformar agregados por sección a formato legacy
  const legacySectionAgg = attendanceSection.map(item => ({
    courseId: item.course_id || null,
    sectionId: item.section_id || null,
    present: item.present_count,
    total: item.total_records
  }));

  return {
    kpis: legacyKPIs,
    attendanceMonthly: legacyAttendanceMonthly,
    sectionAgg: legacySectionAgg,
    loading,
    error,
    refetch,
    cached
  };
}
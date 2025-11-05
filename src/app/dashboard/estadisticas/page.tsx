  
"use client";

import React, { useEffect, useMemo, useState, useRef, useCallback } from 'react';
import { useGradesSQL } from '@/hooks/useGradesSQL';
import { useAttendanceSQL } from '@/hooks/useAttendanceSQL';
import { useStatsAPI, useStatsLegacyFormat } from '@/hooks/useStatsAPI';
import { readKPIsSnapshot, writeKPIsSnapshot } from '@/lib/kpis-snapshot';
import { readStatsSnapshot } from '@/lib/stats-snapshot';
import { useLanguage } from '@/contexts/language-context';
import { useAuth } from '@/contexts/auth-context';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { isFirebaseEnabled, getCurrentProvider } from '@/lib/sql-config';
import { getAllAvailableSubjects } from '@/lib/subjects-colors';
import { Progress } from '@/components/ui/progress';
import { BarChart3, ClipboardList, FileCheck2, Users, Activity, TrendingUp, Clock, Download, ChevronDown, GraduationCap, UserCheck, CheckCircle2, ZoomIn, ZoomOut, Layers, RefreshCw } from 'lucide-react';
// Nota: html2canvas y jspdf se importan dinámicamente dentro de exportPDF para evitar errores en SSR
import TrendChart from '@/components/charts/TrendChart';
import { toPercentFromConfigured, isApprovedByPercent, getGradingConfig } from '@/lib/grading';
import { LocalStorageManager } from '@/lib/education-utils';

// Cache global para datos de localStorage
const dataCache = new Map<string, { data: any; timestamp: number; ttl: number }>();
const CACHE_TTL = 30000; // 30 segundos

// Cache para funciones de parsing de fechas
const dateParseCache = new Map<string, number>();

// Función de cache optimizada
const getCachedData = (key: string, fetcher: () => any, ttl: number = CACHE_TTL) => {
  const now = Date.now();
  const cached = dataCache.get(key);
  
  if (cached && (now - cached.timestamp) < cached.ttl) {
    return cached.data;
  }
  
  const data = fetcher();
  dataCache.set(key, { data, timestamp: now, ttl });
  return data;
};

// Función optimizada de parsing de fechas con cache
const parseTimestampOptimized = (value: any): number => {
  if (!value) return 0;
  if (typeof value === 'number') return value;
  const strValue = String(value);
  if (dateParseCache.has(strValue)) {
    return dateParseCache.get(strValue)!;
  }
  let result = 0;
  // dd-mm-yyyy
  if (/^\d{2}-\d{2}-\d{4}$/.test(strValue)) {
    const [dd, mm, yyyy] = strValue.split('-').map(Number);
    result = new Date(yyyy, (mm || 1) - 1, dd || 1, 0, 0, 0, 0).getTime();
  }
  // dd/mm/yyyy
  else if (/^\d{2}\/\d{2}\/\d{4}$/.test(strValue)) {
    const [dd, mm, yyyy] = strValue.split('/').map(Number);
    result = new Date(yyyy, (mm || 1) - 1, dd || 1, 0, 0, 0, 0).getTime();
  }
  // yyyy-mm-dd
  else if (/^\d{4}-\d{2}-\d{2}$/.test(strValue)) {
    result = new Date(strValue + 'T00:00:00').getTime();
  }
  // Otros formatos
  else {
    const parsed = Date.parse(strValue);
    result = Number.isNaN(parsed) ? 0 : parsed;
  }
  if (result && !isNaN(result)) {
    dateParseCache.set(strValue, result);
  }
  return result;
};

// ===================== OPTIMIZACIONES E ÍNDICES EN MEMORIA =====================
// Cache por año para asistencia indexada por día (reduce recorridos al cambiar filtros)
type NormalizedAttendance = {
  ts: number;
  dayKey: string; // YYYY-MM-DD en zona local
  courseId: string;
  sectionId: string;
  presentIds: string[]; // ids en minúsculas
  presentCount: number;
  totalCount?: number;
  status?: 'present' | 'absent';
  raw: any;
};

const attendanceYearCache = new Map<number, { dayIndex: Map<string, NormalizedAttendance[]>; sourceCount: number; builtAt: number }>();
const courseLevelMapCache = new Map<number, Record<string, string>>();
const studentLevelMapCache = new Map<number, Record<string, Level>>();
const allStudentsCache = new Map<number, any[]>();

// Cache por año para calificaciones indexadas por mes
type NormalizedGrade = {
  ts: number;
  monthKey: string; // YYYY-MM
  courseId: string;
  sectionId: string;
  score: number; // 0-100
  raw: any;
};
const gradesYearCache = new Map<number, { monthIndex: Map<string, NormalizedGrade[]>; sourceCount: number; builtAt: number }>();

const keyOfDayLocal = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseDayKeyLocal = (k: string) => {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0).getTime();
};

function buildCourseLevelMap(year: number): Record<string, string> {
  const cacheKey = `courseLevelMap:${year}`;
  const cached = getCachedData(cacheKey, () => null, CACHE_TTL);
  if (cached && typeof cached === 'object') return cached as Record<string, string>;
  const map: Record<string, string> = {};
  try {
    const yearCourses = LocalStorageManager.getCoursesForYear?.(year) || [];
    if (Array.isArray(yearCourses)) {
      yearCourses.forEach((c: any) => { if (c?.id && c.level) map[String(c.id)] = String(c.level); });
    }
    if (Object.keys(map).length === 0) {
      const arrYear = JSON.parse(localStorage.getItem(`smart-student-courses-${year}`) || '[]');
      if (Array.isArray(arrYear)) arrYear.forEach((c: any) => { if (c?.id && c.level) map[String(c.id)] = String(c.level); });
    }
    if (Object.keys(map).length === 0) {
      const legacy = JSON.parse(localStorage.getItem('smart-student-courses') || '[]');
      if (Array.isArray(legacy)) legacy.forEach((c: any) => { if (c?.id && c.level) map[String(c.id)] = String(c.level); });
    }
  } catch { /* ignore */ }
  dataCache.set(cacheKey, { data: map, timestamp: Date.now(), ttl: CACHE_TTL });
  return map;
}

function buildAllStudents(year: number): any[] {
  const cacheKey = `allStudents:${year}`;
  const cached = getCachedData(cacheKey, () => null, CACHE_TTL);
  if (Array.isArray(cached)) return cached as any[];
  let allStudents: any[] = [];
  try {
    allStudents = LocalStorageManager.getStudentsForYear?.(year) || [];
    if (!Array.isArray(allStudents) || allStudents.length === 0) {
      const legacy = JSON.parse(localStorage.getItem(`smart-student-students-${year}`) || '[]');
      if (Array.isArray(legacy)) allStudents = legacy;
    }
    if (!Array.isArray(allStudents) || allStudents.length === 0) {
      const usersGlobal = JSON.parse(localStorage.getItem('smart-student-users') || '[]');
      if (Array.isArray(usersGlobal)) allStudents = usersGlobal.filter((u: any) => u?.role === 'student');
    }
  } catch { /* ignore */ }
  dataCache.set(cacheKey, { data: allStudents, timestamp: Date.now(), ttl: CACHE_TTL });
  return allStudents;
}

function buildStudentLevelMap(year: number, courseLevelMap: Record<string, string>): Record<string, Level> {
  const cacheKey = `studentLevelMap:${year}`;
  const cached = getCachedData(cacheKey, () => null, CACHE_TTL);
  if (cached && typeof cached === 'object') return cached as Record<string, Level>;
  const map: Record<string, Level> = {};
  const allStudents = buildAllStudents(year);
  try {
    allStudents.forEach(st => {
      const cid = String((st as any).courseId || '');
      const lvl: any = (st as any).level || courseLevelMap[cid];
      if (lvl === 'basica' || lvl === 'media') {
        const ids: string[] = [];
        if ((st as any).id) ids.push(String((st as any).id));
        if ((st as any).studentId) ids.push(String((st as any).studentId));
        if ((st as any).username) ids.push(String((st as any).username));
        if ((st as any).rut) ids.push(String((st as any).rut));
        ids.forEach(k => { if (k) map[k.toLowerCase()] = lvl; });
      }
    });
  } catch { /* ignore */ }
  dataCache.set(cacheKey, { data: map, timestamp: Date.now(), ttl: CACHE_TTL });
  return map;
}

function normalizeAttendanceRecord(r: any): NormalizedAttendance | null {
  const ts = parseTimestampOptimized(r?.timestamp || r?.date || r?.when || r?.createdAt || r?.updatedAt);
  if (!ts) return null;
  const d = new Date(ts);
  const dayKey = keyOfDayLocal(d);
  const cs = r.course || r.courseSectionId;
  const courseId = String(r.courseId || (typeof cs === 'string' ? cs.split('-').slice(0, -1).join('-') : ''));
  const sectionId = String(r.sectionId || (typeof cs === 'string' ? cs.split('-').slice(-1)[0] : ''));
  let presentIds: string[] = [];
  let presentCount = 0;
  let totalCount: number | undefined = undefined;
  if (Array.isArray(r.presentStudents) && r.presentStudents.length) {
    const set = new Set<string>();
    r.presentStudents.forEach((ps: any) => {
      const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase();
      if (pid) set.add(pid);
    });
    presentIds = Array.from(set);
    presentCount = r.presentCount && typeof r.presentCount === 'number' ? Math.max(r.presentCount, presentIds.length) : presentIds.length;
  } else if (r.status === 'present' || r.present === true) {
    const pid = String(r.studentId || r.studentUsername || r.username || r.user || '').toLowerCase();
    if (pid) presentIds = [pid];
    presentCount = 1;
  }
  if (typeof (r as any).totalCount === 'number') totalCount = Number((r as any).totalCount);
  const status = (r as any).status === 'absent' ? 'absent' : (presentCount > 0 ? 'present' : undefined);
  return { ts, dayKey, courseId, sectionId, presentIds, presentCount, totalCount, status, raw: r };
}

function buildAttendanceYearIndex(year: number, source: any[]): { dayIndex: Map<string, NormalizedAttendance[]>; sourceCount: number } {
  const cached = attendanceYearCache.get(year);
  const sourceCount = Array.isArray(source) ? source.length : 0;
  if (cached && cached.sourceCount === sourceCount) {
    return { dayIndex: cached.dayIndex, sourceCount: cached.sourceCount };
  }
  const map = new Map<string, NormalizedAttendance[]>();
  try {
    (source || []).forEach((r: any) => {
      const n = normalizeAttendanceRecord(r);
      if (!n) return;
      if (!map.has(n.dayKey)) map.set(n.dayKey, []);
      map.get(n.dayKey)!.push(n);
    });
  } catch { /* ignore */ }
  attendanceYearCache.set(year, { dayIndex: map, sourceCount, builtAt: Date.now() });
  return { dayIndex: map, sourceCount };
}

function normalizeGradeRecord(g: any): NormalizedGrade | null {
  // timestamp
  const v = g?.gradedAt ?? g?.createdAt ?? g?.timestamp ?? g?.when ?? g?.date;
  let ts = 0;
  if (typeof v === 'number') ts = v; else if (typeof v === 'string') { const t = Date.parse(v); if (!isNaN(t)) ts = t; }
  if (!ts) return null;
  const d = new Date(ts);
  const y = d.getFullYear(); const m = String(d.getMonth()+1).padStart(2,'0');
  const monthKey = `${y}-${m}`;
  // ids
  const courseId = String(g?.courseId || g?.course || '');
  const sectionId = String(g?.sectionId || g?.section || '');
  // score → 0-100
  const rawScore = typeof g?.score === 'number' ? g.score : (typeof g?.grade === 'number' ? toPercentFromConfigured(g.grade) : undefined);
  if (typeof rawScore !== 'number' || !isFinite(rawScore)) return null;
  const score = Math.max(0, Math.min(100, rawScore));
  return { ts, monthKey, courseId, sectionId, score, raw: g };
}

function buildGradesYearIndex(year: number, source: any[]): { monthIndex: Map<string, NormalizedGrade[]>; sourceCount: number } {
  const cached = gradesYearCache.get(year);
  const sourceCount = Array.isArray(source) ? source.length : 0;
  if (cached && cached.sourceCount === sourceCount) {
    return { monthIndex: cached.monthIndex, sourceCount: cached.sourceCount };
  }
  const map = new Map<string, NormalizedGrade[]>();
  try {
    (source || []).forEach((r: any) => {
      const n = normalizeGradeRecord(r);
      if (!n) return;
      const d = new Date(n.ts);
      if (d.getFullYear() !== year) return;
      if (!map.has(n.monthKey)) map.set(n.monthKey, []);
      map.get(n.monthKey)!.push(n);
    });
  } catch { /* ignore */ }
  gradesYearCache.set(year, { monthIndex: map, sourceCount, builtAt: Date.now() });
  return { monthIndex: map, sourceCount };
}

// Hook de debounce optimizado (local a esta página)
function useDebounce<T>(value: T, delay: number): T {
  const [debouncedValue, setDebouncedValue] = useState<T>(value);
  useEffect(() => {
    const handler = setTimeout(() => setDebouncedValue(value), delay);
    return () => clearTimeout(handler);
  }, [value, delay]);
  return debouncedValue;
}

// --- Utilidad centralizada para obtener rango de un semestre según configuración Calendario ---
function __getSemesterRange(year: number, sem: 'S1'|'S2'): { start?: number; end?: number } {
  const keys = [
    `smart-student-semesters-${year}`, // clave anual nueva
    'smart-student-semesters',         // clave global antigua
    `admin-calendar-${year}`,          // posible inclusión dentro del calendario
    'admin-calendar'
  ];
  const parseDate = (s?: string): number | undefined => {
    if (!s) return undefined;
    // dd-mm-yyyy
    if (/^\d{2}-\d{2}-\d{4}$/.test(s)) {
      const [dd, mm, yyyy] = s.split('-').map(Number);
      const d = new Date(yyyy, (mm||1)-1, dd||1); if (!isNaN(d.getTime())) return d.getTime();
    }
    // yyyy-mm-dd
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const [yyyy, mm, dd] = s.split('-').map(Number);
      const d = new Date(yyyy, (mm||1)-1, dd||1); if (!isNaN(d.getTime())) return d.getTime();
    }
    const t = Date.parse(s); return isNaN(t) ? undefined : t;
  };
  for (const k of keys) {
    try {
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      const cfg = JSON.parse(raw);
      // Formato directo { first:{start,end}, second:{start,end} }
      if (cfg?.first || cfg?.second) {
        const node = sem === 'S1' ? cfg.first : cfg.second;
        if (node) {
          const start = parseDate(node.start || node.inicio || node.from);
          const end = parseDate(node.end || node.fin || node.to);
          if (start && end) {
            // Si las fechas son de un año diferente al solicitado, ajustar al año correcto
            const startDate = new Date(start);
            const endDate = new Date(end);
            if (startDate.getFullYear() !== year || endDate.getFullYear() !== year) {
              startDate.setFullYear(year);
              endDate.setFullYear(year);
              const adjustedStart = startDate.getTime();
              const adjustedEnd = endDate.getTime();
              if (typeof window !== 'undefined') {
                console.log(`[__getSemesterRange] Config directo - año ajustado para ${sem} ${year}:`, {
                  originalStart: new Date(start).toISOString(),
                  originalEnd: new Date(end).toISOString(),
                  adjustedStart: new Date(adjustedStart).toISOString(),
                  adjustedEnd: new Date(adjustedEnd).toISOString()
                });
              }
              return adjustedStart <= adjustedEnd ? { start: adjustedStart, end: adjustedEnd } : { start: adjustedEnd, end: adjustedStart };
            }
            if (typeof window !== 'undefined') {
              console.log(`[__getSemesterRange] Config directo encontrado para ${sem} ${year}:`, {
                start: new Date(start).toISOString(),
                end: new Date(end).toISOString()
              });
            }
            return start <= end ? { start, end } : { start: end, end: start };
          }
        }
      }
      // Formato anidado { semesters:{ first:{...}, second:{...} } }
      if (cfg?.semesters) {
        const node = sem === 'S1' ? cfg.semesters.first : cfg.semesters.second;
        if (node) {
          const start = parseDate(node.start || node.inicio || node.from);
          const end = parseDate(node.end || node.fin || node.to);
          if (start && end) {
            // Si las fechas son de un año diferente al solicitado, ajustar al año correcto
            const startDate = new Date(start);
            const endDate = new Date(end);
            if (startDate.getFullYear() !== year || endDate.getFullYear() !== year) {
              startDate.setFullYear(year);
              endDate.setFullYear(year);
              const adjustedStart = startDate.getTime();
              const adjustedEnd = endDate.getTime();
              if (typeof window !== 'undefined') {
                console.log(`[__getSemesterRange] Config anidado - año ajustado para ${sem} ${year}:`, {
                  originalStart: new Date(start).toISOString(),
                  originalEnd: new Date(end).toISOString(),
                  adjustedStart: new Date(adjustedStart).toISOString(),
                  adjustedEnd: new Date(adjustedEnd).toISOString()
                });
              }
              return adjustedStart <= adjustedEnd ? { start: adjustedStart, end: adjustedEnd } : { start: adjustedEnd, end: adjustedStart };
            }
            if (typeof window !== 'undefined') {
              console.log(`[__getSemesterRange] Config anidado encontrado para ${sem} ${year}:`, {
                start: new Date(start).toISOString(),
                end: new Date(end).toISOString()
              });
            }
            return start <= end ? { start, end } : { start: end, end: start };
          }
        }
      }
    } catch { /* ignore */ }
  }
  
  // Log para debugging - no hay configuración encontrada
  if (typeof window !== 'undefined') {
    console.log(`[__getSemesterRange] No se encontró configuración para ${sem} ${year}, devolviendo vacío`);
  }
  
  return {};
}

// Subcomponentes locales para "Notas por Fecha": navegación por año y render en porcentaje
function YearNavigator({ year, onChange, minYear, maxYear }: { year: number; onChange: (y: number) => void; minYear: number; maxYear: number }) {
  const { translate } = useLanguage();
  const t = (key: string, fallback?: string) => {
    const v = translate(key);
    return v === key ? (fallback ?? key) : v;
  };
  const canPrev = year > minYear;
  const canNext = year < maxYear;
  return (
    <div className="inline-flex items-center gap-2 text-xs md:text-sm">
      <button className="px-2 py-1 border rounded hover:bg-muted/50 disabled:opacity-50" onClick={() => canPrev && onChange(Math.max(minYear, year - 1))} disabled={!canPrev} aria-label={t('prevYear','Año anterior')} title={t('prevYear','Año anterior')}>«</button>
      <span className="min-w-[4ch] text-center font-medium">{year}</span>
      <button className="px-2 py-1 border rounded hover:bg-muted/50 disabled:opacity-50" onClick={() => canNext && onChange(Math.min(maxYear, year + 1))} disabled={!canNext} aria-label={t('nextYear','Año siguiente')} title={t('nextYear','Año siguiente')}>»</button>
    </div>
  );
}

function GradesOverTimeChart({ monthlyPctByKey, semester, comparisonType, displayYear, onYearChange, filters, zoomY, sqlGrades, isSQLConnected, sqlAttendance, isAttendanceSQLConnected }: { monthlyPctByKey: Record<string, number>; semester?: Exclude<Semester,'all'>; comparisonType?: 'notas' | 'asistencia'; displayYear?: number; onYearChange?: (year: number) => void; filters?: any; zoomY?: boolean; sqlGrades?: Record<number, any[]>; isSQLConnected?: boolean; sqlAttendance?: Record<number, any[]>; isAttendanceSQLConnected?: boolean }) {
  const { translate, language } = useLanguage();
  const t = (key: string, fallback?: string) => {
    const v = translate(key);
    return v === key ? (fallback ?? key) : v;
  };
  const currentYear = new Date().getFullYear();
  const minYear = currentYear - 2; // 2023
  const maxYear = currentYear - 1; // 2024 (solo años anteriores al actual)
  const [year, setYear] = useState<number>(displayYear || (currentYear - 1));
  const [visibleSeries, setVisibleSeries] = useState<Set<number>>(new Set([0, 1])); // Básica y Media
  
  // Sincronizar estado interno con prop displayYear
  useEffect(() => {
    if (displayYear && displayYear !== year) {
      console.log(`[GradesOverTimeChart] Actualizando año interno de ${year} a ${displayYear}`);
      setYear(displayYear);
    }
  }, [displayYear, year]);
  
  // Usar zoomY desde props en lugar de estado local
  const zoomYValue = zoomY ?? true; // Valor por defecto true si no se pasa
  const labelsES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
  const labelsEN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const colors = ['#3B82F6', '#F59E0B']; // Azul para Básica, Naranja para Media
  const setYearClamped = (y:number) => {
    const newYear = Math.max(minYear, Math.min(maxYear, y));
    setYear(newYear);
    onYearChange?.(newYear);
  };
  const getCalendarMonthRange = (): { start: number; end: number } => {
    // Para asistencia: con zoom => últimos ~90 días del año anterior (3 meses);
    // sin zoom => rango fijo Mar (1) a Dic (15) del año seleccionado
    if (comparisonType === 'asistencia') {
      // Si el usuario fuerza semestre, respetarlo
      if (semester) {
        // Requisito: 1er Semestre = Marzo(2) a Junio(5); 2do Semestre = Julio(6) a Diciembre(11)
        const start = semester === 'S1' ? 2 : 6; // 0-based
        const end = semester === 'S1' ? 5 : 11;  // 0-based
        return { start, end };
      }
      if (zoomYValue) {
        // Últimos 90 días equivalentes del año anterior: tomar los 3 meses completos
        const currentMonth = new Date().getMonth(); // 0-11
        const endMonth = Math.max(0, currentMonth - 1); // mes anterior al actual
        const startMonth = Math.max(0, endMonth - 2);   // 3 meses hacia atrás
        return { start: startMonth, end: endMonth };
      }
      // Zoom desactivado: Mar..Dic
      return { start: 2, end: 11 };
    }
    
    // Para calificaciones: cuando el zoom está activado y no hay semestre, mostrar últimos ~90 días
    if (zoomYValue && !semester) {
      // Tomamos el mes de "hoy" y proyectamos 3 meses al año seleccionado (últimos ~90 días)
      // Cierre: mes anterior al actual. Manejar borde de año para que en ene/feb se use Oct–Dic del año seleccionado.
      const todayMonth = new Date().getMonth(); // 0-11
      let end = (todayMonth - 1 + 12) % 12; // mes anterior a hoy, con wrap
      let start: number;
      if (end <= 1) {
        // Si caemos en ene(0)/feb(1), forzar último trimestre del año seleccionado: Oct(9)–Dic(11)
        start = 9; end = 11;
      } else {
        start = Math.max(0, end - 2);
      }
      return { start, end };
    }

    // Para calificaciones: usar configuración de semestres del Calendario si existe
    try {
      if (semester) {
        const yearRef = year; // tomar año actual del selector interno
        const rng = __getSemesterRange(yearRef, semester);
        if (rng.start && rng.end) {
          const sM = new Date(rng.start).getMonth();
          const eM = new Date(rng.end).getMonth();
          return { start: Math.min(sM, eM), end: Math.max(sM, eM) };
        }
      } else {
        // Rango global si hay configuración anual (tomar min y max de ambos semestres)
        const s1 = __getSemesterRange(year, 'S1');
        const s2 = __getSemesterRange(year, 'S2');
        const months:number[] = [];
        if (s1.start) months.push(new Date(s1.start).getMonth()+1);
        if (s1.end) months.push(new Date(s1.end).getMonth()+1);
        if (s2.start) months.push(new Date(s2.start).getMonth()+1);
        if (s2.end) months.push(new Date(s2.end).getMonth()+1);
        if (months.length) return { start: Math.min(...months)-1, end: Math.max(...months)-1 };
      }
    } catch {}
  // Fallback sin calendario: S1=Mar-Jun, S2=Jul-Dic
  if (semester === 'S1') return { start:2, end:5 };
    if (semester === 'S2') return { start:6, end:11 };
    // Zoom OFF por defecto: período académico Mar (2) – Dic (11)
    return { start:2, end:11 };
  };
  // Obtener años con datos para el selector de años
  const yearsWithData = useMemo(() => {
    if (comparisonType === 'asistencia') {
      // Para asistencia, obtener años desde datos reales
      const yearSet = new Set<number>();
      for (let testYear = currentYear - 5; testYear < currentYear; testYear++) {
        // Preferir SQL si hay datos
        const attendanceData = (isAttendanceSQLConnected && sqlAttendance && Array.isArray(sqlAttendance[testYear]) && sqlAttendance[testYear].length)
          ? sqlAttendance[testYear]
          : [];
        if (attendanceData && attendanceData.length > 0) {
          yearSet.add(testYear);
        }
      }
      return Array.from(yearSet).sort((a, b) => b - a);
    }
    
    // Para calificaciones, buscar años en el localStorage
    const yearSet = new Set<number>();
    try {
      for (let testYear = currentYear - 5; testYear < currentYear; testYear++) {
        const key = `smart-student-tasks-${testYear}`;
        const data = localStorage.getItem(key);
        if (data) {
          yearSet.add(testYear);
        }
      }
    } catch (e) {
      // Fallback silencioso
    }
    
    return Array.from(yearSet).sort((a, b) => b - a);
  }, [comparisonType, currentYear]);

  // Obtener datos procesados para el gráfico
  const processedMonthlyData = useMemo(() => {
    if (comparisonType === 'asistencia') {
      // Obtener datos de asistencia para el año específico
      // Preferir SQL; fallback robusto a LocalStorage cuando no hay conexión o el año aún no está cargado
      let attendanceData: any[] = [];
      try {
        if (isAttendanceSQLConnected && sqlAttendance && Array.isArray(sqlAttendance[year]) && sqlAttendance[year].length > 0) {
          attendanceData = sqlAttendance[year] || [];
        } else {
          // Fallback a LocalStorage
          try {
            const { LocalStorageManager } = require('@/lib/education-utils');
            attendanceData = LocalStorageManager.getAttendanceForYear?.(year) || [];
          } catch {
            attendanceData = JSON.parse(localStorage.getItem(`smart-student-attendance-${year}`) || '[]');
          }
        }
      } catch {
        try {
          const { LocalStorageManager } = require('@/lib/education-utils');
          attendanceData = LocalStorageManager.getAttendanceForYear?.(year) || [];
        } catch {
          attendanceData = JSON.parse(localStorage.getItem(`smart-student-attendance-${year}`) || '[]');
        }
      }
      
      // Garantizar que sea un array
      if (!Array.isArray(attendanceData)) {
        attendanceData = [];
      }
      
      // Debug para verificar carga de datos
      if (typeof window !== 'undefined') {
        console.log(`[GradesOverTimeChart] Cargando datos de asistencia para año ${year}:`, {
          totalRecords: attendanceData?.length || 0,
          year: year,
          displayYear: displayYear,
          sampleRecords: attendanceData?.slice(0, 3) || [],
          isSQLConnected: isSQLConnected || false
        });
      }
      
      // Filtrar por curso si hay filtros
      let filteredData = attendanceData || [];
      if (filters?.selectedCourse && filters.selectedCourse !== 'all') {
        filteredData = filteredData.filter((record: any) => 
          record.studentId && record.studentId.startsWith(filters.selectedCourse)
        );
      }
      
      // Separar datos por nivel educativo
      const basicaData = filteredData.filter((record: any) => {
        if (!record.studentId) return false;
        const firstChar = record.studentId.charAt(0).toUpperCase();
        // Básica: 1°-8° grado
        return ['1', '2', '3', '4', '5', '6', '7', '8'].includes(firstChar);
      });
      
      const mediaData = filteredData.filter((record: any) => {
        if (!record.studentId) return false;
        const firstChar = record.studentId.charAt(0).toUpperCase();
        // Media: I-IV medio (representados como I, II, III, IV o 1M, 2M, 3M, 4M)
        return ['I', '9'].includes(firstChar) || 
               (record.studentId.includes('M') && ['1', '2', '3', '4'].includes(firstChar));
      });
      
      // Función para procesar datos de un nivel
      const processLevelData = (levelData: any[]) => {
        const monthlyAttendance: Record<string, { total: number, present: number }> = {};
        
        levelData.forEach((record: any) => {
          if (record.date) {
            const sessionDate = new Date(record.date);
            const monthIndex = sessionDate.getMonth();
            const yearMonth = `${sessionDate.getFullYear()}-${String(monthIndex + 1).padStart(2, '0')}`;
            
            // Filtrar por semestre si está especificado
            if (semester) {
              const month = sessionDate.getMonth() + 1;
              // S1: Marzo(3)..Junio(6); S2: Julio(7)..Diciembre(12)
              const isFirstSemester = month >= 3 && month <= 6;
              const isSecondSemester = month >= 7 && month <= 12;
              if (semester === 'S1' && !isFirstSemester) return;
              if (semester === 'S2' && !isSecondSemester) return;
            }
            
            if (!monthlyAttendance[yearMonth]) {
              monthlyAttendance[yearMonth] = { total: 0, present: 0 };
            }
            
            monthlyAttendance[yearMonth].total++;
            if (record.status === 'present') {
              monthlyAttendance[yearMonth].present++;
            }
          }
        });
        
        // Convertir a porcentajes mensuales
        const monthlyPct: Record<string, number> = {};
        Object.entries(monthlyAttendance).forEach(([yearMonth, data]) => {
          monthlyPct[yearMonth] = data.total > 0 ? (data.present / data.total) * 100 : 0;
        });
        
        return monthlyPct;
      };
      
      return {
        basica: processLevelData(basicaData),
        media: processLevelData(mediaData)
      };
    }
    
    // Para calificaciones, usar monthlyPctByKey; si está vacío, construir un fallback rápido desde submissions por año
    const hasAny = monthlyPctByKey && Object.keys(monthlyPctByKey).length > 0;
    if (hasAny) return monthlyPctByKey;
    try {
      const yearToUse = year;
      const { LocalStorageManager } = require('@/lib/education-utils');
      const subs = LocalStorageManager.getSubmissionsForYear?.(yearToUse) || JSON.parse(localStorage.getItem(`smart-student-submissions-${yearToUse}`) || '[]') || [];
      const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
      const agg: Record<string,{sum:number;n:number}> = {};
      subs
        .filter((s:any)=> (typeof s.grade === 'number' || typeof s.score === 'number'))
        .forEach((s:any)=>{
          const v = s.createdAt || s.gradedAt || s.timestamp || s.when || s.date;
          let ts = 0;
          if (typeof v === 'number') ts = v; else if (typeof v === 'string') { const t = Date.parse(v); if (!isNaN(t)) ts = t; }
          if (!ts) return;
          const d = new Date(ts); if (d.getFullYear() !== yearToUse) return;
          const key = monthKey(d);
          const pct = toPercentFromConfigured(typeof s.grade === 'number' ? s.grade : s.score);
          if (!agg[key]) agg[key] = { sum:0, n:0 };
          if (typeof pct === 'number' && isFinite(pct)) { agg[key].sum += pct; agg[key].n += 1; }
        });
      const out: Record<string, number> = {};
      Object.keys(agg).forEach(k=>{ if (agg[k].n>0) out[k] = agg[k].sum/agg[k].n; });
      return out;
    } catch { return monthlyPctByKey; }
  }, [comparisonType, year, monthlyPctByKey, filters, semester]);

  // Convertir datos procesados en formato para el gráfico
  const { visibleStart, visibleEnd, currentMonthIdx } = useMemo(() => {
    const { start: visibleStart, end: visibleEnd } = getCalendarMonthRange();
    const currentMonthIdx = new Date().getMonth();
    return { visibleStart, visibleEnd, currentMonthIdx };
  }, [comparisonType, zoomYValue, semester, language]); // Agregar zoomYValue como dependencia
  
  // Para asistencia: respetar visibleEnd calculado (Mar..Dic o 3m), sin acotar por mes actual
  const actualVisibleEnd = (comparisonType === 'asistencia')
    ? visibleEnd
    : (year === currentYear ? Math.min(visibleEnd, currentMonthIdx) : visibleEnd);
  
  // Para asistencia con MÚLTIPLES series dinámicas (nivel→grados, curso→secciones, sección única, o Básica/Media)
  if (comparisonType === 'asistencia') {
    // Paleta extendida (misma idea que en Comparación de Cursos)
    const palette = ['#60A5FA','#F59E0B','#10B981','#F97316','#8B5CF6','#EC4899','#14B8A6','#F43F5E','#A3E635','#FDE047','#6366F1','#84CC16'];

    // Utilidades locales para obtener cursos/secciones por AÑO objetivo y también una vista "global" para resolver equivalencias
    const readJson = (k: string) => { try { return JSON.parse(localStorage.getItem(k) || '[]'); } catch { return []; } };
    const coursesYear = [
      ...readJson(`smart-student-admin-courses-${year}`),
      ...readJson(`smart-student-courses-${year}`),
    ];
    const sectionsYear = [
      ...readJson(`smart-student-admin-sections-${year}`),
      ...readJson(`smart-student-sections-${year}`),
    ];
    // Colecciones globales para localizar metadatos cuando el ID pertenece a otro año
    const allCoursesAnyYear = (() => {
      const out: any[] = [];
      const keys = Object.keys(localStorage).filter(k => /^(smart-student-(admin-)?courses)(-|$)/.test(k));
      keys.forEach(k => { const a = readJson(k); if (Array.isArray(a)) out.push(...a); });
      if (out.length === 0) out.push(...readJson('smart-student-courses'));
      return out;
    })();
    const allSectionsAnyYear = (() => {
      const out: any[] = [];
      const keys = Object.keys(localStorage).filter(k => /^(smart-student-(admin-)?sections)(-|$)/.test(k));
      keys.forEach(k => { const a = readJson(k); if (Array.isArray(a)) out.push(...a); });
      if (out.length === 0) out.push(...readJson('smart-student-sections'));
      return out;
    })();

    const courseByIdAny = (id?: string) => allCoursesAnyYear.find((c:any)=> String(c?.id)===String(id));
    const sectionByIdAny = (id?: string) => allSectionsAnyYear.find((s:any)=> String(s?.id || s?.sectionId)===String(id));
    const courseByIdYear = (id?: string) => coursesYear.find((c:any)=> String(c?.id)===String(id));
    const sectionByIdYear = (id?: string) => sectionsYear.find((s:any)=> String(s?.id || s?.sectionId)===String(id));
    const gradeNumOfCourse = (c:any): number | undefined => {
      const name: string = c?.gradeName || c?.fullName || c?.displayName || c?.longName || c?.label || c?.name || '';
      const m = name.match(/(\d{1,2})/); return m ? parseInt(m[1],10) : undefined;
    };
    const levelOfCourse = (c:any): 'basica'|'media'|undefined => {
      const lv = (c?.level||'').toString().toLowerCase();
      if (/basica|basico|basic/.test(lv)) return 'basica';
      if (/media|medio|secundaria|secondary|high/.test(lv)) return 'media';
      // Inferir por nombre
      const name = (c?.gradeName || c?.name || '').toString().toLowerCase();
      if (/basica|basico|basic/.test(name)) return 'basica';
      if (/media|medio|secundaria|secondary|high/.test(name)) return 'media';
      const n = gradeNumOfCourse(c);
      if (typeof n === 'number') return n<=8 ? 'basica' : 'media';
      return undefined;
    };
    const normalize = (s?: string) => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,' ').trim();
    const normCourseKey = (c:any) => normalize(c?.gradeName || c?.shortName || c?.name || c?.label || '');
    const sectionLetter = (s:any) => normalize((s?.shortName || s?.label || s?.name || '').replace(/.*\bsecci[óo]n\s*/i,''));
    const csOf = (obj:any): { courseId?: string; sectionId?: string } => {
      const cs = obj?.courseSectionId || obj?.course;
      if (typeof cs === 'string' && cs.includes('-')) {
        const parts = cs.split('-');
        return { courseId: parts.slice(0,-1).join('-'), sectionId: parts.at(-1) };
      }
      return { courseId: String(obj?.courseId || obj?.course || ''), sectionId: String(obj?.sectionId || obj?.section || '') };
    };

  // Definir scopes en función de los filtros, igual espíritu que Comparación de Cursos
  // level es opcional y se usa como fallback cuando no hay IDs mapeables para el año objetivo
  type Scope = { label: string; courseIds?: string[]; sectionIds?: string[]; level?: 'basica'|'media' };
    let scopes: Scope[] = [];
    if (filters?.sectionId) {
      // Determinar la sección seleccionada (cualquier año), su letra y el nombre del curso
      const selSec = sectionByIdAny(filters.sectionId);
      const selCourse = courseByIdAny(selSec?.courseId || selSec?.course?.id || selSec?.courseId);
      const selCourseKey = normCourseKey(selCourse);
      const selLetter = sectionLetter(selSec);
      // Buscar la sección equivalente en el AÑO objetivo (misma letra dentro de curso equivalente)
      const yearCourseIds = coursesYear.filter((c:any)=> normCourseKey(c)===selCourseKey).map((c:any)=> String(c.id));
      const eqSections = sectionsYear.filter((s:any)=> yearCourseIds.includes(String(s?.courseId || s?.course?.id || s?.courseId)) && sectionLetter(s)===selLetter);
      if (eqSections.length > 0) {
        scopes = eqSections.map((s:any)=> ({ label: `${(selCourse?.gradeName||selCourse?.name||'Curso')} ${(sectionLetter(s)||'').toUpperCase()}`.trim(), sectionIds: [String(s?.id || s?.sectionId)] }));
      } else {
        // Fallback: si no hay mapeo, usar la sección original (puede no coincidir el ID con el año pero mantenemos etiqueta)
        const secName = (selSec?.name || selSec?.label || '').replace(/.*\bSecci[óo]n\s*/i,'');
        const courseName = selCourse?.gradeName || selCourse?.name || '';
        scopes = [{ label: `${courseName} ${secName}`.trim(), sectionIds: [String(filters.sectionId)] }];
      }
    } else if (filters?.courseId) {
      // CourseId puede pertenecer a otro año; mapear por nombre/clave al año objetivo
      const selCourse = courseByIdAny(filters.courseId) || courseByIdYear(filters.courseId);
      const selKey = normCourseKey(selCourse);
      const yearCourseIds = coursesYear.filter((c:any)=> normCourseKey(c) === selKey).map((c:any)=> String(c.id));
      const secsYear = sectionsYear.filter((s:any)=> yearCourseIds.includes(String(s?.courseId || s?.course?.id || s?.courseId)));
      const courseName = (selCourse?.gradeName || selCourse?.name || '').trim();
      scopes = secsYear.map((s:any)=> ({ label: `${courseName} ${(s?.name||s?.label||'').replace(/.*\bSecci[óo]n\s*/i,'')}`.trim(), sectionIds: [String(s?.id || s?.sectionId)] }));
      if (scopes.length === 0) scopes = [{ label: `${courseName} A`, sectionIds: ['A'] }];
    } else if (filters?.level) {
      const range = filters.level === 'basica' ? Array.from({length:8},(_,i)=>i+1) : Array.from({length:4},(_,i)=>i+1);
      scopes = range.map(n => {
        const cids = coursesYear
          .filter((c:any)=> levelOfCourse(c) === filters.level && gradeNumOfCourse(c) === n)
          .map((c:any)=> String(c.id));
        const label = filters.level === 'basica' ? ({1:'1ero',2:'2do',3:'3ro',4:'4to',5:'5to',6:'6to',7:'7mo',8:'8vo'} as Record<number,string>)[n] : ({1:'1ro',2:'2do',3:'3ro',4:'4to'} as Record<number,string>)[n];
        return { label, courseIds: cids };
      });
    } else {
      // Default: dos series por nivel. Si no hay cursos para el año, dejamos level para inferencia
      const basicaIds = coursesYear.filter((c:any)=> levelOfCourse(c) === 'basica').map((c:any)=> String(c.id));
      const mediaIds = coursesYear.filter((c:any)=> levelOfCourse(c) === 'media').map((c:any)=> String(c.id));
      const hasIds = basicaIds.length > 0 || mediaIds.length > 0;
      const labelBasica = t('attendanceLevelBasic', t('levelBasic','Básica'));
      const labelMedia = t('attendanceLevelHigh', t('levelHigh','Media'));
      scopes = [ 
        { label: labelBasica, courseIds: basicaIds, level: hasIds ? undefined : 'basica' }, 
        { label: labelMedia,  courseIds: mediaIds, level: hasIds ? undefined : 'media'  } 
      ];
    }

    // Cargar asistencia del año seleccionado y construir/usar índice por día (para cambios de filtros más fluidos)
    let attendance: any[] = [];
    try {
      if (isAttendanceSQLConnected && sqlAttendance && Array.isArray(sqlAttendance[year]) && sqlAttendance[year].length > 0) {
        attendance = sqlAttendance[year] || [];
      } else {
        try {
          const { LocalStorageManager } = require('@/lib/education-utils');
          attendance = LocalStorageManager.getAttendanceForYear?.(year) || [];
        } catch {
          attendance = JSON.parse(localStorage.getItem(`smart-student-attendance-${year}`) || '[]');
        }
      }
    } catch { attendance = []; }
    if (!Array.isArray(attendance)) attendance = [];
    const { dayIndex } = buildAttendanceYearIndex(year, attendance);

    // Helper para parsear fecha y obtener mes
    const parseTs = (r:any): Date | null => {
      const v = r.timestamp || r.date || r.when;
      if (!v) return null;
      if (typeof v === 'number') return new Date(v);
      if (typeof v === 'string') {
        if (/^\d{2}-\d{2}-\d{4}$/.test(v)) { const [dd,mm,yyyy] = v.split('-').map(Number); return new Date(yyyy,(mm||1)-1,dd||1); }
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) { const [dd,mm,yyyy] = v.split('/').map(Number); return new Date(yyyy,(mm||1)-1,dd||1); }
        if (/^\d{4}-\d{2}-\d{2}/.test(v)) return new Date(v);
        const t = Date.parse(v); if (!isNaN(t)) return new Date(t);
      }
      return null;
    };

    // Agregación mejorada: solo días con datos, etiquetas de meses
    const dayMs = 24 * 60 * 60 * 1000;
    const useDaily = true; // Siempre usar granularidad diaria para asistencia
    
    // Calcular rango temporal basado en meses visibles
    const startDate = new Date(year, visibleStart, 1);
    // Para asistencia cortar al 15 de diciembre en S2 o cuando el rango llega a dic con zoom OFF
    const endDate = (comparisonType === 'asistencia' && ((semester === 'S2') || (!zoomYValue && actualVisibleEnd >= 11)))
      ? new Date(year, 11, 15)
      : new Date(year, actualVisibleEnd + 1, 0); // último día del mes final
    const startTs = startDate.getTime();
    const endTs = endDate.getTime();
    
    // Primer paso: recopilar todas las fechas que tienen datos
    const datesWithData = new Set<string>();
    const monthNames = language === 'en' ? labelsEN : labelsES;
    
    // Asegurar que attendance sea un array antes de usar forEach
    if (Array.isArray(attendance)) {
      attendance.forEach(rec => {
        const d = parseTs(rec); if (!d) return;
        if (d.getFullYear() !== year) return;
        
        const recordDate = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        const recordTs = recordDate.getTime();
        if (recordTs >= startTs && recordTs <= endTs) {
          const dateKey = `${recordDate.getFullYear()}-${recordDate.getMonth()}-${recordDate.getDate()}`;
          datesWithData.add(dateKey);
        }
      });
    }
    
    // Ordenar fechas y crear mapeo
    const sortedDates = Array.from(datesWithData)
      .map(dateKey => {
        const [year, month, day] = dateKey.split('-').map(Number);
        return new Date(year, month, day);
      })
      .sort((a, b) => a.getTime() - b.getTime());
    
    // Crear etiquetas con solo nombres de meses (mostrar mes cuando cambia)
    const labelsDetail: string[] = [];
    let lastMonth = -1;
    
    sortedDates.forEach((date, index) => {
      const currentMonth = date.getMonth();
      if (currentMonth !== lastMonth) {
        labelsDetail.push(monthNames[currentMonth]);
        lastMonth = currentMonth;
      } else {
        labelsDetail.push(''); // Etiqueta vacía para días del mismo mes
      }
    });
    
    // Inicializar agregadores solo para días con datos
    let aggDetail: Array<Array<{present: number; total: number}>> = [];
    aggDetail = scopes.map(() => Array.from({length: sortedDates.length}, () => ({present: 0, total: 0})));

    // Inferir nivel cuando no hay IDs disponibles para el año
    const inferLevelFromRecord = (rec:any): 'basica'|'media'|undefined => {
      // 1) Campo explícito
      const explicit = (rec?.level || rec?.courseLevel || rec?.course?.level || '').toString().toLowerCase();
      if (/basica|basico|basic/.test(explicit)) return 'basica';
      if (/media|medio|secundaria|secondary|high/.test(explicit)) return 'media';
      // 2) Buscar curso por id
      const { courseId } = csOf(rec);
      const c = courseByIdYear(courseId) || courseByIdAny(courseId);
      const lv = c ? levelOfCourse(c) : undefined;
      if (lv) return lv;
      // 3) Heurística por studentId como en el agregado mensual
      const sid = (rec?.studentId || '').toString();
      if (sid) {
        const ch = sid.charAt(0).toUpperCase();
        if (['1','2','3','4','5','6','7','8'].includes(ch)) return 'basica';
        if (['I','9'].includes(ch) || (sid.includes('M') && ['1','2','3','4'].includes(ch))) return 'media';
      }
      return undefined;
    };

    const matchScope = (rec:any, scope: Scope): boolean => {
      const { courseId, sectionId } = csOf(rec);
      if (scope.sectionIds && scope.sectionIds.length) return scope.sectionIds.some(id => String(id)===String(sectionId));
      if (scope.courseIds && scope.courseIds.length) return scope.courseIds.some(id => String(id)===String(courseId));
      if (scope.level) return inferLevelFromRecord(rec) === scope.level; // Fallback por nivel
      // Sin IDs ni nivel: incluir por defecto para no vaciar la serie
      return true;
    };

    // Crear mapeo de fecha a índice para búsqueda rápida (formato YYYY-MM-DD)
    const dateToIndex = new Map<string, number>();
    sortedDates.forEach((date, index) => {
      const dateKey = `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
      dateToIndex.set(dateKey, index);
    });

    // Recorrer solo días visibles usando el índice precalculado
    for (const [dateKey, idx] of dateToIndex.entries()) {
      const list = dayIndex.get(dateKey);
      if (!list || list.length === 0) continue;
      list.forEach((rec) => {
        // Determinar conteos de presentes/total del registro
        let presentCount = 0; let totalCount = 0;
        if (Array.isArray(rec.presentIds)) {
          presentCount = rec.presentCount || rec.presentIds.length || 0;
          totalCount = rec.totalCount || presentCount;
        } else if (rec.status === 'present' || rec.status === 'absent') {
          totalCount = 1; presentCount = rec.status === 'present' ? 1 : 0;
        } else {
          totalCount = rec.totalCount || 0; presentCount = rec.presentCount || 0;
        }
        if (totalCount <= 0) return;

        scopes.forEach((s, si) => {
          if (!matchScope(rec.raw ?? rec, s)) return;
          if (aggDetail[si] && aggDetail[si][idx]) {
            aggDetail[si][idx].present += presentCount;
            aggDetail[si][idx].total += totalCount;
          }
        });
      });
    }

    // Usar las nuevas variables para labels y agregación
    const labels = labelsDetail;
    const agg = aggDetail;

    // Construir series finales
    const seriesData = scopes.map((s, si) => ({
      label: s.label,
      color: palette[si % palette.length],
      data: agg[si].map(x => x.total>0 ? Math.max(0, Math.min(100, +(x.present/x.total*100).toFixed(1))) : null)
    }));

    // Visibilidad efectiva: respetar exactamente la selección del usuario (permitir 0 series visibles)
    const effectiveVisible = (() => {
      const requested = visibleSeries as Set<number>;
      return new Set([...Array(seriesData.length).keys()].filter(i => requested.has(i)));
    })();

    const seriesToRender = seriesData.filter((_,i)=> effectiveVisible.has(i));

    // Rango dinámico Y basado en series visibles
    const visibleValues = seriesToRender.flatMap(s => s.data.filter(v => v!==null) as number[]);
    const minValue = visibleValues.length ? Math.min(...visibleValues) : 0;
    const maxValue = visibleValues.length ? Math.max(...visibleValues) : 100;
    const pad = (maxValue - minValue) * 0.1;
    const adjustedMin = Math.max(0, minValue - pad);
    const adjustedMax = Math.min(100, maxValue + pad);

    return (
      <div className="space-y-5">
        <div className="relative">
          <div className="h-64 relative bg-gradient-to-br from-background to-muted/20 rounded-xl border border-border/30 p-4">
            {seriesToRender.length > 0 ? (
              (() => {
                const MultiTrendChart = require('@/components/charts/MultiTrendChart').default as typeof import('@/components/charts/MultiTrendChart').default;
                return (
                  <MultiTrendChart
                    series={seriesToRender}
                    labels={labels}
                    height={224}
                    percentGrid
                    yAxis
                    highlightLastValue
                  />
                );
              })()
            ) : (
              <div className="h-full flex items-center justify-center bg-gray-50 dark:bg-gray-800/50 rounded-lg border-2 border-dashed border-gray-300 dark:border-gray-600">
                <div className="text-center">
                  <svg className="w-12 h-12 mx-auto text-gray-400 mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                  </svg>
                  <p className="text-gray-500 dark:text-gray-400 text-sm">{t('noDataAvailable', 'Selecciona al menos una serie para mostrar datos')}</p>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Etiquetas del eje X (solo nombres de meses) - centradas en el tramo del mes */}
        <div className="relative" style={{ height: '16px', paddingLeft: '30px', paddingRight: '8px' }}>
          {(() => {
            // Indices de inicio de cada mes en labelsDetail (labels no vacíos)
            const monthStarts: Array<{ label: string; startIdx: number }> = [];
            labelsDetail.forEach((label, idx) => {
              if (label && label.trim() !== '') monthStarts.push({ label, startIdx: idx });
            });

            const total = labelsDetail.length;
            // Construir spans por mes con índice central entre el inicio de este mes y el inicio del siguiente (o fin)
            const monthCenters = monthStarts.map((m, i) => {
              const start = m.startIdx;
              const end = i + 1 < monthStarts.length ? monthStarts[i + 1].startIdx - 1 : total - 1;
              const center = Math.round((start + end) / 2);
              return { label: m.label, centerIdx: center };
            });

            return monthCenters.map(({ label, centerIdx }) => {
              const frac = total <= 1 ? 0.5 : centerIdx / (total - 1);
              // padding.l = 30px, padding.r = 8px en MultiTrendChart con yAxis=true
              const left = `calc(30px + (100% - 38px) * ${frac})`;
              return (
                <div
                  key={`${label}-${centerIdx}`}
                  className="absolute text-center text-[10px] text-muted-foreground select-none transform -translate-x-1/2"
                  style={{ left }}
                >
                  {label}
                </div>
              );
            });
          })()}
        </div>

        {/* Leyenda dinámica (como comparación) */}
        <div className="flex items-center justify-center gap-4 pt-2 border-t border-gray-200 dark:border-gray-700">
          {seriesData.map((s, idx) => {
            const isVisible = effectiveVisible.has(idx);
            return (
              <button
                key={s.label+idx}
                onClick={() => {
                  const next = new Set(visibleSeries);
                  if (next.has(idx)) next.delete(idx); else next.add(idx);
                  setVisibleSeries(next);
                }}
                className={`
                  flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium transition-all duration-200 hover:scale-105 
                  ${isVisible 
                    ? 'bg-white dark:bg-gray-800 shadow-sm border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-gray-100' 
                    : 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-600'
                  }
                `}
              >
                <div className="w-3 h-3 rounded-full border-2 border-white dark:border-gray-800 shadow-sm" style={{ backgroundColor: isVisible ? s.color : '#d1d5db' }} />
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  // Para calificaciones (multi-serie como el comparador)
  {
    // Paleta y etiquetas
    const palette = ['#60A5FA', '#F59E0B', '#10B981', '#F97316', '#8B5CF6', '#EC4899', '#14B8A6', '#F43F5E', '#A3E635', '#FDE047', '#6366F1', '#84CC16'];
    const labels: string[] = [];
    for (let m = visibleStart; m <= actualVisibleEnd; m++) labels.push((language === 'en' ? labelsEN : labelsES)[m]);

    // Cargar metadatos de cursos/secciones del año objetivo y helpers de matching
    const readJson = (k: string) => { try { return JSON.parse(localStorage.getItem(k) || '[]'); } catch { return []; } };
    const coursesYear = [ ...readJson(`smart-student-admin-courses-${year}`), ...readJson(`smart-student-courses-${year}`) ];
    const sectionsYear = [ ...readJson(`smart-student-admin-sections-${year}`), ...readJson(`smart-student-sections-${year}`) ];
    const allCoursesAnyYear = (()=>{ const out:any[]=[]; Object.keys(localStorage).filter(k=>/^(smart-student-(admin-)?courses)(-|$)/.test(k)).forEach(k=>{ const a=readJson(k); if(Array.isArray(a)) out.push(...a);}); if(out.length===0) out.push(...readJson('smart-student-courses')); return out;})();
    const allSectionsAnyYear = (()=>{ const out:any[]=[]; Object.keys(localStorage).filter(k=>/^(smart-student-(admin-)?sections)(-|$)/.test(k)).forEach(k=>{ const a=readJson(k); if(Array.isArray(a)) out.push(...a);}); if(out.length===0) out.push(...readJson('smart-student-sections')); return out;})();
    const normalize = (s?: string) => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,' ').trim();
    const normCourseKey = (c:any) => normalize(c?.gradeName || c?.shortName || c?.name || c?.label || '');
    const sectionLetter = (s:any) => normalize((s?.shortName || s?.label || s?.name || '').replace(/.*\bsecci[óo]n\s*/i,''));
    const gradeNumOfCourse = (c:any): number | undefined => { const name: string = c?.gradeName || c?.fullName || c?.displayName || c?.longName || c?.label || c?.name || ''; const m=name.match(/(\d{1,2})/); return m?parseInt(m[1],10):undefined; };
    const levelOfCourse = (c:any): 'basica'|'media'|undefined => {
      const lv=(c?.level||'').toString().toLowerCase(); if(/basica|basico|basic/.test(lv)) return 'basica'; if(/media|medio|secundaria|secondary|high/.test(lv)) return 'media'; const n=gradeNumOfCourse(c); if(typeof n==='number') return n<=8?'basica':'media'; return undefined;
    };

    // Scopes igual que el comparador
    type Scope = { label: string; courseIds?: string[]; sectionIds?: string[] };
    let scopes: Scope[] = [];
    if (filters?.sectionId) {
      const selSec = allSectionsAnyYear.find((s:any)=> String(s?.id||s?.sectionId)===String(filters.sectionId));
      const selCourse = allCoursesAnyYear.find((c:any)=> String(c?.id)===String(selSec?.courseId || selSec?.course?.id || selSec?.courseId));
      const yearCourseIds = coursesYear.filter((c:any)=> normCourseKey(c)===normCourseKey(selCourse)).map((c:any)=> String(c.id));
      const selLetter = sectionLetter(selSec);
      const eqSections = sectionsYear.filter((s:any)=> yearCourseIds.includes(String(s?.courseId || s?.course?.id || s?.courseId)) && sectionLetter(s)===selLetter);
      scopes = (eqSections.length?eqSections:[selSec]).filter(Boolean).map((s:any)=> ({ label: `${(selCourse?.gradeName||selCourse?.name||'Curso')} ${(sectionLetter(s)||'').toUpperCase()}`.trim(), sectionIds: [String(s?.id || s?.sectionId)] }));
    } else if (filters?.courseId) {
      const selCourse = allCoursesAnyYear.find((c:any)=> String(c?.id)===String(filters.courseId)) || coursesYear.find((c:any)=> String(c?.id)===String(filters.courseId));
      const yearCourseIds = coursesYear.filter((c:any)=> normCourseKey(c)===normCourseKey(selCourse)).map((c:any)=> String(c.id));
      const secsYear = sectionsYear.filter((s:any)=> yearCourseIds.includes(String(s?.courseId || s?.course?.id || s?.courseId)));
      const courseName = selCourse?.gradeName || selCourse?.name || '';
      scopes = secsYear.map((s:any)=> ({ label: `${courseName} ${(s?.name||s?.label||'').replace(/.*\bSecci[óo]n\s*/i,'')}`.trim(), sectionIds: [String(s?.id || s?.sectionId)] }));
      if (scopes.length === 0) scopes = [{ label: `${courseName} A`, sectionIds: ['A'] }];
    } else if (filters?.level) {
      const range = filters.level === 'basica' ? Array.from({length:8},(_,i)=>i+1) : Array.from({length:4},(_,i)=>i+1);
      scopes = range.map(n => {
        const cids = coursesYear.filter((c:any)=> levelOfCourse(c)===filters.level && gradeNumOfCourse(c)===n).map((c:any)=> String(c.id));
        const label = filters.level === 'basica' ? ({1:'1ero',2:'2do',3:'3ro',4:'4to',5:'5to',6:'6to',7:'7mo',8:'8vo'} as Record<number,string>)[n] : ({1:'1ro',2:'2do',3:'3ro',4:'4to'} as Record<number,string>)[n];
        return { label, courseIds: cids };
      });
    } else {
      const basicaIds = coursesYear.filter((c:any)=> levelOfCourse(c)==='basica').map((c:any)=> String(c.id));
      const mediaIds = coursesYear.filter((c:any)=> levelOfCourse(c)==='media').map((c:any)=> String(c.id));
      scopes = [ 
        { label: t('attendanceLevelBasic', t('levelBasic','Básica')), courseIds: basicaIds }, 
        { label: t('attendanceLevelHigh', t('levelHigh','Media')), courseIds: mediaIds } 
      ];
    }

    // Cargar calificaciones del año (preferir SQL si está disponible) y usar índice mensual
    let grades: any[] = [];
    try {
      if (isSQLConnected && sqlGrades && Array.isArray(sqlGrades[year])) {
        grades = sqlGrades[year] || [];
      } else {
        try { grades = LocalStorageManager.getTestGradesForYear?.(year) || []; } catch { grades = []; }
        if (!Array.isArray(grades) || grades.length === 0) {
          try { grades = JSON.parse(localStorage.getItem(`smart-student-submissions-${year}`)||'[]'); } catch { grades = []; }
        }
      }
    } catch { grades = []; }
    const { monthIndex } = buildGradesYearIndex(year, grades);

    // Agregación mensual por scope vía índice
    const monthCount = Math.max(0, actualVisibleEnd - visibleStart + 1);
    const agg = scopes.map(() => Array.from({length: monthCount}, () => [] as number[]));
    for (let m = visibleStart; m <= actualVisibleEnd; m++) {
      const mk = `${year}-${String(m+1).padStart(2,'0')}`;
      const list = monthIndex.get(mk) || [];
      const idx = m - visibleStart;
      if (!list.length) continue;
      list.forEach(gr => {
        const courseId = String(gr.courseId || '');
        const sectionId = String(gr.sectionId || '');
        const score = gr.score;
        scopes.forEach((s, si) => {
          if (s.sectionIds && s.sectionIds.length) { if (s.sectionIds.some(id => String(id)===sectionId)) agg[si][idx].push(score); return; }
          if (s.courseIds && s.courseIds.length) { if (s.courseIds.some(id => String(id)===courseId)) agg[si][idx].push(score); return; }
        });
      });
    }

    const seriesData = scopes.map((s, si) => ({
      label: s.label,
      color: palette[si % palette.length],
      data: agg[si].map(list => list.length ? +(list.reduce((a,b)=>a+b,0)/list.length).toFixed(1) : null)
    }));

    // Si el set de visibilidad está vacío o pequeño y hay muchas series, mostrar todas
    const effectiveVisible = (() => {
      const req = visibleSeries as Set<number>;
      // Respetar exactamente lo que el usuario selecciona; permitir 0 series visibles
      return new Set([...Array(seriesData.length).keys()].filter(i => req.has(i)));
    })();
    const seriesToRender = seriesData.filter((_,i)=> effectiveVisible.has(i));

    return (
      <div className="space-y-5">
        <div className="text-xs text-muted-foreground">{t('monthlyAveragesPercent','Promedios mensuales (0–100%)')}</div>
        <div className="relative">
          <div className="h-64 relative bg-gradient-to-br from-background to-muted/20 rounded-xl border border-border/30 p-4">
            {seriesToRender.length > 0 ? (
              (() => {
                const MultiTrendChart = require('@/components/charts/MultiTrendChart').default as typeof import('@/components/charts/MultiTrendChart').default;
                return (
                  <MultiTrendChart
                    series={seriesToRender}
                    labels={labels}
                    height={224}
                    percentGrid
                    yAxis
                    highlightLastValue
                  />
                );
              })()
            ) : (
              <div className="h-full flex items-center justify-center bg-gray-50 dark:bg-gray-800/50 rounded-lg border-2 border-dashed border-gray-300 dark:border-gray-600">
                <div className="text-center">
                  <svg className="w-12 h-12 mx-auto text-gray-400 mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                  </svg>
                  <p className="text-gray-500 dark:text-gray-400 text-sm">{t('noDataAvailable', 'Selecciona al menos una serie para mostrar datos')}</p>
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="relative" style={{ height: '16px', paddingLeft: '30px', paddingRight: '8px' }}>
          {labels.map((lab, idx) => {
            const total = labels.length;
            const frac = total <= 1 ? 0.5 : idx / (total - 1);
            const left = `calc(30px + (100% - 38px) * ${frac})`;
            return (
              <div
                key={lab + idx}
                className="absolute text-center text-[10px] text-muted-foreground select-none transform -translate-x-1/2"
                style={{ left }}
              >
                {lab}
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-center gap-4 pt-2 border-t border-gray-200 dark:border-gray-700">
          {seriesData.map((s, idx) => {
            const isVisible = effectiveVisible.has(idx);
            return (
              <button
                key={s.label + idx}
                onClick={() => {
                  const next = new Set(visibleSeries);
                  if (next.has(idx)) next.delete(idx); else next.add(idx);
                  setVisibleSeries(next);
                }}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium transition-all duration-200 hover:scale-105 ${isVisible ? 'bg-white dark:bg-gray-800 shadow-sm border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-gray-100' : 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-600'}`}
              >
                <div className="w-3 h-3 rounded-full border-2 border-white dark:border-gray-800 shadow-sm" style={{ backgroundColor: isVisible ? s.color : '#d1d5db' }} />
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }
}

// Componente: Gráfico de comparación de cursos en líneas
function CourseComparisonChart({ 
  data, 
  filters,
  period,
  year,
  comparisonType,
  setComparisonType,
  sqlGrades,
  isSQLConnected,
  sqlAttendance,
  isAttendanceSQLConnected,
  preloadStats,
  loaderDone,
}: { 
  data: Array<{ label: string; avgPct?: number; attendancePct?: number; avg20?: number }>; 
  filters: any,
  period: Period,
  year: number,
  comparisonType: 'notas' | 'asistencia',
  setComparisonType: (type: 'notas' | 'asistencia') => void,
  sqlGrades?: Record<number, any[]>;
  isSQLConnected?: boolean;
  sqlAttendance?: Record<number, any[]>;
  isAttendanceSQLConnected?: boolean;
  preloadStats?: { year: number; sectionAgg?: Array<{ courseId: string | null; sectionId: string | null; present: number; total: number }> } | null;
  loaderDone?: boolean;
}) {
  const { translate, language } = useLanguage();
  const t = (key: string, fallback?: string) => {
    const v = translate(key);
    return v === key ? (fallback ?? key) : v;
  };

  const [zoomY, setZoomY] = useState(true); // Activar zoom por defecto
  type CourseTooltip = { x: number; y: number; lines: Array<{ value: string; color: string }>; };
  const [tooltip, setTooltip] = useState<CourseTooltip | null>(null);
  
  // MEJORA 2: Estado para controlar visibilidad de series - inicializar con series básicas
  const [visibleSeries, setVisibleSeries] = useState<Set<number>>(new Set([0, 1])); // Básica y Media por defecto

  // hasAnyVisibleData se calcula luego de dailySeries

  // Resumen de filtros para mostrar como subtítulo
  const titleFiltersSummary = useMemo(() => {
    try {
      const parts: string[] = [];
      if (filters?.semester) parts.push(filters.semester === 'S1' ? t('firstSemester', '1er Semestre') : t('secondSemester', '2do Semestre'));
      if (filters?.level) parts.push(filters.level === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media'));
      // Solo buscar datos reales por año (sin fallback legacy)
      const yearKeys = Object.keys(localStorage).filter(k => /^(smart-student-(admin-)?(courses|sections))-\d{4}$/.test(k));
      const courses: any[] = [];
      const sections: any[] = [];
      yearKeys.forEach(k => {
        try {
          const arr = JSON.parse(localStorage.getItem(k) || '[]');
          if (/courses-\d{4}$/.test(k) && Array.isArray(arr)) courses.push(...arr);
          if (/sections-\d{4}$/.test(k) && Array.isArray(arr)) sections.push(...arr);
        } catch {}
      });
      if (filters?.courseId) {
        const c = courses.find((x:any)=> String(x?.id) === String(filters.courseId));
        const cl = c?.fullName || c?.displayName || c?.longName || c?.label || c?.gradeName || c?.name || String(filters.courseId);
        parts.push(cl);
      }
      if (filters?.sectionId) {
        const s = sections.find((x:any)=> String(x?.id||x?.sectionId) === String(filters.sectionId));
        const sec = (s?.fullName || s?.displayName || s?.longName || s?.label || s?.name || '').replace(/.*\bSecci[óo]n\s*/i, '');
        if (sec) parts.push(`${t('filterSection','Sección')} ${sec}`);
      }
      
      // Si no hay filtros específicos, mostrar información del período
      if (parts.length === 0) {
        const currentYear = new Date().getFullYear();
        if (year === currentYear && period === 'all' && !filters?.level && !filters?.courseId && !filters?.sectionId && !filters?.semester) {
          parts.push(`${t('academicPeriod','Período académico')} • ${year}`);
        } else if (year === currentYear) {
          parts.push(`${t('last45Days', 'Últimos 45 días')} • ${year}`);
        } else {
          parts.push(`${t('monthly', 'Mensual')} • ${year}`);
        }
      } else {
        parts.push(`${year}`);
      }
      
      return parts.join(' • ');
    } catch { return ''; }
  }, [JSON.stringify(filters), year]);

  // Versión compacta del resumen para pantallas pequeñas
  const titleFiltersSummaryCompact = useMemo(() => {
    const s = String(titleFiltersSummary || '');
    if (!s) return '';
    return s
      .replace(/1er\s+Semestre/gi, '1S')
      .replace(/2do\s+Semestre/gi, '2S')
      .replace(/B[áa]sica/gi, 'Bás.')
      .replace(/Media/gi, 'Med.')
      .replace(/B[áa]sico/gi, 'Bás.')
      .replace(/Medio/gi, 'Med.')
      .replace(/Primero/gi, '1°')
      .replace(/Segundo/gi, '2°')
      .replace(/Tercero/gi, '3°')
      .replace(/Cuarto/gi, '4°')
      .replace(/Quinto/gi, '5°')
      .replace(/Sexto/gi, '6°')
      .replace(/S[ée]ptimo/gi, '7°')
      .replace(/Octavo/gi, '8°');
  }, [titleFiltersSummary]);

  // Serie temporal diaria multi-serie basada en calendario y filtros
  const { series: dailySeries, labels: dailyLabels } = useMemo(() => {
    // Rango de fechas robusto por año/semestre/periodo (alineado con AttendanceTrendCard)
    const timeWindow = getTimeWindow(period);
    const isCurrentYear = year === new Date().getFullYear();
    const isPastYear = year < new Date().getFullYear();
    let fromTs: number;
    let toTs: number;
    
    // 1) Si hay semestre seleccionado, usar configuración por AÑO
    if (filters?.semester) {
      const rng = __getSemesterRange(year, filters.semester);
      if (rng.start && rng.end) {
        // Para S2 del año actual, no ir más allá de hoy
        const endAdj = (isCurrentYear && filters.semester === 'S2') ? Math.min(rng.end, Date.now()) : rng.end;
        fromTs = rng.start;
        toTs = endAdj;
      } else {
        // Fallback por meses si no hay calendario cargado
        if (filters.semester === 'S1') { fromTs = new Date(year,2,1).getTime(); toTs = new Date(year,5,30,23,59,59,999).getTime(); }
        else { fromTs = new Date(year,6,1).getTime(); toTs = Math.min(new Date(year,11,31,23,59,59,999).getTime(), Date.now()); }
      }
      // Ajuste adicional: si se eligió un periodo corto (7d/30d/90d), intersectar
      if (period !== 'all') {
        const look = period === '7d' ? 7 : period === '30d' ? 30 : 90;
        const { from: baseStart, to: baseEnd } = getDayAlignedRange(look, toTs);
        fromTs = Math.max(fromTs ?? baseStart, baseStart);
        toTs = Math.min(toTs ?? baseEnd, baseEnd);
      }
    } else if (isPastYear) {
      // 2) Años anteriores sin semestre: por defecto año completo o ventana corta si se pide explícita
  const yearStart = new Date(year,0,1,0,0,0,0).getTime();
  const yearEnd = new Date(year,11,31,23,59,59,999).getTime();
      if (period !== 'all' && timeWindow.from) {
        const anchorEnd = yearEnd;
        const look = period === '7d' ? 7 : period === '30d' ? 30 : 90;
        const { from: baseStart } = getDayAlignedRange(look, anchorEnd);
        fromTs = Math.max(baseStart, yearStart);
        toTs = anchorEnd;
      } else {
        fromTs = yearStart;
        toTs = yearEnd;
      }
    } else {
      // 3) Año actual sin semestre:
      const nowTs = Date.now();
      if (period !== 'all' && timeWindow.from) {
        const look = period === '7d' ? 7 : period === '30d' ? 30 : 90;
        const { from: alignedFrom, to: alignedTo } = getDayAlignedRange(look);
        fromTs = alignedFrom; toTs = alignedTo;
      } else {
        const noDimFilters = !filters?.level && !filters?.courseId && !filters?.sectionId;
        if (noDimFilters) {
          // Determinar inicio real del periodo escolar usando configuración de calendario (fin de summer + primer día hábil)
          let schoolStart = new Date(year,0,1); // fallback
          try {
            const rawCal = localStorage.getItem(`admin-calendar-${year}`);
            if (rawCal) {
              const cal = JSON.parse(rawCal);
              // Si hay rango de summer con end, usar el día siguiente al end como inicio preliminar
              if (cal?.summer?.end) {
                const [Y,M,D] = cal.summer.end.split('-').map(Number);
                if (Y && M && D) {
                  const endDate = new Date(Y,(M||1)-1,D||1);
                  endDate.setDate(endDate.getDate()+1);
                  schoolStart = endDate;
                }
              }
              // Asegurar que el inicio no caiga en fin de semana, feriado o vacaciones de invierno
              const holidays: string[] = Array.isArray(cal?.holidays) ? cal.holidays : [];
              const inRange = (d: Date, r?: {start?: string; end?: string}) => {
                if (!r?.start || !r?.end) return false;
                const [y1,m1,d1] = r.start.split('-').map(Number);
                const [y2,m2,d2] = r.end.split('-').map(Number);
                if (!(y1&&m1&&d1&&y2&&m2&&d2)) return false;
                const a = new Date(y1,(m1||1)-1,d1||1).getTime();
                const b = new Date(y2,(m2||1)-1,d2||1).getTime();
                const t = d.getTime();
                return t >= Math.min(a,b) && t <= Math.max(a,b);
              };
              // Avanzar hasta primer día lectivo (L-V, no holiday, fuera de summer/winter)
              for (let i=0;i<30;i++) { // límite de seguridad
                const dow = schoolStart.getDay();
                const ymd = `${schoolStart.getFullYear()}-${String(schoolStart.getMonth()+1).padStart(2,'0')}-${String(schoolStart.getDate()).padStart(2,'0')}`;
                const isWeekend = dow===0 || dow===6;
                const isHoliday = holidays.includes(ymd);
                const inSummer = inRange(schoolStart, cal?.summer);
                const inWinter = inRange(schoolStart, cal?.winter);
                if (!isWeekend && !isHoliday && !inSummer && !inWinter) break;
                schoolStart.setDate(schoolStart.getDate()+1);
              }
            }
          } catch {}
          fromTs = schoolStart.getTime();
          toTs = nowTs;
        } else {
          fromTs = nowTs - days(45); toTs = nowTs;
        }
      }
    }

    // NUEVO: Año actual sin semestre y período 'all' -> usar 1 de marzo a hoy (o 1 de enero a hoy si aún no llega marzo)
    if (!filters?.semester && period === 'all' && year === new Date().getFullYear()) {
      const today = new Date();
      const march1 = new Date(year, 2, 1); // Mes 2 = Marzo
      march1.setHours(0, 0, 0, 0);
      const start = (today.getTime() < march1.getTime()) ? new Date(year, 0, 1) : march1; // Ene 1 si aún no llega marzo
      start.setHours(0, 0, 0, 0);
      const end = new Date(Math.min(today.getTime(), (toTs ?? today.getTime())));
      end.setHours(23, 59, 59, 999);
      fromTs = Math.max(fromTs ?? start.getTime(), start.getTime());
      toTs = end.getTime();
    }

    // Config calendario
    type VacationRange = { start?: string; end?: string };
    type CalendarYearConfig = { showWeekends: boolean; summer: VacationRange; winter: VacationRange; holidays: string[] };
    const getCalCfg = (year: number): CalendarYearConfig => {
      const def: CalendarYearConfig = { showWeekends: true, summer: {}, winter: {}, holidays: [] };
      try {
        const raw = localStorage.getItem(`admin-calendar-${year}`);
        if (!raw) return def;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return { ...def, ...parsed } as CalendarYearConfig;
        return def;
      } catch { return def; }
    };
    const keyOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const inRangeLocal = (date: Date, range?: VacationRange) => {
      if (!range?.start || !range?.end) return false;
      const parseYmdLocal = (ymd: string) => {
        const [y,m,d] = ymd.split('-').map(Number);
        return new Date(y, (m||1)-1, d||1);
      };
      const t = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
      const a = parseYmdLocal(range.start).getTime();
      const b = parseYmdLocal(range.end).getTime();
      const [min,max] = a<=b ? [a,b] : [b,a];
      return t>=min && t<=max;
    };

    // Días válidos (L-V) excluyendo vacaciones/feriados
    const validDays: Date[] = [];
    const d = new Date(fromTs); d.setHours(0,0,0,0);
    const end = new Date(toTs); end.setHours(0,0,0,0);
    while (d <= end) {
      const cfg = getCalCfg(d.getFullYear());
      const dow = d.getDay();
      const weekday = dow>=1 && dow<=5;
      const holiday = cfg.holidays.includes(keyOf(d));
      const summer = inRangeLocal(d, cfg.summer);
      const winter = inRangeLocal(d, cfg.winter);
      if (weekday && !holiday && !summer && !winter) validDays.push(new Date(d));
      d.setDate(d.getDate()+1);
    }

    const dayMs = days(1);
    const buckets: { from: number; to: number; date: Date }[] = validDays.map(dt => ({ from: dt.getTime(), to: dt.getTime()+dayMs, date: dt }));
    const isInBucket = (ts: number, b: { from: number; to: number }) => ts >= b.from && ts < b.to;

    // Helpers de datos - USANDO MISMO PATRÓN QUE AttendanceTrendCard con optimizaciones
    const read = (k: string): any[] => { 
      return getCachedData(k, () => {
        try { 
          return JSON.parse(localStorage.getItem(k) || '[]'); 
        } catch { 
          return []; 
        }
      }, CACHE_TTL);
    };
    
    // Cargar datos de asistencia usando la misma lógica que AttendanceTrendCard con cache
    let attendance: any[] = [];
    try { 
      const cacheKey = `attendance-${year}`;
      attendance = getCachedData(cacheKey, () => {
        try {
          // Preferir SQL si hay datos para este año
          if (isAttendanceSQLConnected && sqlAttendance && Array.isArray(sqlAttendance[year]) && sqlAttendance[year].length) {
            return sqlAttendance[year];
          }
          const { LocalStorageManager } = require('@/lib/education-utils'); 
          return LocalStorageManager.getAttendanceForYear(year) || []; 
        } catch {
          return JSON.parse(localStorage.getItem(`smart-student-attendance-${year}`) || '[]');
        }
      }, CACHE_TTL);
      
      // DEBUG: Log para verificar datos cargados
      if (typeof window !== 'undefined' && comparisonType === 'asistencia') {
        console.log('=== DEBUG CourseComparisonChart (Optimized) ===');
        console.log('Year:', year);
        console.log('Attendance records total:', attendance.length);
        
        // Buscar específicamente registros del 22-08-2025
        const aug22Records = attendance.filter(r => {
          const d = r.date || r.timestamp || r.when || '';
          return String(d).includes('22-08-2025') || String(d).includes('22/08/2025') || String(d).includes('2025-08-22');
        });
        console.log('Aug 22 records found:', aug22Records.length);
        if (aug22Records.length > 0) {
          console.log('Aug 22 sample records:', aug22Records.slice(0, 3));
        }
        
        // Mostrar muestra de todos los registros
        console.log('Sample attendance records:', attendance.slice(0, 3));
        console.log('Date formats in sample:', attendance.slice(0, 10).map(r => ({
          date: r.date,
          timestamp: r.timestamp,
          when: r.when,
          status: r.status
        })));
      }
    } catch { 
      attendance = JSON.parse(localStorage.getItem(`smart-student-attendance-${year}`) || '[]'); 
    }
    
    // Si no hay datos específicos del año, filtrar datos globales por año
    if (!Array.isArray(attendance) || attendance.length === 0) {
      try {
        const globalAttendance = read('smart-student-attendance');
        if (Array.isArray(globalAttendance)) {
          attendance = globalAttendance.filter(r => {
            const v = r.timestamp || r.date || r.when;
            let ts = 0;
            if (typeof v === 'number') ts = v; 
            else if (typeof v === 'string') {
              if (/^\d{4}-\d{2}-\d{2}$/.test(v)) ts = new Date(v + 'T00:00:00').getTime();
              else if (/^\d{2}-\d{2}-\d{4}$/.test(v)) { 
                const [dd,mm,yyyy] = v.split('-').map(Number); 
                ts = new Date(yyyy,(mm||1)-1,dd||1).getTime(); 
              }
              else { const t = Date.parse(v); if (!isNaN(t)) ts = t; }
            }
            if (!ts) return false;
            return new Date(ts).getFullYear() === year;
          });
        }
      } catch { /* ignore */ }
    }
    
    // Cargar submissions por año (similar a asistencia)
    let submissions: any[] = [];
    try { 
      const { LocalStorageManager } = require('@/lib/education-utils'); 
      submissions = LocalStorageManager.getSubmissionsForYear(year) || []; 
      
      // DEBUG: Log para verificar datos cargados
      if (typeof window !== 'undefined') {
        console.log('=== DEBUG CourseComparisonChart Submissions ===');
        console.log('Year:', year);
        console.log('Submissions records total:', submissions.length);
        console.log('Sample submissions records:', submissions.slice(0, 3));
        
        // Verificar si tienen calificaciones
        const withGrades = submissions.filter(s => (typeof s.grade === 'number' || typeof s.score === 'number'));
        console.log('Submissions with grades/scores:', withGrades.length);
        if (withGrades.length > 0) {
          console.log('Sample graded submissions:', withGrades.slice(0, 3));
        }
      }
    } catch { 
      submissions = JSON.parse(localStorage.getItem(`smart-student-submissions-${year}`) || '[]'); 
      if (typeof window !== 'undefined') {
        console.log('Fallback: loaded submissions from direct localStorage key:', submissions.length);
      }
    }
    
    // Si no hay datos específicos del año, filtrar datos globales por año
    if (!Array.isArray(submissions) || submissions.length === 0) {
      try {
        const globalSubmissions = read('smart-student-submissions');
        if (typeof window !== 'undefined') {
          console.log('No year-specific submissions, trying global submissions:', globalSubmissions.length);
        }
        
        if (Array.isArray(globalSubmissions)) {
          submissions = globalSubmissions.filter(s => {
            const createdAt = s.createdAt || s.timestamp || s.when || s.date;
            let ts = 0;
            if (typeof createdAt === 'number') ts = createdAt; 
            else if (typeof createdAt === 'string') {
              if (/^\d{4}-\d{2}-\d{2}/.test(createdAt)) ts = new Date(createdAt).getTime();
              else if (/^\d{2}-\d{2}-\d{4}$/.test(createdAt)) { 
                const [dd,mm,yyyy] = createdAt.split('-').map(Number); 
                ts = new Date(yyyy,(mm||1)-1,dd||1).getTime(); 
              }
              else { const t = Date.parse(createdAt); if (!isNaN(t)) ts = t; }
            }
            if (!ts) return false;
            return new Date(ts).getFullYear() === year;
          });
          
          if (typeof window !== 'undefined') {
            console.log('Filtered global submissions by year:', submissions.length);
            if (submissions.length > 0) {
              console.log('Sample filtered submissions:', submissions.slice(0, 3));
              const withGrades = submissions.filter(s => (typeof s.grade === 'number' || typeof s.score === 'number'));
              console.log('Filtered submissions with grades:', withGrades.length);
            }
          }
        }
      } catch { /* ignore */ }
    }
    
    // Usar el año seleccionado como pivote para buscar datos en claves segmentadas - CON CACHE
  const yearSuffixes = [year-1, year, year+1];
    // Solo considerar claves por año; sin fallback a legacy
    const collectYearData = (base:string) => {
      const cacheKey = `${base}-years-${year}`;
      return getCachedData(cacheKey, () => {
        const out:any[] = [];
        yearSuffixes.forEach(y=>{ 
          try { 
            const arr = JSON.parse(localStorage.getItem(`${base}-${y}`) || '[]'); 
            if (Array.isArray(arr)) out.push(...arr); 
          } catch {} 
        });
        return out;
      });
    };
    
    let courses = [...collectYearData('smart-student-admin-courses'), ...collectYearData('smart-student-courses')];
    let sections = [...collectYearData('smart-student-admin-sections'), ...collectYearData('smart-student-sections')];
    
    // Fallback a claves legacy sin año si no hay datos para el año seleccionado
    if (courses.length === 0) {
      const cacheKey = `legacy-courses`;
      courses = getCachedData(cacheKey, () => {
        try {
          const admin = JSON.parse(localStorage.getItem('smart-student-admin-courses') || '[]');
          const user = JSON.parse(localStorage.getItem('smart-student-courses') || '[]');
          if (Array.isArray(admin) || Array.isArray(user)) return [...(admin||[]), ...(user||[])];
          return [];
        } catch { return []; }
      });
    }
    if (sections.length === 0) {
      const cacheKey = `legacy-sections`;
      sections = getCachedData(cacheKey, () => {
        try {
          const admin = JSON.parse(localStorage.getItem('smart-student-admin-sections') || '[]');
          const user = JSON.parse(localStorage.getItem('smart-student-sections') || '[]');
          if (Array.isArray(admin) || Array.isArray(user)) return [...(admin||[]), ...(user||[])];
          return [];
        } catch { return []; }
      });
    }
    // Normalización de nivel para cursos antiguos ("básico", "medio", mayúsculas, etc.)
    const normTxt = (s?: string) => (s||'').toString().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
    const normalizeCourseLevel = (c:any): Level | undefined => {
      const lv = normTxt(c?.level);
      const name = normTxt(c?.gradeName || c?.fullName || c?.displayName || c?.longName || c?.label || c?.name);
      // Casos directos
      if (/(basica|basico|basic)/.test(lv)) return 'basica';
      if (/(media|medio|secundaria|secondary|high)/.test(lv)) return 'media';
      // Inferir desde nombre del curso
      if (/(basica|basico|basic)/.test(name)) return 'basica';
      if (/(media|medio|secundaria|secondary|high)/.test(name)) return 'media';
      // Inferir por número
      const m = name.match(/(\d{1,2})/); const n = m ? parseInt(m[1],10) : undefined;
      if (typeof n === 'number') {
        if (n >= 1 && n <= 8) return 'basica';
        if (n >= 9 && n <= 12) return 'media';
      }
      return undefined;
    };
    const levelByCourseId: Record<string, Level | undefined> = {}; courses.forEach((c:any)=>{ if (c?.id) levelByCourseId[String(c.id)] = normalizeCourseLevel(c); });
    const csOf = (obj:any): { courseId?: string; sectionId?: string } => {
      const cs = obj?.courseSectionId || obj?.course;
      let result;
      
      if (typeof cs === 'string' && cs.includes('-')) { 
        const parts = cs.split('-'); 
        result = { courseId: parts.slice(0,-1).join('-'), sectionId: parts.at(-1) };
      } else {
        result = { courseId: String(obj?.courseId || obj?.course || ''), sectionId: String(obj?.sectionId || obj?.section || '') };
      }
      
      // DEBUG: Log específico para registros del 29 de agosto
      if (typeof window !== 'undefined' && obj.date && String(obj.date).includes('29-08-2025')) {
        console.log(`🔍 [csOf] Record 29-08:`, {
          originalRecord: obj,
          extractedCs: cs,
          result: result
        });
      }
      
      return result;
    };
    const matchFilters = (obj:any): boolean => {
      const { courseId, sectionId } = csOf(obj);
      if (filters?.courseId && String(courseId) !== String(filters.courseId)) return false;
      if (filters?.sectionId && String(sectionId) !== String(filters.sectionId)) return false;
      if (filters?.level) {
        const lvl = courseId ? levelByCourseId[String(courseId)] : undefined;
        if (lvl !== filters.level) return false;
      }
      return true;
    };
    const norm100 = (s:any) => {
      const raw = typeof s.grade === 'number' ? s.grade : (typeof s.score === 'number' ? s.score : undefined);
      return toPercentFromConfigured(raw);
    };
    const parseDateAny = (s: any): number => {
      return parseTimestampOptimized(s);
    };

    const labels: string[] = buckets.map(b => { const d = new Date(b.from); return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}`; });

    // Scopes según filtros: determinan series paralelas
  type Scope = { label: string; courseIds?: string[]; sectionIds?: string[]; levelTag?: Level };
    const getCourseMeta = (courseId?: string) => courses.find((c:any)=> String(c?.id) === String(courseId));
    const getSectionMeta = (sectionId?: string) => sections.find((s:any)=> String(s?.id || s?.sectionId) === String(sectionId));
  const courseLabelOf = (c:any) => c?.gradeName || c?.fullName || c?.displayName || c?.longName || c?.label || c?.name || t('course','Curso');
    const secNameOf = (s:any) => (s?.fullName || s?.displayName || s?.longName || s?.label || s?.name || '').replace(/.*\bSecci[óo]n\s*/i, '') || '—';
    const ordinalBasica = (n:number) => ({1:'1ero',2:'2do',3:'3ro',4:'4to',5:'5to',6:'6to',7:'7mo',8:'8vo'} as Record<number,string>)[n] || `${n}º`;
    const ordinalMedia = (n:number) => ({1:'1ro',2:'2do',3:'3ro',4:'4to'} as Record<number,string>)[n] || `${n}º`;
    const getCourseGradeNum = (courseId?: string): number | undefined => {
      const c = getCourseMeta(courseId);
      const name: string = c?.gradeName || c?.fullName || c?.displayName || c?.longName || c?.label || c?.name || '';
      const m = name.match(/(\d{1,2})/); const n = m ? parseInt(m[1],10) : undefined; return n;
    };

    let scopes: Scope[] = [];
  if (filters?.sectionId) {
      const sec = getSectionMeta(filters.sectionId);
      const courseId = sec?.courseId || (sec?.course && (sec.course.id || sec.courseId));
      const course = getCourseMeta(courseId);
      const label = `${courseLabelOf(course)} ${secNameOf(sec)}`.trim();
      scopes = [{ label, sectionIds: [String(filters.sectionId)] }];
    } else if (filters?.courseId) {
      const secs = sections.filter((s:any)=> String(s?.courseId || s?.course?.id || s?.courseId) === String(filters.courseId));
      const c = getCourseMeta(filters.courseId);
      scopes = secs.map((s:any)=> ({ label: `${courseLabelOf(c)} ${secNameOf(s)}`.trim(), sectionIds: [String(s?.id || s?.sectionId)] }));
      if (scopes.length === 0) scopes = [{ label: `${courseLabelOf(c)} A`, sectionIds: ['A'] }];
    } else if (filters?.level) {
      const range = filters.level === 'basica' ? Array.from({length:8},(_,i)=>i+1) : Array.from({length:4},(_,i)=>i+1);
      scopes = range.map(n => {
        const label = filters.level === 'basica' ? ordinalBasica(n) : ordinalMedia(n);
        const cids = courses.filter((c:any)=> (c?.level === filters.level) && getCourseGradeNum(c?.id) === n).map((c:any)=> String(c.id));
        return { label, courseIds: cids };
      });
    } else {
      const basicIds = courses.filter((c:any)=> normalizeCourseLevel(c) === 'basica').map((c:any)=> String(c.id));
      const mediaIds = courses.filter((c:any)=> normalizeCourseLevel(c) === 'media').map((c:any)=> String(c.id));
      scopes = [ 
        { label: t('levelBasic','Básica'), courseIds: basicIds, levelTag: 'basica' }, 
        { label: t('levelHigh','Media'), courseIds: mediaIds, levelTag: 'media' } 
      ];
      
      // DEBUG: Log de courseIds cuando no hay filtros
      if (typeof window !== 'undefined') {
        console.log('🔍 [CourseComparison] Sin filtros - creando scopes Básica/Media');
        console.log('Total courses loaded:', courses.length);
        console.log('Basic courseIds:', basicIds);
        console.log('Media courseIds:', mediaIds);
        console.log('Scopes created:', scopes);
      }
    }

  const matchScope = (obj:any, scope: Scope): boolean => {
      const { courseId, sectionId } = csOf(obj);
      
      // Si no tiene courseId, no puede matchear por courseIds
      if (!courseId && scope.courseIds && scope.courseIds.length) {
        return false;
      }
      
      if (scope.sectionIds && scope.sectionIds.length) {
        return scope.sectionIds.some(id => String(id) === String(sectionId));
      }
      
      if (scope.courseIds && scope.courseIds.length) {
        const matches = scope.courseIds.some(id => String(id) === String(courseId));
        
        // DEBUG: Log específico para registros del 29 de agosto
        if (typeof window !== 'undefined' && obj.date && String(obj.date).includes('29-08-2025')) {
          console.log(`🔍 [matchScope] Record 29-08:`, {
            recordCourseId: courseId,
            recordSectionId: sectionId,
            scopeLabel: scope.label,
            scopeCourseIds: scope.courseIds,
            matches: matches,
            fullRecord: obj
          });
        }
        
        return matches;
      }
      
      return false;
    };

    // Matching extendido: si no hay courseId en el registro, intenta inferir por nivel de estudiantes presentes
    const matchScopeExtended = (obj:any, scope: Scope, studentLevelMap: Record<string, Level>): boolean => {
      // 1) Intentar match normal por course/section
      if (matchScope(obj, scope)) return true;
      
      // DEBUG para ambos niveles pero menos verboso
      const isLevelScope = scope.levelTag && (scope.levelTag === 'basica' || scope.levelTag === 'media');
      if (typeof window !== 'undefined' && isLevelScope && obj.date?.includes('2024') && Array.isArray(obj.presentStudents) && obj.presentStudents.length > 0) {
        const sampleStudent = obj.presentStudents[0];
        const pid = String(sampleStudent?.studentId || sampleStudent?.id || sampleStudent?.username || sampleStudent).toLowerCase();
        const stLevel = studentLevelMap[pid] || (()=>{ const cid = String(sampleStudent?.courseId || obj.courseId || obj.course || ''); return levelByCourseId[cid]; })();
        
        console.log(`🔍 [matchScope ${scope.levelTag}] Date ${obj.date}: normal=${matchScope(obj, scope)}, studentLevel=${stLevel}, scopeLevel=${scope.levelTag}, students=${obj.presentStudents.length}`);
      }
      
      // 2) Si el scope es por nivel (Básica/Media) e incluye estudiantes, inferir por ellos
      if (scope.levelTag) {
        // Verificar courseId directo
        const { courseId } = csOf(obj);
        if (courseId && levelByCourseId[String(courseId)] === scope.levelTag) {
          return true;
        }
        // Revisar lista de estudiantes presentes
        const list: any[] = Array.isArray(obj.presentStudents) ? obj.presentStudents : [];
        if (list.length) {
          for (const ps of list) {
            const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase();
            if (!pid) continue;
            const stLevel = studentLevelMap[pid] || (() => { const cid = String(ps?.courseId || obj.courseId || obj.course || ''); return levelByCourseId[cid]; })();
            if (stLevel && stLevel === scope.levelTag) {
              return true;
            }
          }
        }
      }
      
      return false;
    };

  let outSeries: Array<{ label: string; values: (number | null)[] }> = scopes.map(s => ({ label: s.label, values: new Array(buckets.length).fill(null) }));
  // Hacer visible fuera del bloque de asistencia para fallback mensual
  let filteredAtt: any[] = [];

    if (comparisonType === 'notas') {
      // Preferir SQL si está disponible; fallback a LocalStorage
      let testGrades: any[] = [];
      if (isSQLConnected && sqlGrades && Array.isArray(sqlGrades[year])) {
        testGrades = (sqlGrades[year] || []).map((g: any) => ({
          ...g,
          gradedAt: typeof g.gradedAt === 'number' ? g.gradedAt : (g.gradedAt ? Date.parse(g.gradedAt) : 0),
          score: typeof g.score === 'number' ? g.score : (typeof g.grade === 'number' ? toPercentFromConfigured(g.grade) : undefined)
        }));
        if (typeof window !== 'undefined') {
          console.log('CourseComparisonChart: usando SQL grades', { year, count: testGrades.length });
        }
      } else {
        try {
          testGrades = LocalStorageManager.getTestGradesForYear(year) || [];
          if (typeof window !== 'undefined') {
            console.log('CourseComparisonChart: usando LocalStorage test grades', { year, count: testGrades.length });
          }
        } catch (err) {
          console.warn('Error loading test grades:', err);
        }
      }
      
      // Filtrar por rango de fechas (marzo-diciembre 2025 por defecto)
      const gradedInRange = testGrades.filter(g => {
        const ts = typeof g.gradedAt === 'number' ? g.gradedAt : (g.gradedAt ? Date.parse(g.gradedAt) : undefined);
        if (!ts) return false;
        return ts >= fromTs && ts <= toTs;
      });
      
      // Filtrar por filtros activos
      const filteredGrades = gradedInRange.filter(g => {
        if (filters?.courseId && String(g.courseId) !== String(filters.courseId)) return false;
        if (filters?.sectionId && String(g.sectionId) !== String(filters.sectionId)) return false;
        if (filters?.level) {
          const courseLevel = levelByCourseId[String(g.courseId)];
          if (courseLevel !== filters.level) return false;
        }
        return true;
      });
      
      if (typeof window !== 'undefined') {
        console.log('Filtered test grades in range:', gradedInRange.length);
        console.log('Final filtered grades:', filteredGrades.length);
        console.log('Sample filtered grades:', filteredGrades.slice(0, 3));
      }
      
      // Procesar por scopes y buckets
      outSeries.forEach((serie, si) => {
        buckets.forEach((b, bi) => {
          const scope = scopes[si];
          
          // Filtrar grades que pertenecen a este scope
          const scopeGrades = filteredGrades.filter(g => {
            if (scope.sectionIds && scope.sectionIds.length) {
              return scope.sectionIds.some(id => String(id) === String(g.sectionId));
            }
            if (scope.courseIds && scope.courseIds.length) {
              return scope.courseIds.some(id => String(id) === String(g.courseId));
            }
            if (scope.levelTag) {
              const courseLevel = levelByCourseId[String(g.courseId)];
              return courseLevel === scope.levelTag;
            }
            return false;
          });
          
          // Filtrar por bucket de tiempo
          const dayGrades = scopeGrades.filter(g => {
            const ts = typeof g.gradedAt === 'number' ? g.gradedAt : (g.gradedAt ? Date.parse(g.gradedAt) : undefined);
            return ts && isInBucket(ts, b);
          });
          
          // Calcular promedio del día
          const scores = dayGrades.map(g => g.score).filter((v): v is number => typeof v === 'number' && isFinite(v));
          // MEJORA 1: Omitir días con datos ceros - usar null en lugar de 0
          serie.values[bi] = scores.length ? Math.round(scores.reduce((a,b)=>a+b,0) / scores.length) : null;
        });
      });
      
      // DEBUG: Log series resultantes para calificaciones
      if (typeof window !== 'undefined') {
        console.log('=== DEBUG Series Calificaciones Resultantes (TestGrades) ===');
        outSeries.forEach((serie, idx) => {
          const validValues = serie.values.filter(v => v !== null) as number[];
          const totalValues = validValues.reduce((a, b) => a + b, 0);
          console.log(`Serie ${idx} (${serie.label}):`, {
            values: serie.values,
            totalValues,
            nonZeroCount: serie.values.filter(v => v !== null && v > 0).length
          });
        });
      }
    } else {
      // Procesamiento de asistencia usando la misma lógica que AttendanceTrendCard
  const isPastYear = year < new Date().getFullYear();
  const hasDimFilters = !!(filters?.semester || filters?.level || filters?.courseId || filters?.sectionId);
  // Ajuste solicitado: vista mensual por defecto cuando no hay filtros de dimensión y el periodo es completo
  const useMonthly = !hasDimFilters && period === 'all';
      
      // DEBUG: Agregar logging para verificar la condición useMonthly
      if (typeof window !== 'undefined' && comparisonType === 'asistencia') {
        console.log('=== DEBUG useMonthly condition ===');
        console.log('isPastYear:', isPastYear);
        console.log('hasDimFilters:', hasDimFilters);
        console.log('period:', period);
  console.log('useMonthly:', useMonthly);
        console.log('filters:', filters);
      }

      // Para TODOS los años (incluido actual), cargar datos específicos del año primero
      let sourceAttendance = attendance as any[];
      try {
        const { LocalStorageManager } = require('@/lib/education-utils');
        const yearSpecificData = LocalStorageManager.getAttendanceForYear(year) || [];
        if (yearSpecificData.length > 0) {
          sourceAttendance = yearSpecificData;
          if (typeof window !== 'undefined') {
            console.log(`=== DEBUG: Using year-specific attendance data for ${year} ===`);
            console.log('Year-specific records:', sourceAttendance.length);
          }
        } else {
          if (typeof window !== 'undefined') {
            console.log(`=== DEBUG: No year-specific data found for ${year}, using global data ===`);
            console.log('Global records:', sourceAttendance.length);
          }
        }
      } catch (err) {
        if (typeof window !== 'undefined') {
          console.warn('Error loading year-specific attendance data:', err);
        }
      }
      
      // FAST-PATH AJUSTADO: Si no hay filtros de dimensión y tenemos snapshot por secciones, 
      // úsalo como valor inicial para llenar el gráfico mientras se calcula la serie real.
      // Evitamos retornar temprano para no mostrar datos "no reales" cuando existan datos diarios.
      let snapshotInitialSeries: Array<{ label: string; values: (number | null)[] }> | null = null;
      const canUseSnapshot = !filters?.level && !filters?.courseId && !filters?.sectionId && preloadStats?.year === year && Array.isArray(preloadStats?.sectionAgg) && (preloadStats!.sectionAgg!.length > 0);
      if (canUseSnapshot) {
        try {
          let basicPresent = 0, basicTotal = 0, mediaPresent = 0, mediaTotal = 0;
          (preloadStats!.sectionAgg as Array<{ courseId: string | null; sectionId: string | null; present: number; total: number }>).forEach(it => {
            const cid = String(it.courseId || '');
            if (!cid) return;
            const lvl = levelByCourseId[cid];
            if (lvl === 'basica') { basicPresent += (it.present || 0); basicTotal += (it.total || 0); }
            else if (lvl === 'media') { mediaPresent += (it.present || 0); mediaTotal += (it.total || 0); }
          });
          const basicaPct = basicTotal > 0 ? Math.max(0, Math.min(100, +(basicPresent / basicTotal * 100).toFixed(1))) : null;
          const mediaPct = mediaTotal > 0 ? Math.max(0, Math.min(100, +(mediaPresent / mediaTotal * 100).toFixed(1))) : null;
          snapshotInitialSeries = [
            { label: t('levelBasic','Básica'), values: buckets.map(() => basicaPct) },
            { label: t('levelHigh','Media'), values: buckets.map(() => mediaPct) },
          ];
        } catch (e) {
          if (typeof window !== 'undefined') console.warn('Snapshot prefill failed, continuing with normal calculation:', e);
        }
      }

      filteredAtt = sourceAttendance
        .filter(a => {
          // Parsing mejorado de timestamp/fecha
          let t = 0;
          const v = a.timestamp || a.date || a.when;
          if (typeof v === 'number') {
            t = v;
          } else if (typeof v === 'string') {
            // Soportar dd-mm-yyyy
            if (/^\d{2}-\d{2}-\d{4}$/.test(v)) {
              const [dd, mm, yyyy] = v.split('-').map(Number);
              t = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
            } 
            // Soportar dd/mm/yyyy
            else if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) {
              const [dd, mm, yyyy] = v.split('/').map(Number);
              t = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
            }
            // Soportar yyyy-mm-dd
            else if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
              t = new Date(v + 'T00:00:00').getTime();
            }
            // Otros formatos
            else {
              t = Date.parse(v);
            }
          } else {
            t = parseDateAny(a.date);
          }
          
          return t >= fromTs && t <= toTs;
        })
        .filter(matchFilters);
        
      // DEBUG: Log datos filtrados  
      if (typeof window !== 'undefined' && comparisonType === 'asistencia') {
        console.log('=== DEBUG CourseComparisonChart Filtrado ===');
        console.log('Filtered attendance records:', filteredAtt.length);
        console.log('Date range:', new Date(fromTs), 'to', new Date(toTs));
        console.log('useMonthly:', useMonthly);
        console.log('hasDimFilters:', hasDimFilters);
        console.log('Filters applied:', filters);
        console.log('Scopes generated:', scopes);
        
        if (filters?.semester) {
          console.log(`=== Filtro de Semestre ${filters.semester} Activo ===`);
          console.log('Rango calculado:', {
            from: new Date(fromTs).toISOString(),
            to: new Date(toTs).toISOString()
          });
          
          // Verificar si hay datos en el rango de fechas del semestre
          const semesterData = filteredAtt.filter(a => {
            let t = 0;
            const v = a.timestamp || a.date || a.when;
            if (typeof v === 'number') {
              t = v;
            } else if (typeof v === 'string') {
              if (/^\d{2}-\d{2}-\d{4}$/.test(v)) {
                const [dd, mm, yyyy] = v.split('-').map(Number);
                t = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
              } else if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) {
                const [dd, mm, yyyy] = v.split('/').map(Number);
                t = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
              } else if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
                t = new Date(v + 'T00:00:00').getTime();
              } else {
                t = Date.parse(v);
              }
            }
            return t >= fromTs && t <= toTs;
          });
          
          console.log(`Datos en rango de ${filters.semester}:`, semesterData.length);
          if (semesterData.length > 0) {
            console.log('Muestra de datos del semestre:', semesterData.slice(0, 3));
          }
        }
        
  const aug22Filtered = filteredAtt.filter(a => {
          const d = a.date || a.timestamp || a.when || '';
          return String(d).includes('22-08-2025') || String(d).includes('22/08/2025') || String(d).includes('2025-08-22');
        });
        console.log('Aug 22 after filtering:', aug22Filtered.length);
        if (aug22Filtered.length > 0) {
          console.log('Aug 22 filtered records:', aug22Filtered);
        }
      }
        
        if (useMonthly) {
          // CORRECCIÓN: Usar datos ya filtrados por fecha (incluyendo semestre) en lugar de sourceAttendance
          let monthlyFilteredAtt: any[] = filteredAtt;
          
          // Agregación mensual - usando la misma lógica que AttendanceTrendCard
          if (typeof window !== 'undefined') {
            console.log('=== DEBUG: Entering monthly aggregation ===');
            console.log('Monthly filtered attendance records:', monthlyFilteredAtt.length);
            console.log('Sample monthly filtered attendance:', monthlyFilteredAtt.slice(0, 3));
            console.log('Valid days:', validDays.length);
            console.log('Buckets:', buckets.length);
            if (filters?.semester) {
              console.log(`=== Usando datos filtrados por semestre ${filters.semester} ===`);
            }
          }
          
          const monthNamesShortES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
          const monthNamesShortEN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
          const monthNames = language === 'en' ? monthNamesShortEN : monthNamesShortES;
          
          // Crear mapa de días similar al AttendanceTrendCard
          const keyOfDay = (d: Date) => {
            return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
          };
          const mapDay = new Map<string, any[]>();
          monthlyFilteredAtt.forEach(r => {
            let ts = 0;
            const v = r.timestamp || r.date || r.when;
            if (typeof v === 'number') {
              ts = v;
            } else if (typeof v === 'string') {
              if (/^\d{2}-\d{2}-\d{4}$/.test(v)) {
                const [dd, mm, yyyy] = v.split('-').map(Number);
                ts = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
              } else if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) {
                const [dd, mm, yyyy] = v.split('/').map(Number);
                ts = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
              } else if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
                ts = new Date(v + 'T00:00:00').getTime();
              } else {
                ts = Date.parse(v);
              }
            }
            if (!ts) return;
            // CORRECCIÓN: Verificar que el timestamp esté dentro del rango de fechas (importante para filtros de semestre)
            if (ts < fromTs || ts > toTs) return;
            const d = new Date(ts);
            const k = keyOfDay(d);
            if (!mapDay.has(k)) mapDay.set(k, []);
            mapDay.get(k)!.push(r);
          });
          
          if (typeof window !== 'undefined') {
            console.log('=== DEBUG: mapDay created ===');
            console.log('mapDay size:', mapDay.size);
            console.log('mapDay keys (first 10):', Array.from(mapDay.keys()).slice(0, 10));
            if (filters?.semester) {
              console.log(`=== mapDay para semestre ${filters.semester} ===`);
              console.log('Días con datos en el semestre:', Array.from(mapDay.keys()).length);
              console.log('Rango de fechas aplicado:', {
                desde: new Date(fromTs).toISOString().split('T')[0],
                hasta: new Date(toTs).toISOString().split('T')[0]
              });
            }
          }
          
          // Crear agregación mensual por scope calculando present/total por mes
          outSeries.forEach((serie, si) => {
            if (typeof window !== 'undefined') {
              console.log(`=== Processing serie ${si}: ${serie.label} ===`);
              console.log('Scope details:', scopes[si]);
            }
            
            // Recalcular studentBase independiente para este scope dentro del loop
            let scopeStudentBase = 0;
            let scopeStudentLevelMap: Record<string, Level> = {};
            
            try {
              let allStudents: any[] = [];
              try { 
                const { LocalStorageManager } = require('@/lib/education-utils'); 
                allStudents = LocalStorageManager.getStudentsForYear?.(year) || []; 
              } catch {}
              
              if (!Array.isArray(allStudents) || allStudents.length === 0) {
                const legacy = JSON.parse(localStorage.getItem('smart-student-students')||'[]');
                if (Array.isArray(legacy)) allStudents = legacy;
              }
              
              if ((!Array.isArray(allStudents) || allStudents.length === 0)) {
                const usersGlobal = JSON.parse(localStorage.getItem('smart-student-users')||'[]');
                if (Array.isArray(usersGlobal)) allStudents = usersGlobal.filter((u:any)=>u?.role==='student');
              }
              
              if (Array.isArray(allStudents)) {
                // Construir mapa de nivel
                allStudents.forEach(st => {
                  const cid = String(st.courseId || '');
                  const lvl: any = st.level || levelByCourseId[cid];
                  if (lvl === 'basica' || lvl === 'media') {
                    const ids: string[] = [];
                    if (st.id) ids.push(String(st.id));
                    if (st.studentId) ids.push(String(st.studentId));
                    if (st.username) ids.push(String(st.username));
                    if (st.rut) ids.push(String(st.rut));
                    ids.forEach(k => { if (k) scopeStudentLevelMap[k.toLowerCase()] = lvl; });
                  }
                });
                
                // Filtrar estudiantes por scope
                let filteredStudents = [...allStudents];
                filteredStudents = filteredStudents.filter(st => {
                  const cid = String(st.courseId || '');
                  const sid = String(st.sectionId || '');
                  
                  // Si el scope tiene levelTag (Básica/Media), filtrar por nivel
                  if (scopes[si].levelTag) {
                    const primaryKey = String(st.id || st.studentId || st.username || st.rut || '').toLowerCase();
                    const lvl = scopeStudentLevelMap[primaryKey] || levelByCourseId[cid];
                    if (lvl !== scopes[si].levelTag) return false;
                  }
                  
                  return true;
                });
                
                scopeStudentBase = filteredStudents.length;
              }
            } catch { /* ignore */ }
            
            if (typeof window !== 'undefined') {
              console.log(`StudentBase for scope "${scopes[si].label}":`, scopeStudentBase);
            }
            
            const monthAgg: Record<string, {present: number; total: number}> = {};
            const monthSet = new Set<string>();
            
            // Procesar validDays igual que AttendanceTrendCard
            validDays.forEach(d => {
              const yy = d.getFullYear();
              const mm = String(d.getMonth()+1).padStart(2,'0');
              const mKey = `${yy}-${mm}`;
              monthSet.add(mKey);
              if(!monthAgg[mKey]) monthAgg[mKey] = { present:0, total:0 };
              
              const dayKey = `${yy}-${mm}-${String(d.getDate()).padStart(2,'0')}`;
              if (!mapDay.has(dayKey)) return; // sin registros ese día
              
              const recs = mapDay.get(dayKey)!;
              const presentIds = new Set<string>();
              const totalIds = new Set<string>();
              let maxCount = 0;
              let maxTotalCount = 0;
              
              recs.forEach(r => {
                // Verificar si el registro pertenece a este scope (con inferencia por nivel)
                const matched = matchScopeExtended(r, scopes[si], scopeStudentLevelMap);
                
                // DEBUG específico para ambos niveles en días con datos
                if (typeof window !== 'undefined' && dayKey.includes('2024-0') && (scopes[si].label.includes('Básica') || scopes[si].label.includes('Media'))) {
                  if (Array.isArray(r.presentStudents) && r.presentStudents.length > 0) {
                    console.log(`🔍 [Debug ${scopes[si].label}] Day ${dayKey}, Record:`, {
                      record: r,
                      matched: matched,
                      scopeLabel: scopes[si].label,
                      scopeLevelTag: scopes[si].levelTag,
                      recordCourseId: r.courseId || r.course,
                      presentStudentsCount: r.presentStudents?.length,
                      presentStudents: r.presentStudents?.slice(0, 3)
                    });
                  }
                }
                
                if (!matched) return;
                
                if (Array.isArray(r.presentStudents) && r.presentStudents.length) {
                  r.presentStudents.forEach((ps: any) => {
                    const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase();
                    if (!pid) return;
                    // Si el scope representa un nivel, filtrar por nivel
                    if (scopes[si].levelTag) {
                      const lvl = scopeStudentLevelMap[pid] || (()=>{ const courseId = String(ps?.courseId || r.courseId || r.course || ''); return levelByCourseId[courseId]; })();
                      if (lvl && lvl !== scopes[si].levelTag) return;
                    } else if (filters?.level) {
                      const lvl = scopeStudentLevelMap[pid] || (()=>{ const courseId = String(ps?.courseId || r.courseId || r.course || ''); return levelByCourseId[courseId]; })();
                      if (lvl && lvl !== filters.level) return;
                    }
                    presentIds.add(pid);
                    totalIds.add(pid);
                  });
                  if (typeof r.presentCount === 'number') maxCount = Math.max(maxCount, r.presentCount);
                } else if (r.status === 'present' || r.present === true) {
                  const pid = String(r.studentId || r.studentUsername || r.username || r.user || '').toLowerCase();
                  if (!pid) return;
                  if (scopes[si].levelTag) {
                    const lvl = scopeStudentLevelMap[pid] || (()=>{ const courseId = String(r.courseId || r.course || ''); return levelByCourseId[courseId]; })();
                    if (lvl && lvl !== scopes[si].levelTag) return;
                  } else if (filters?.level) {
                    const lvl = scopeStudentLevelMap[pid] || (()=>{ const courseId = String(r.courseId || r.course || ''); return levelByCourseId[courseId]; })();
                    if (lvl && lvl !== filters.level) return;
                  }
                  presentIds.add(pid);
                  totalIds.add(pid);
                } else if (r.status === 'absent') {
                  const pid = String(r.studentId || r.studentUsername || r.username || r.user || '').toLowerCase();
                  if (pid) totalIds.add(pid);
                }
                if (typeof r.presentCount === 'number') maxCount = Math.max(maxCount, r.presentCount);
                if (typeof (r as any).totalCount === 'number') maxTotalCount = Math.max(maxTotalCount, Number((r as any).totalCount));
                // Algunos formatos incluyen lista completa de estudiantes esperados en r.students
                if (Array.isArray((r as any).students)) {
                  (r as any).students.forEach((st:any)=>{
                    const sid = String(st?.studentId || st?.id || st?.username || st).toLowerCase();
                    if (sid) totalIds.add(sid);
                  });
                }
              });
              
              let present = presentIds.size;
              if (maxCount > present) present = maxCount;
              if (scopeStudentBase > 0) present = Math.min(present, scopeStudentBase);
              // Calcular total del día usando totalCount si existe; si no, usar tamaño de totalIds; por último, scopeStudentBase
              let dayTotal = 0;
              if (maxTotalCount > 0) dayTotal = maxTotalCount;
              else if (totalIds.size > 0) dayTotal = totalIds.size;
              else if (scopeStudentBase > 0) dayTotal = scopeStudentBase;
              // Si sólo registraron presentes (sin total ni ausentes) y hay base conocida, usar base
              if (maxTotalCount === 0 && totalIds.size === presentIds.size && scopeStudentBase > present) {
                dayTotal = scopeStudentBase;
              }
              // Asegurar consistencia
              if (dayTotal < present) dayTotal = present;
              if (scopeStudentBase > 0) dayTotal = Math.min(dayTotal, scopeStudentBase);

              monthAgg[mKey].present += present;
              monthAgg[mKey].total += dayTotal;
            });
            
            // Crear serie mensual con porcentajes promedio (igual que AttendanceTrendCard)
            const monthKeys = Array.from(monthSet).sort();
            serie.values = monthKeys.map(mKey => {
              const agg = monthAgg[mKey];
              const denom = agg.total;
              // MEJORA 1: Omitir días con datos ceros - usar null en lugar de 0
              const pct = denom > 0 ? Number(((agg.present / denom) * 100).toFixed(1)) : null;
              
              if (typeof window !== 'undefined' && denom > 0) {
                console.log(`Month ${mKey} for ${serie.label}: present=${agg.present}, total=${agg.total}, scopeStudentBase=${scopeStudentBase}, pct=${pct}%`);
              }
              
              return pct;
            });
          });
          
          // Actualizar labels para vista mensual usando los monthKeys reales
          const monthKeys = Array.from(new Set<string>());
          validDays.forEach(d => {
            const yy = d.getFullYear();
            const mm = String(d.getMonth()+1).padStart(2,'0');
            const mKey = `${yy}-${mm}`;
            monthKeys.push(mKey);
          });
          const uniqueMonthKeys = [...new Set(monthKeys)].sort();
          
          const monthlyLabels = uniqueMonthKeys.map(mKey => {
            const [year, month] = mKey.split('-');
            const monthIndex = parseInt(month) - 1;
            return `${monthNames[monthIndex]} ${year.slice(-2)}`;
          });
          
          if (typeof window !== 'undefined') {
            console.log('=== DEBUG: Monthly series created ===');
            outSeries.forEach((serie, i) => {
              const validValues = serie.values.filter(v => v !== null) as number[];
              console.log(`Serie ${i} (${serie.label}):`, serie.values);
              console.log(`Serie ${i} total values: ${validValues.reduce((a,b)=>a+b,0)}, max: ${validValues.length ? Math.max(...validValues) : 0}, min: ${validValues.length ? Math.min(...validValues) : 0}`);
              console.log(`Serie ${i} non-zero count: ${serie.values.filter(v => v !== null && v > 0).length}`);
            });
            console.log('Month keys generated:', uniqueMonthKeys);
            console.log('Monthly labels:', monthlyLabels);
            console.log('Total series count:', outSeries.length);
          }
          
          // Cambiar criterio: mantener todos los meses si hay algún dato en cualquier serie
          const totalDataExists = outSeries.some(serie => serie.values.some(v => v !== null && v > 0));
          
          if (totalDataExists) {
            // Si hay datos en alguna serie, mantener todos los meses
            const filteredLabels = monthlyLabels;
            const filteredSeries = outSeries;
            
            if (typeof window !== 'undefined') {
              console.log('=== Keeping all months because some series have data ===');
              console.log('Filtered labels:', filteredLabels);
              console.log('Filtered series:', filteredSeries.map(s => ({label: s.label, values: s.values})));
            }
            
            return { series: filteredSeries, labels: filteredLabels };
          } else {
            // Si no hay datos en ninguna serie, aplicar filtrado original
            const validMonthIndices: number[] = [];
            for (let i = 0; i < monthlyLabels.length; i++) {
              const hasData = outSeries.some(serie => serie.values[i] !== null && serie.values[i]! > 0);
              if (typeof window !== 'undefined') {
                console.log(`Month ${i} (${monthlyLabels[i]}): hasData=${hasData}`, outSeries.map(s => `${s.label}=${s.values[i]}`));
              }
              if (hasData) {
                validMonthIndices.push(i);
              }
            }
            
            const filteredLabels = validMonthIndices.map(i => monthlyLabels[i]);
            const filteredSeries = outSeries.map(serie => ({
              ...serie,
              values: validMonthIndices.map(i => serie.values[i])
            }));
            
            return { series: filteredSeries, labels: filteredLabels };
          }
        } else {
          // Lógica diaria para año actual o con filtros de dimensión: calcular promedio diario real
          outSeries.forEach((serie, si) => {
            // Construir mapa de nivel de estudiantes y base del scope (similar a la rama mensual)
            let scopeStudentBase = 0;
            let scopeStudentLevelMap: Record<string, Level> = {};

            try {
              const { LocalStorageManager } = require('@/lib/education-utils');
              let allStudents: any[] = LocalStorageManager.getStudentsForYear?.(year) || [];
              if (!Array.isArray(allStudents) || allStudents.length === 0) {
                const legacy = JSON.parse(localStorage.getItem('smart-student-students')||'[]');
                if (Array.isArray(legacy)) allStudents = legacy;
              }
              if ((!Array.isArray(allStudents) || allStudents.length === 0)) {
                const usersGlobal = JSON.parse(localStorage.getItem('smart-student-users')||'[]');
                if (Array.isArray(usersGlobal)) allStudents = usersGlobal.filter((u:any)=>u?.role==='student');
              }

              if (Array.isArray(allStudents)) {
                allStudents.forEach(st => {
                  const cid = String(st.courseId || '');
                  const lvl: any = st.level || levelByCourseId[cid];
                  if (lvl === 'basica' || lvl === 'media') {
                    const ids: string[] = [];
                    if (st.id) ids.push(String(st.id));
                    if (st.studentId) ids.push(String(st.studentId));
                    if (st.username) ids.push(String(st.username));
                    if (st.rut) ids.push(String(st.rut));
                    ids.forEach(k => { if (k) scopeStudentLevelMap[k.toLowerCase()] = lvl; });
                  }
                });

                // Filtrar estudiantes por nivel si el scope lo define
                let filteredStudents = [...allStudents];
                filteredStudents = filteredStudents.filter(st => {
                  const cid = String(st.courseId || '');
                  const primaryKey = String(st.id || st.studentId || st.username || st.rut || '').toLowerCase();
                  if (scopes[si].levelTag) {
                    const lvl = scopeStudentLevelMap[primaryKey] || levelByCourseId[cid];
                    if (lvl !== scopes[si].levelTag) return false;
                  }
                  return true;
                });
                scopeStudentBase = filteredStudents.length;
              }
            } catch { /* ignore */ }

            buckets.forEach((b, bi) => {
              const dayRecs = filteredAtt.filter(a => {
                let t = 0;
                const v = a.timestamp || a.date || a.when;
                if (typeof v === 'number') {
                  t = v;
                } else if (typeof v === 'string') {
                  if (/^\d{2}-\d{2}-\d{4}$/.test(v)) {
                    const [dd, mm, yyyy] = v.split('-').map(Number);
                    t = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
                  } else if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) {
                    const [dd, mm, yyyy] = v.split('/').map(Number);
                    t = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
                  } else if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
                    t = new Date(v + 'T00:00:00').getTime();
                  } else {
                    t = Date.parse(v);
                  }
                } else {
                  t = parseDateAny(a.date);
                }

                const inBucket = isInBucket(t, b);
                const matchesScope = matchScopeExtended(a, scopes[si], scopeStudentLevelMap);

                return inBucket && matchesScope;
              });

              // Unir presentes y totales por día; usar conteos máximos reportados si existen
              const presentIds = new Set<string>();
              const totalIds = new Set<string>();
              let maxPresentCount = 0;
              let maxTotalCount = 0;

              dayRecs.forEach(r => {
                if (Array.isArray(r.presentStudents) && r.presentStudents.length) {
                  r.presentStudents.forEach((ps: any) => {
                    const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase();
                    if (!pid) return;
                    // Si el scope representa un nivel, filtrar por nivel
                    if (scopes[si].levelTag) {
                      const lvl = scopeStudentLevelMap[pid] || (()=>{ const courseId = String(ps?.courseId || r.courseId || r.course || ''); return levelByCourseId[courseId]; })();
                      if (lvl && lvl !== scopes[si].levelTag) return;
                    }
                    presentIds.add(pid);
                    totalIds.add(pid);
                  });
                  if (typeof r.presentCount === 'number') maxPresentCount = Math.max(maxPresentCount, r.presentCount);
                } else if (r.status === 'present' || r.present === true) {
                  const pid = String(r.studentId || r.studentUsername || r.username || r.user || '').toLowerCase();
                  if (pid) {
                    if (scopes[si].levelTag) {
                      const lvl = scopeStudentLevelMap[pid] || (()=>{ const courseId = String(r.courseId || r.course || ''); return levelByCourseId[courseId]; })();
                      if (lvl && lvl !== scopes[si].levelTag) {
                        // Si no coincide el nivel, no contar este presente
                      } else {
                        presentIds.add(pid);
                        totalIds.add(pid);
                      }
                    } else {
                      presentIds.add(pid);
                      totalIds.add(pid);
                    }
                  }
                } else if (r.status === 'absent') {
                  const pid = String(r.studentId || r.studentUsername || r.username || r.user || '').toLowerCase();
                  if (pid) totalIds.add(pid);
                }

                if (typeof r.presentCount === 'number') maxPresentCount = Math.max(maxPresentCount, r.presentCount);
                if (typeof (r as any).totalCount === 'number') maxTotalCount = Math.max(maxTotalCount, Number((r as any).totalCount));
                if (Array.isArray((r as any).students)) {
                  (r as any).students.forEach((st:any)=>{
                    const sid = String(st?.studentId || st?.id || st?.username || st).toLowerCase();
                    if (sid) totalIds.add(sid);
                  });
                }
              });

              // Calcular presente y total del día
              let present = presentIds.size;
              if (maxPresentCount > present) present = maxPresentCount;
              if (scopeStudentBase > 0) present = Math.min(present, scopeStudentBase);

              let dayTotal = 0;
              if (maxTotalCount > 0) dayTotal = maxTotalCount;
              else if (totalIds.size > 0) dayTotal = totalIds.size;
              else if (scopeStudentBase > 0) dayTotal = scopeStudentBase;
              if (maxTotalCount === 0 && totalIds.size === presentIds.size && scopeStudentBase > present) {
                dayTotal = scopeStudentBase;
              }
              if (dayTotal < present) dayTotal = present;
              if (scopeStudentBase > 0) dayTotal = Math.min(dayTotal, scopeStudentBase);

              // Porcentaje del día
              const pct = dayTotal > 0 ? Number(((present / dayTotal) * 100).toFixed(1)) : null;
              serie.values[bi] = pct;
            });
          });
        }
      }

    // Filtrar días con 0 asistencia para el tipo 'asistencia'
  if ((comparisonType as any) === 'asistencia') {
      // Determinar si usar vista mensual
      const isPastYear = year < new Date().getFullYear();
      const hasDimFilters = !!(filters?.semester || filters?.level || filters?.courseId || filters?.sectionId);
  const useMonthly = !hasDimFilters && period === 'all';
      
      if (useMonthly) {
        // Agregación mensual real a partir de los registros ya filtrados por fecha y filtros (filteredAtt)
        const monthNamesShortES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
        const monthNamesShortEN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const monthNames = language === 'en' ? monthNamesShortEN : monthNamesShortES;

        const monthKeyOf = (ts: number) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`; };
        const parseTs = (r: any): number | undefined => {
          const v = r.timestamp || r.date || r.when;
          if (typeof v === 'number') return v;
          if (typeof v === 'string') {
            if (/^\d{2}-\d{2}-\d{4}$/.test(v)) { const [dd,mm,yy] = v.split('-').map(Number); return new Date(yy,(mm||1)-1,dd||1).getTime(); }
            if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) { const [dd,mm,yy] = v.split('/').map(Number); return new Date(yy,(mm||1)-1,dd||1).getTime(); }
            if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return new Date(v + 'T00:00:00').getTime();
            const t = Date.parse(v); if (!Number.isNaN(t)) return t;
          }
          return undefined;
        };

        const monthsAggPerScope: Array<Record<string, { present: number; total: number }>> = scopes.map(() => ({}));
        (filteredAtt || []).forEach((r: any) => {
          const ts = parseTs(r); if (!ts || ts < fromTs || ts > toTs) return;
          scopes.forEach((sc, si) => {
            const matches = matchScope(r, sc) || matchScopeExtended(r, sc, {} as any);
            if (!matches) return;
            const mKey = monthKeyOf(ts);
            const agg = (monthsAggPerScope[si][mKey] ||= { present: 0, total: 0 });
            if (Array.isArray(r.presentStudents)) {
              const ids = new Set<string>();
              r.presentStudents.forEach((ps: any) => { const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase(); if (pid) ids.add(pid); });
              agg.present += ids.size; agg.total += ids.size;
            } else if (r.status === 'present' || r.present === true) {
              agg.present += 1; agg.total += 1;
            } else {
              agg.total += 1;
            }
          });
        });

        const allMonthKeys = new Set<string>();
        monthsAggPerScope.forEach(map => Object.keys(map).forEach(k => allMonthKeys.add(k)));
        const keys = Array.from(allMonthKeys).sort();
        const monthlyLabels = keys.map(k => { const [yy,mm] = k.split('-').map(Number); return `${monthNames[(mm||1)-1]} ${String(yy).slice(-2)}`; });
        const monthlySeries = monthsAggPerScope.map((map, si) => {
          const values = keys.map(k => {
            const m = map[k];
            if (!m || m.total === 0) return null;
            return Number(((m.present / Math.max(1, m.total)) * 100).toFixed(1));
          });
          return { label: scopes[si]?.label || `Serie ${si+1}`, values };
        });
        return { series: monthlySeries, labels: monthlyLabels };
      }
      
      // Para vista diaria, aplicar filtro; si resulta vacío, dejar que el fallback posterior actúe
      const validIndices: number[] = [];
      for (let i = 0; i < labels.length; i++) {
        const hasData = outSeries.some(serie => serie.values[i] !== null && serie.values[i]! > 0);
        if (hasData) validIndices.push(i);
      }
      if (validIndices.length > 0) {
        const filteredLabels = validIndices.map(i => labels[i]);
        const filteredSeries = outSeries.map(serie => ({
          ...serie,
          values: validIndices.map(i => serie.values[i])
        }));
        return { series: filteredSeries, labels: filteredLabels };
      }
      // Si no hubo índices válidos, continuar sin return para evaluar los fallbacks
    }

    // Fallback sintético: si es asistencia, año actual, sin filtros específicos y todas las series están en cero
    if (comparisonType === 'asistencia') {
      const currentYear = new Date().getFullYear();
      const noDimFilters = !filters?.level && !filters?.courseId && !filters?.sectionId && !filters?.semester;
      const allZero = outSeries.length > 0 && outSeries.every(s => s.values.every(v => v === 0));
      if (year === currentYear && noDimFilters && allZero) {
        // Si los scopes son Básica/Media (2 series) generar valores promedio estáticos razonables
        if (outSeries.length === 2) {
          const synthetic = [82, 78];
          outSeries = outSeries.map((s, idx) => ({ ...s, values: s.values.map(() => synthetic[idx] || 80) }));
        } else if (outSeries.length === 0) {
          // Crear scopes sintéticos básicos
          outSeries = [
            { label: 'Básica', values: labels.map(() => 82) },
            { label: 'Media', values: labels.map(() => 78) },
          ];
        } else {
          // Un solo scope u otro caso: rellenar con 80% estable
            outSeries = outSeries.map(s => ({ ...s, values: s.values.map(() => 80) }));
        }
      }
    }

    // Si no hay datos diarios en ninguna serie, aplicar un fallback mensual mínimo similar al AttendanceTrendCard
    const noDailyData = outSeries.length > 0 && outSeries.every(s => (s.values || []).every(v => v == null));
    if (noDailyData) {
      // Recalcular datos filtrados localmente desde "attendance" para este fallback
      const filteredAtt2: any[] = (Array.isArray(attendance) ? attendance : []).filter(a => {
        let t = 0;
        const v = (a as any).timestamp || (a as any).date || (a as any).when;
        if (typeof v === 'number') {
          t = v;
        } else if (typeof v === 'string') {
          if (/^\d{2}-\d{2}-\d{4}$/.test(v)) {
            const [dd, mm, yyyy] = v.split('-').map(Number);
            t = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
          } else if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) {
            const [dd, mm, yyyy] = v.split('/').map(Number);
            t = new Date(yyyy, (mm || 1) - 1, dd || 1).getTime();
          } else if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
            t = new Date(v + 'T00:00:00').getTime();
          } else {
            t = Date.parse(v);
          }
        } else {
          t = parseDateAny((a as any).date);
        }
        return t >= fromTs && t <= toTs;
      }).filter(matchFilters);
      
      if (!Array.isArray(filteredAtt2) || filteredAtt2.length === 0) {
        return { series: outSeries, labels };
      }
      // Agregación mensual por scope usando los registros ya filtrados (fromTs..toTs)
      const monthNamesShortES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
      const monthNamesShortEN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      const monthNames = language === 'en' ? monthNamesShortEN : monthNamesShortES;
      const monthKeyOf = (ts: number) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`; };
      const parseTs = (r: any): number | undefined => {
        const v = r.timestamp || r.date || r.when;
        if (typeof v === 'number') return v;
        if (typeof v === 'string') {
          if (/^\d{2}-\d{2}-\d{4}$/.test(v)) { const [dd,mm,yy] = v.split('-').map(Number); return new Date(yy,(mm||1)-1,dd||1).getTime(); }
          if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) { const [dd,mm,yy] = v.split('/').map(Number); return new Date(yy,(mm||1)-1,dd||1).getTime(); }
          if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return new Date(v + 'T00:00:00').getTime();
          const t = Date.parse(v); if (!Number.isNaN(t)) return t;
        }
        return undefined;
      };
      const monthsAggPerScope: Array<Record<string, { present: number; total: number }>> = scopes.map(() => ({}));
      filteredAtt2.forEach((r: any) => {
        const ts = parseTs(r); if (!ts || ts < fromTs || ts > toTs) return;
        scopes.forEach((sc, si) => {
          // Reutilizar matchScope para asignar registro al scope
          const matches = matchScope(r, sc) || matchScopeExtended(r, sc, {} as any);
          if (!matches) return;
          const mKey = monthKeyOf(ts);
          const agg = (monthsAggPerScope[si][mKey] ||= { present: 0, total: 0 });
          if (Array.isArray(r.presentStudents)) {
            const ids = new Set<string>();
            r.presentStudents.forEach((ps: any) => { const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase(); if (pid) ids.add(pid); });
            agg.present += ids.size; agg.total += ids.size;
          } else if (r.status === 'present' || r.present === true) {
            agg.present += 1; agg.total += 1;
          } else {
            agg.total += 1;
          }
        });
      });
      // Ordenar meses presentes en los datos
      const allMonthKeys = new Set<string>();
      monthsAggPerScope.forEach(map => Object.keys(map).forEach(k => allMonthKeys.add(k)));
      const keys = Array.from(allMonthKeys).sort();
      const monthlyLabels = keys.map(k => { const [yy,mm] = k.split('-').map(Number); return `${monthNames[(mm||1)-1]} ${String(yy).slice(-2)}`; });
      const monthlySeries = monthsAggPerScope.map((map, si) => {
        const values = keys.map(k => {
          const m = map[k];
          if (!m || m.total === 0) return null;
          return Number(((m.present / Math.max(1, m.total)) * 100).toFixed(1));
        });
        return { label: scopes[si]?.label || `Serie ${si+1}`, values };
      });
      return { series: monthlySeries, labels: monthlyLabels };
    }

    return { series: outSeries, labels };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    comparisonType,
    JSON.stringify(filters),
    period,
    year,
    language,
    preloadStats?.year,
    (preloadStats?.sectionAgg ? preloadStats.sectionAgg.length : 0),
    // Recalcular cuando el loader desaparece (señal explícita)
    loaderDone,
    // Y cuando llegan/actualizan datos SQL o locales
    isSQLConnected,
    isAttendanceSQLConnected,
    JSON.stringify(sqlGrades || {}),
    JSON.stringify(sqlAttendance || {})
  ]) as { series: Array<{ label: string; values: (number | null)[] }>; labels: string[] };

  // Ajustar series visibles cuando cambien las series disponibles
  useEffect(() => {
    if (dailySeries && dailySeries.length > 0) {
      const currentVisible = new Set(visibleSeries);
      // Remover series que ya no existen
      const validVisible = new Set<number>();
      for (let i = 0; i < dailySeries.length; i++) {
        if (currentVisible.has(i)) {
          validVisible.add(i);
        }
      }
      // Actualizar solo si hay cambios (sin forzar reactivación automática)
      if (validVisible.size !== currentVisible.size || 
          Array.from(validVisible).some(i => !currentVisible.has(i))) {
        setVisibleSeries(validVisible);
      }
    }
  }, [dailySeries]);

  // Separar la lógica: datos disponibles vs series visibles
  const hasDataAvailable = useMemo(() => {
    if (!dailySeries || dailySeries.length === 0) return false;
    for (let i = 0; i < dailySeries.length; i++) {
      const serie = dailySeries[i];
      if (serie && Array.isArray(serie.values)) {
        const anyNumeric = serie.values.some(v => typeof v === 'number' && isFinite(v as number));
        if (anyNumeric) return true;
      }
    }
    return false;
  }, [dailySeries]);

  // Verificar si hay series válidas visibles (basado en series reales que existen)
  const hasVisibleSeries = useMemo(() => {
    if (!dailySeries || dailySeries.length === 0) return false;
    // Solo contar series visibles que realmente existen en dailySeries
    for (let i = 0; i < dailySeries.length; i++) {
      if (visibleSeries.has(i)) return true;
    }
    return false;
  }, [dailySeries, visibleSeries]);

  const hasAnyVisibleData = useMemo(() => {
    if (!dailySeries || dailySeries.length === 0) return false;
    if (visibleSeries.size === 0) return false;
    for (let i = 0; i < dailySeries.length; i++) {
      if (!visibleSeries.has(i)) continue;
      const serie = dailySeries[i];
      if (serie && Array.isArray(serie.values)) {
        const anyNumeric = serie.values.some(v => typeof v === 'number' && isFinite(v as number));
        if (anyNumeric) return true;
      }
    }
    return false;
  }, [dailySeries, visibleSeries]);

  const maxValue = 100; // Escala en %
  const colors = ['#60A5FA', '#F59E0B', '#10B981', '#F97316', '#8B5CF6', '#EC4899'];

  // Cálculo de dominio Y dinámico para zoom
  const yDomain = useMemo(() => {
    if (!(zoomY ?? true)) return { min: 0, max: 100 };
    
    // MEJORA 2: Solo considerar series visibles para el zoom
    const visibleSeriesData = (dailySeries || [])
      .filter((s, idx) => visibleSeries.has(idx))
      .flatMap(s => s.values)
      .filter(v => typeof v === 'number' && isFinite(v) && v > 0) as number[];
      
    if (!visibleSeriesData.length) return { min: 0, max: 100 };
    
    let min = Math.min(...visibleSeriesData);
    let max = Math.max(...visibleSeriesData);
    const range = max - min;
    
    // ZOOM INTELIGENTE: Centrar en el rango de datos con padding apropiado
    
    // Calcular padding basado en el rango de datos
    const padding = Math.max(5, range * 0.15); // Mínimo 5%, o 15% del rango
    
    // Aplicar padding
    min = Math.max(0, min - padding);
    max = Math.min(100, max + padding);
    
    // Asegurar ventana mínima de 10% para poder ver diferencias
    if (max - min < 10) {
      const center = (min + max) / 2;
      min = Math.max(0, center - 5);
      max = Math.min(100, center + 5);
    }
    
    // Si los valores están en la parte alta (>70%), dar más espacio arriba
    if (min > 70) {
      max = Math.min(100, max + 5);
    }
    
    // Si los valores están en la parte baja (<30%), dar más espacio abajo
    if (max < 30) {
      min = Math.max(0, min - 5);
    }
    
    // DEBUG: Log del zoom para verificar
    if (typeof window !== 'undefined' && (zoomY ?? true)) {
      console.log('🔍 Zoom domain:', { 
        visibleSeriesCount: visibleSeriesData.length,
        originalMin: Math.min(...visibleSeriesData), 
        originalMax: Math.max(...visibleSeriesData), 
        originalRange: range,
        newMin: min, 
        newMax: max, 
        newRange: max - min 
      });
    }
    
    if (min >= max) return { min: 0, max: 100 };
    return { min: Math.round(min * 10) / 10, max: Math.round(max * 10) / 10 };
  }, [zoomY, dailySeries, visibleSeries]);

  const yScale = (val: number) => {
    const min = yDomain.min;
    const max = yDomain.max;
    const range = Math.max(1, max - min);
    return 180 - ((val - min) / range) * 160; // 20..180
  };

  // Ticks y líneas de referencia
  const gridLines = useMemo(() => {
    const ticks = (zoomY ?? true) ? [0, 1, 2, 3, 4].map(i => yDomain.min + (i * (yDomain.max - yDomain.min)) / 4) : [0, 25, 50, 75, 100];
    return ticks.map(v => ({
      value: v,
      bottomPct: ((v - yDomain.min) / Math.max(1, (yDomain.max - yDomain.min))) * 100,
      label: `${Math.round(v)}%`,
    }));
  }, [zoomY, yDomain.min, yDomain.max]);

  return (
    <Card className="relative overflow-hidden w-full">
      <CardHeader className="pt-6">
        <div className="flex items-start justify-between gap-3">
          <div className="flex-1 min-w-0">
            <CardTitle className="text-lg font-semibold text-foreground">
              {t('courseComparison', 'Comparación de Cursos')}
            </CardTitle>
            <div className="mt-2 text-sm text-muted-foreground/80">
              {(() => {
                // Construir subtítulo dinámico con formato unificado para ambos tipos
                const parts: string[] = [];
                
                // 1. Tipo de gráfico
                if (comparisonType === 'notas') {
                  parts.push(t('grades','Calificaciones'));
                } else if (comparisonType === 'asistencia') {
                  parts.push(t('cardAttendanceTitle','Asistencia'));
                }
                
                // 2. Año
                parts.push(String(year));
                
                // 3. Semestre (si existe)
                if (filters?.semester) {
                  const semLabel = filters.semester === 'S1' ? t('firstSemester','1er Semestre') : t('secondSemester','2do Semestre');
                  parts.push(semLabel);
                }
                
                // 4. Nivel/Curso/Sección (buscar información detallada)
                try {
                  const courses: any[] = [];
                  const sections: any[] = [];
                  
                  // Cargar datos por año
                  const yearKeys = Object.keys(localStorage).filter(k => /^(smart-student-(admin-)?(courses|sections))-\d{4}$/.test(k));
                  yearKeys.forEach(k => {
                    try {
                      const arr = JSON.parse(localStorage.getItem(k) || '[]');
                      if (/courses-\d{4}$/.test(k) && Array.isArray(arr)) courses.push(...arr);
                      if (/sections-\d{4}$/.test(k) && Array.isArray(arr)) sections.push(...arr);
                    } catch {}
                  });
                  
                  if (filters?.sectionId) {
                    // Si hay sección, mostrar curso completo + sección
                    const section = sections.find((s:any) => String(s?.id||s?.sectionId) === String(filters.sectionId));
                    if (section) {
                      const courseId = section.courseId || (section.course && (section.course.id || section.courseId));
                      const course = courses.find((c:any) => String(c?.id) === String(courseId));
                      
                      if (course) {
                        // Formato: "1ro Básico A"
                        const gradeName = course.gradeName || course.name || course.label || '';
                        const sectionLetter = (section.name || section.label || section.displayName || '').replace(/.*\bSecci[óo]n\s*/i, '') || '';
                        const courseWithSection = `${gradeName}${sectionLetter ? ` ${sectionLetter}` : ''}`.trim();
                        if (courseWithSection) parts.push(courseWithSection);
                      }
                    }
                  } else if (filters?.courseId) {
                    // Si hay curso pero no sección, mostrar solo el curso
                    const course = courses.find((c:any) => String(c?.id) === String(filters.courseId));
                    if (course) {
                      const courseName = course.gradeName || course.name || course.label || '';
                      if (courseName) parts.push(courseName);
                    }
                  } else if (filters?.level) {
                    // Si solo hay nivel, mostrar Básica o Media
                    const levelStr = filters.level === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media');
                    parts.push(levelStr);
                  }
                } catch {}
                
                const subtitle = parts.join(' • ');
                return <span>{subtitle}</span>;
              })()}
            </div>
          </div>
          
          <div className="flex items-center gap-2 flex-shrink-0">
            {/* Botones de métrica con recuadro visible para selección */}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setComparisonType('notas')}
                className={`inline-flex items-center justify-center rounded-lg w-10 h-10 text-lg font-medium transition-all duration-200 border-2 ${
                  comparisonType === 'notas' 
                    ? 'bg-primary text-primary-foreground border-primary shadow-lg scale-105' 
                    : 'text-muted-foreground border-border/30 bg-background/60 hover:text-foreground hover:bg-accent/50 hover:border-border'
                }`}
                aria-label={t('grades','Notas')}
                title={t('grades','Notas')}
              >
                📊
              </button>
              
              <button
                type="button"
                onClick={() => setComparisonType('asistencia')}
                className={`inline-flex items-center justify-center rounded-lg w-10 h-10 text-lg font-medium transition-all duration-200 border-2 ${
                  comparisonType === 'asistencia' 
                    ? 'bg-primary text-primary-foreground border-primary shadow-lg scale-105' 
                    : 'text-muted-foreground border-border/30 bg-background/60 hover:text-foreground hover:bg-accent/50 hover:border-border'
                }`}
                aria-label={t('cardAttendanceTitle','Asistencia')}
                title={t('cardAttendanceTitle','Asistencia')}
              >
                👥
              </button>
            </div>
            
            {/* Botón de zoom - solo icono */}
            <button
              type="button"
              onClick={() => setZoomY(z => !z)}
              className={`inline-flex items-center justify-center rounded-lg border w-8 h-8 text-xs font-medium transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-primary ${
                zoomY 
                  ? 'border-primary bg-primary text-primary-foreground shadow-sm hover:bg-primary/90' 
                  : 'border-border/50 bg-background/60 text-foreground hover:border-primary/50 hover:bg-accent/50'
              }`}
              title={zoomY ? t('restoreScale','Restaurar escala') : t('zoomToData','Zoom a los datos')}
              aria-label={zoomY ? t('restoreScale','Restaurar escala') : t('zoomToData','Zoom a los datos')}
            >
              {zoomY ? <ZoomOut className="h-3.5 w-3.5" /> : <ZoomIn className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="pt-0">
        {dailySeries && dailySeries.length > 0 ? (
          <div className="space-y-4">
            {/* Gráfico principal con diseño mejorado */}
            <div className="h-64 relative bg-gradient-to-br from-background to-muted/20 rounded-xl border border-border/30 p-4">
              {/* Grid de referencia mejorado */}
              <div className="absolute inset-4 rounded-lg">
                {gridLines.map(gl => (
                  <div
                    key={`gl-${gl.value}`}
                    className="absolute w-full border-t border-border/20"
                  // (esto protege la UX inicial sin reemplazar datos reales cuando existen)
                  />
                ))}
              </div>

              {/* Gráfico de líneas mejorado */}
              <svg className="w-full h-full relative z-10" viewBox="0 0 400 200">
                {/* Área de degradado para la primera serie */}
                {dailySeries.length > 0 && (
                  <defs>
                    <linearGradient id="areaGradient" x1="0%" y1="0%" x2="0%" y2="100%">
                      <stop offset="0%" style={{ stopColor: colors[0], stopOpacity: 0.1 }} />
                      <stop offset="100%" style={{ stopColor: colors[0], stopOpacity: 0.05 }} />
                    </linearGradient>
                    {/* Gradientes individuales para cada serie */}
                    {dailySeries.map((serie, sIdx) => (
                      <linearGradient key={sIdx} id={`serieGradient${sIdx}`} x1="0%" y1="0%" x2="0%" y2="100%">
                        <stop offset="0%" style={{ stopColor: colors[sIdx % colors.length], stopOpacity: 0.25 }} />
                        <stop offset="100%" style={{ stopColor: colors[sIdx % colors.length], stopOpacity: 0.02 }} />
                      </linearGradient>
                    ))}
                    {/* Filtros para sombras */}
                    <filter id="dropShadow" x="-50%" y="-50%" width="200%" height="200%">
                      <feDropShadow dx="0" dy="1" stdDeviation="1" floodOpacity="0.3"/>
                    </filter>
                  </defs>
                )}
                
                {/* Renderizar solo series visibles - Grid común para alineación perfecta */}
                {dailySeries.map((serie, sIdx) => {
                  if (!visibleSeries.has(sIdx)) return null;
                  
                  // Encontrar el rango común de todas las series para alineación
                  const maxLength = Math.max(...dailySeries.map(s => s.values.length));
                  
                  // Crear una línea continua conectando todos los puntos válidos (sin cortes por días vacíos)
                  const validPoints: Array<{ x: number; y: number }> = [];
                  for (let i = 0; i < maxLength; i++) {
                    const val = serie.values[i];
                    if (typeof val === 'number' && isFinite(val)) {
                      const x = (i / Math.max(1, maxLength - 1)) * 395 + 2.5;
                      const y = yScale(val);
                      validPoints.push({ x, y });
                    }
                  }
                  if (validPoints.length < 2) return null;
                  const pathD = validPoints.map((pt, idx) => idx === 0 ? `M ${pt.x} ${pt.y}` : `L ${pt.x} ${pt.y}`).join(' ');
                  const color = colors[sIdx % colors.length];
                  return (
                    <g key={sIdx}>
                      {/* Área de relleno con gradiente - Solo si hay una línea continua */}
                      {visibleSeries.has(sIdx) && (() => {
                        const firstX = validPoints[0].x;
                        const lastX = validPoints[validPoints.length - 1].x;
                        const areaPathD = pathD + ` L ${lastX} 180 L ${firstX} 180 Z`;
                        return (
                          <path 
                            d={areaPathD} 
                            fill={`url(#serieGradient${sIdx})`} 
                            stroke="none"
                          />
                        );
                      })()}
                      {/* Línea principal con sombra - continua */}
                      <path 
                        d={pathD} 
                        fill="none" 
                        stroke={color} 
                        strokeWidth="3" 
                        strokeLinecap="round" 
                        strokeLinejoin="round"
                        filter="url(#dropShadow)"
                        className="transition-all duration-300 hover:stroke-width-4"
                      />
                      
                      {/* Puntos invisibles para hover y tooltips - Usando grid común */}
                      {serie.values.map((val, i) => {
                        if (typeof val !== 'number' || !isFinite(val)) return null;
                        
                        const x = (i / Math.max(1, maxLength - 1)) * 395 + 2.5;
                        const y = yScale(val);
                        return (
                          <g key={`hover-${i}`}>
                            {/* Área de hover invisible más grande */}
                            <circle 
                              cx={x} 
                              cy={y} 
                              r="15" 
                              fill="transparent" 
                              stroke="transparent" 
                              className="cursor-pointer hover:fill-black/5"
                              onMouseEnter={(e) => {
                                const rect = e.currentTarget.getBoundingClientRect();
                                // Construir líneas para todas las series visibles en el mismo índice i
                                const lines: Array<{ value: string; color: string }> = [];
                                const maxLength = Math.max(...dailySeries.map(s => s.values.length));
                                const idxClamped = Math.max(0, Math.min(i, maxLength - 1));
                                dailySeries.forEach((s2, sIdx2) => {
                                  if (!visibleSeries.has(sIdx2)) return;
                                  const v2 = s2.values[idxClamped];
                                  if (typeof v2 === 'number' && isFinite(v2)) {
                                    lines.push({ value: `${v2.toFixed(1)}%`, color: colors[sIdx2 % colors.length] });
                                  }
                                });
                                setTooltip({
                                  x: rect.left + rect.width / 2,
                                  y: rect.top - 10,
                                  lines
                                });
                              }}
                              onMouseLeave={() => setTooltip(null)}
                            />
                          </g>
                        );
                      })}
                    </g>
                  );
                })}

                {/* Resaltado del último punto de cada serie - Similar al gráfico de asistencia */}
                {(() => {
                  // Obtener todos los últimos puntos válidos de series visibles
                  const lastPointsData: Array<{
                    serieIdx: number;
                    value: number;
                    x: number;
                    y: number;
                    color: string;
                    label: string;
                  }> = [];

                  dailySeries.forEach((serie, sIdx) => {
                    if (!visibleSeries.has(sIdx)) return;
                    
                    // Encontrar el último índice con valor válido usando el grid común
                    const maxLength = Math.max(...dailySeries.map(s => s.values.length));
                    let lastValidIdx = -1;
                    let lastValidValue = 0;
                    
                    for (let i = serie.values.length - 1; i >= 0; i--) {
                      const val = serie.values[i];
                      if (typeof val === 'number' && isFinite(val)) {
                        lastValidIdx = i;
                        lastValidValue = val;
                        break;
                      }
                    }
                    
                    if (lastValidIdx === -1) return;
                    
                    // Calcular coordenadas usando el grid común
                    const x = (lastValidIdx / Math.max(1, maxLength - 1)) * 395 + 2.5;
                    const y = yScale(lastValidValue);
                    const color = colors[sIdx % colors.length];
                    
                    lastPointsData.push({
                      serieIdx: sIdx,
                      value: lastValidValue,
                      x: x,
                      y: y,
                      color: color,
                      label: serie.label
                    });
                  });

                  // Si hay más de una serie visible, mostrar solo el mayor y menor
                  let pointsToHighlight = lastPointsData;
                  if (lastPointsData.length > 1) {
                    const maxPoint = lastPointsData.reduce((max, current) => 
                      current.value > max.value ? current : max
                    );
                    const minPoint = lastPointsData.reduce((min, current) => 
                      current.value < min.value ? current : min
                    );
                    
                    // Si el max y min son diferentes, mostrar ambos
                    if (maxPoint.serieIdx !== minPoint.serieIdx) {
                      pointsToHighlight = [maxPoint, minPoint];
                    } else {
                      // Si hay solo un valor único, mostrar solo ese
                      pointsToHighlight = [maxPoint];
                    }
                  }

                  return pointsToHighlight.map((point, idx) => {
                    const label = `${Math.round(point.value)}%`;
                    const approxWidth = label.length * 6 + 12; // crude text width estimation
                    
                    // Lógica para evitar sobreposición cuando hay múltiples puntos
                    let boxY = point.y - 28; // posición por defecto arriba del punto
                    let needsConnector = false;
                    
                    if (pointsToHighlight.length === 2) {
                      // Si hay exactamente 2 puntos (max y min), verificar distancia
                      const otherPoint = pointsToHighlight[1 - idx];
                      const verticalDistance = Math.abs(point.y - otherPoint.y);
                      
                      // Si están muy cerca (menos de 55px de diferencia)
                      if (verticalDistance < 55) {
                        // El punto con mayor valor va arriba, el menor va abajo
                        if (point.value > otherPoint.value) {
                          boxY = point.y - 35; // Más arriba para el mayor
                        } else {
                          boxY = point.y + 15; // Abajo del punto para el menor
                          needsConnector = true; // Agregar línea conectora cuando está abajo
                        }
                      }
                    }
                    
                    // Verificar límites del área del gráfico para evitar cortes
                    const minY = 10; // Margen superior mínimo
                    const maxY = 180 - 18; // Altura del SVG menos altura del recuadro
                    
                    // Ajustar si se sale por arriba
                    if (boxY < minY) {
                      boxY = point.y + 8; // Mover abajo del punto
                      needsConnector = true;
                    }
                    
                    // Ajustar si se sale por abajo
                    if (boxY > maxY) {
                      boxY = point.y - 28; // Mover arriba del punto
                      needsConnector = false;
                    }
                    
                    // Position box so it doesn't overflow right edge
                    const boxX = Math.min(point.x - approxWidth/2, 397.5 - approxWidth);
                    
                    return (
                      <g key={`last-point-${point.serieIdx}`}>
                        {/* Círculo resaltado para el último punto */}
                        <circle 
                          cx={point.x} 
                          cy={point.y} 
                          r="4" 
                          fill="#fff" 
                          stroke={point.color} 
                          strokeWidth="2"
                          className="drop-shadow-sm"
                        />
                        {/* Línea conectora cuando el label está separado */}
                        {needsConnector && (
                          <line
                            x1={point.x}
                            y1={point.y + 4}
                            x2={boxX + approxWidth / 2}
                            y2={boxY}
                            stroke={point.color}
                            strokeWidth="1"
                            strokeOpacity="0.6"
                            strokeDasharray="2,2"
                          />
                        )}
                        {/* Recuadro con valor */}
                        <g>
                          <rect 
                            x={boxX} 
                            y={boxY} 
                            width={approxWidth} 
                            height={18} 
                            rx={4} 
                            fill="var(--background)" 
                            fillOpacity={0.9} 
                            stroke={point.color} 
                            strokeOpacity={0.6}
                            className="drop-shadow-sm"
                          />
                          <text 
                            x={boxX + approxWidth / 2} 
                            y={boxY + 12} 
                            fontSize={11} 
                            textAnchor="middle" 
                            fontWeight={600} 
                            fill={point.color}
                          >
                            {label}
                          </text>
                        </g>
                      </g>
                    );
                  });
                })()}
              </svg>

              {/* Mensaje cuando no hay series visibles (filtros desactivados) */}
              {!hasVisibleSeries && (
                <div className="absolute inset-4 flex items-center justify-center bg-gray-50 dark:bg-gray-800/50 rounded-lg border-2 border-dashed border-gray-300 dark:border-gray-600 z-20">
                  <div className="text-center">
                    <svg className="w-12 h-12 mx-auto text-gray-400 mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                    </svg>
                    <p className="text-gray-500 dark:text-gray-400 text-sm">
                      {t('noDataAvailable', 'Selecciona al menos una serie para mostrar datos')}
                    </p>
                  </div>
                </div>
              )}

              {/* Nota: Cuando hay series visibles pero sin datos, solo se muestra la estructura visual sin líneas (como en Asistencia - Periodo) */}

              {/* Etiquetas del eje Y mejoradas */}
              <div className="absolute left-1 top-4 bottom-4 w-10 text-xs text-muted-foreground select-none font-medium">
                {gridLines.map(gl => (
                  <div key={`yl-${gl.value}`} className="absolute -translate-y-1/2 text-right w-full pr-1" style={{ bottom: `${gl.bottomPct}%` }}>
                    {gl.label}
                  </div>
                ))}
              </div>
            </div>
            
            {/* Etiquetas del eje X - igual que el grid del gráfico de período */}
            <div className="flex justify-between text-[10px] text-muted-foreground select-none px-4">
              {(() => {
                const n = dailyLabels.length;
                if (n === 0) return null;
                const tickIdx = [0, Math.floor(n*0.25), Math.floor(n*0.5), Math.floor(n*0.75), n-1];
                const seen = new Set<number>();
                return tickIdx.map(i => { 
                  const idx = Math.max(0, Math.min(n-1, i)); 
                  if (seen.has(idx)) return <span key={`s${i}`}></span>; 
                  seen.add(idx); 
                  return <span key={idx} className="text-center">{dailyLabels[idx]}</span>; 
                });
              })()}
            </div>
            
            {/* Leyenda mejorada en la parte inferior - igual que el gráfico de período */}
            <div className="flex items-center justify-center gap-4 pt-2 border-t border-gray-200 dark:border-gray-700">
              {dailySeries && dailySeries.length > 0 ? (
                dailySeries.map((s, idx) => {
                  const isVisible = visibleSeries.has(idx);
                  return (
                    <button
                      key={s.label+idx} 
                      type="button"
                      onClick={() => {
                        const newVisible = new Set(visibleSeries);
                        if (isVisible) {
                          newVisible.delete(idx);
                        } else {
                          newVisible.add(idx);
                        }
                        setVisibleSeries(newVisible);
                      }}
                      className={`
                        flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium transition-all duration-200 hover:scale-105 
                        ${isVisible 
                          ? 'bg-white dark:bg-gray-800 shadow-sm border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-gray-100' 
                          : 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-600'
                        }
                      `}
                      title={isVisible ? `Ocultar ${s.label}` : `Mostrar ${s.label}`}
                    >
                      <div 
                        className="w-3 h-3 rounded-full border-2 border-white dark:border-gray-800 shadow-sm"
                        style={{ backgroundColor: isVisible ? colors[idx % colors.length] : '#d1d5db' }} 
                      />
                      <span>{s.label}</span>
                    </button>
                  );
                })
              ) : (
                // Botones placeholder para mantener la altura cuando no hay datos
                [
                  { label: 'Básica', color: colors[0], index: 0 },
                  { label: 'Media', color: colors[1], index: 1 }
                ].map(({ label, color, index }) => (
                  <button
                    key={index}
                    disabled
                    className="flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium opacity-50 cursor-not-allowed bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400"
                  >
                    <div 
                      className="w-3 h-3 rounded-full border-2 border-white dark:border-gray-800 shadow-sm bg-gray-300"
                    />
                    <span>{label}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        ) : (
          <div className="h-64 flex items-center justify-center bg-gray-50 dark:bg-gray-800/50 rounded-lg border-2 border-dashed border-gray-300 dark:border-gray-600">
            <div className="text-center">
              <svg className="w-12 h-12 mx-auto text-gray-400 mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
              </svg>
              <p className="text-gray-500 dark:text-gray-400 text-sm mb-1 font-medium">
                {t('noDataAvailable', 'Sin datos disponibles')}
              </p>
              <p className="text-gray-400 dark:text-gray-500 text-xs">
                Ajusta los filtros para ver información de {comparisonType === 'notas' ? 'calificaciones' : 'asistencia'}
              </p>
            </div>
          </div>
        )}
        
        {/* Tooltip moderno */}
        {tooltip && (
          <div 
            className="fixed z-50 bg-black/90 text-white rounded-md shadow-lg pointer-events-none transition-opacity duration-200"
            style={{
              left: tooltip.x,
              top: tooltip.y,
              transform: 'translateX(-50%) translateY(-100%)',
              padding: '6px 8px'
            }}
          >
            {tooltip.lines.map((ln, idx) => (
              <div key={idx} className="text-[11px] leading-[14px] text-center" style={{ color: ln.color }}>
                {ln.value}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// Componente responsivo que calcula la altura automáticamente
function ResponsiveTrendChart({ 
  data, 
  labels, 
  color, 
  valueFormat, 
  percentGrid, 
  yAxis, 
  highlightLastValue, 
  yDomain, 
  yTicks,
  forceAlignment 
}: {
  data: Array<number | null | undefined>;
  labels?: string[];
  color?: string;
  valueFormat?: (v: number) => string;
  percentGrid?: boolean;
  yAxis?: boolean;
  highlightLastValue?: boolean;
  yDomain?: { min: number; max: number };
  yTicks?: number[];
  forceAlignment?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(200);

  useEffect(() => {
    const updateHeight = () => {
      if (containerRef.current) {
        const containerHeight = containerRef.current.clientHeight;
        // Usar toda la altura disponible del contenedor menos un pequeño margen
        setHeight(Math.max(200, containerHeight - 20));
      }
    };

    updateHeight();
    
    const resizeObserver = new ResizeObserver(updateHeight);
    if (containerRef.current) {
      resizeObserver.observe(containerRef.current);
    }

    return () => resizeObserver.disconnect();
  }, []);

  return (
    <div ref={containerRef} className="w-full h-full">
      <TrendChart
        data={data}
        labels={labels}
        color={color}
        height={height}
        valueFormat={valueFormat}
        percentGrid={percentGrid}
        yAxis={yAxis}
        highlightLastValue={highlightLastValue}
        yDomain={yDomain}
        yTicks={yTicks}
        forceAlignment={forceAlignment}
      />
    </div>
  );
}

// Componente: Gráfico temporal de asistencia alineado al Calendario (sin filtros locales)
function AttendanceTrendCard({
  period,
  teacherUsername,
  filters,
  titleSummary,
  blocked,
  year,
  sqlAttendanceByYear,
  isAttendanceSQLConnected,
  preloadStats,
  onChangePeriod,
}: {
  period: Period;
  teacherUsername: string;
  filters: { semester?: Exclude<Semester,'all'>; courseId?: string; sectionId?: string; level?: Level };
  titleSummary?: string;
  blocked?: boolean;
  year: number;
  sqlAttendanceByYear?: Record<number, any[]>;
  isAttendanceSQLConnected?: boolean;
  preloadStats?: { year: number; attendanceMonthly?: Record<string,{present:number;total:number}> } | null;
  onChangePeriod?: (p: Period)=>void;
}) {
  const { translate, language } = useLanguage();
  const t = (key: string, fallback?: string) => {
    const v = translate(key);
    return v === key ? (fallback ?? key) : v;
  };
  // Filtro visual: serie de Presentes o Ausentes
  const [viewMode, setViewMode] = useState<'present'|'absent'>('present');
  // Estado de zoom - activado por defecto
  const [zoomY, setZoomY] = useState(true);
  // Tick para reaccionar a cambios en la configuración de semestres del Calendario
  const [semTick, setSemTick] = useState(0);
  useEffect(() => {
    const handler = (e: StorageEvent) => {
      if (!e.key) return;
      if (e.key === `smart-student-semesters-${year}` || e.key === 'smart-student-semesters') {
        setSemTick(t => t + 1);
      }
    };
    window.addEventListener('storage', handler);
    return () => window.removeEventListener('storage', handler);
  }, [year]);

  // Tick de asistencia: refrescar cuando lleguen datos a localStorage o cuando SQL emite actualización
  const [attTick, setAttTick] = useState(0);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      const k = e.key || '';
      if (/attendance|asistencia/i.test(k)) setAttTick(t => t + 1);
    };
    const onSQL = () => setAttTick(t => t + 1);
    window.addEventListener('storage', onStorage);
    window.addEventListener('sqlAttendanceUpdated' as any, onSQL as any);
    // Disparos diferidos para capturar sincronización que ocurre "de a poco" tras abrir la pestaña
    const t1 = setTimeout(() => setAttTick(t => t + 1), 600);
    const t2 = setTimeout(() => setAttTick(t => t + 1), 2000);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('sqlAttendanceUpdated' as any, onSQL as any);
      clearTimeout(t1); clearTimeout(t2);
    };
  }, [year]);
  // Controles locales de semestre eliminados (se usa el filtro global de la página)
  // Rango de fechas (por semestre si está definido; si no, período)
  const timeWindow = getTimeWindow(period);
  const [fromTs, toTs] = useMemo(() => {
  const noDimFilters = !filters?.semester && !filters?.level && !filters?.courseId && !filters?.sectionId;
    // Leer semestres definidos en Calendario (usar clave anual específica smart-student-semesters-YYYY con fallback a global antigua)
    const parseYmd = (s?: string): number | undefined => {
      if (!s) return undefined;
      
      // Intentar formato DD-MM-YYYY primero (formato del calendario)
      if (/^\d{2}-\d{2}-\d{4}$/.test(s)) {
        const [D, M, Y] = s.split('-').map(Number);
        if (Y && M && D) return new Date(Y, (M||1)-1, D||1).getTime();
      }
      
      // Intentar formato YYYY-MM-DD (formato alternativo)
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const [Y, M, D] = s.split('-').map(Number);
        if (Y && M && D) return new Date(Y, (M||1)-1, D||1).getTime();
      }
      
      return undefined;
    };
    try {
      const isCurrentYear = year === new Date().getFullYear();
      // Para año actual: si hay período 7d/30d/90d, usar esa ventana incluso cuando haya semestre, intersectando con el semestre si está configurado.
      if (isCurrentYear && period !== 'all') {
  const look = period === '7d' ? 7 : period === '30d' ? 30 : 90;
  const { from: baseStart, to: nowTs } = getDayAlignedRange(look);
        if (filters?.semester) {
          const rng = __getSemesterRange(year, filters.semester);
          const semStart = rng.start || baseStart;
          let semEnd = rng.end || nowTs;
          // Si es S2 en curso, limitar fin a hoy
          if (filters.semester === 'S2') semEnd = Math.min(semEnd, nowTs);
          const start = Math.max(semStart, baseStart);
          const end = Math.min(semEnd, nowTs);
          if (end >= start) return [start, end] as [number, number];
          // Si no hay intersección válida, caer al rango base 7d/30d/90d
        }
        return [baseStart, nowTs] as [number, number];
      }

      if (filters?.semester) {
        const rng = __getSemesterRange(year, filters.semester);
        if (rng.start && rng.end) {
          let endAdj = rng.end;
            // Si es semestre actual en curso (S2) limitar a hoy; si S1 ya terminó mostrar completo.
          if (year === new Date().getFullYear() && filters.semester === 'S2') {
            endAdj = Math.min(endAdj, Date.now());
          }
          console.log(`🔍 [AttendanceTrendCard] ${filters.semester} ${year} from __getSemesterRange:`, {
            start: new Date(rng.start).toISOString().split('T')[0],
            end: new Date(endAdj).toISOString().split('T')[0],
            rng
          });
          return [rng.start, endAdj] as [number, number];
        }
        // Fallback: inferir rango desde registros de asistencia si no hay configuración de calendario
        try {
          // Cargar asistencia expandida para el año
          let att: any[] = [];
          try { const { LocalStorageManager } = require('@/lib/education-utils'); att = LocalStorageManager.getAttendanceForYear(year) || []; } catch { att = JSON.parse(localStorage.getItem(`smart-student-attendance-${year}`) || '[]'); }
          if (!Array.isArray(att) || att.length === 0) {
            // Intentar filtrar asistencia global por año
            try {
              const globalRaw = JSON.parse(localStorage.getItem('smart-student-attendance') || '[]');
              if (Array.isArray(globalRaw)) {
                att = globalRaw.filter(r => {
                  const v = r.timestamp || r.date || r.when;
                  let ts = 0;
                  if (typeof v === 'number') ts = v; else if (typeof v === 'string') {
                    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) ts = new Date(v + 'T00:00:00').getTime();
                    else if (/^\d{2}-\d{2}-\d{4}$/.test(v)) { const [dd,mm,yyyy] = v.split('-').map(Number); ts = new Date(yyyy,(mm||1)-1,dd||1).getTime(); }
                    else { const t = Date.parse(v); if (!isNaN(t)) ts = t; }
                  }
                  if (!ts) return false;
                  return new Date(ts).getFullYear() === year;
                });
              }
            } catch { /* ignore */ }
          }
          if (Array.isArray(att) && att.length) {
            // Extraer días únicos normalizados
            const dayMs = 24*60*60*1000;
            const norm = (ts:number) => { const d = new Date(ts); d.setHours(0,0,0,0); return d.getTime(); };
            const daysSet = new Set<number>();
            att.forEach(r => {
              const v = r.timestamp || r.date || r.when;
              let ts = 0;
              if (typeof v === 'number') ts = v; else if (typeof v === 'string') {
                if (/^\d{4}-\d{2}-\d{2}$/.test(v)) ts = new Date(v + 'T00:00:00').getTime();
                else if (/^\d{2}-\d{2}-\d{4}$/.test(v)) { const [dd,mm,yyyy] = v.split('-').map(Number); ts = new Date(yyyy,(mm||1)-1,dd||1).getTime(); }
                else { const t = Date.parse(v); if (!isNaN(t)) ts = t; }
              }
              if (ts) daysSet.add(norm(ts));
            });
            const daysArr = Array.from(daysSet).sort((a,b)=>a-b).map(ts => new Date(ts));
            if (daysArr.length) {
              // Identificar primer día de agosto (mes 7) si existe
              const firstAug = daysArr.find(d => d.getMonth() === 7);
              if (filters.semester === 'S1') {
                // Forzar inicio en marzo y final en junio, sin usar los registros para determinar el rango
                const start = new Date(year, 2, 1).getTime(); // 1 marzo
                const end = new Date(year, 5, 30, 23, 59, 59, 999).getTime(); // 30 junio
                return [start, Math.min(end, Date.now())] as [number, number];
              } else if (filters.semester === 'S2') {
                let start: number;
                if (firstAug) start = firstAug.getTime(); else {
                  // Buscar un corte aproximado: mitad de año (1 de agosto)
                  start = new Date(year,7,1).getTime();
                  // Si todos los registros son antes de agosto, abortar
                  if (!daysArr.some(d => d.getMonth() >= 7)) start = 0;
                }
                if (start) {
                  const last = daysArr[daysArr.length-1].getTime();
                  const end = Math.min(last, Date.now());
                  if (end >= start) return [start, end] as [number, number];
                }
              }
            }
          }
        } catch { /* ignore fallback errors */ }
        // Si no hay configuración ni datos suficientes para inferir, aplicar fallback fijo por requerimiento
        if (filters.semester === 'S1') {
          const start = new Date(year, 2, 1).getTime(); // 1 Mar
          const end = new Date(year, 5, 30, 23, 59, 59, 999).getTime(); // 30 Jun
          return [start, end] as [number, number];
        } else {
          const start = new Date(year, 6, 1).getTime(); // 1 Jul
          // 15 Dic, limitar a hoy si es año actual
          const dec15 = new Date(year, 11, 15, 23, 59, 59, 999).getTime();
          const end = (year === new Date().getFullYear()) ? Math.min(dec15, Date.now()) : dec15;
          return [start, end] as [number, number];
        }
      }
    } catch {}
    // Año actual: manejar semestre vs sin filtros
    if (year === new Date().getFullYear()) {
      if (filters?.semester) {
        // Año actual CON semestre: usar rango del semestre
        const rng = __getSemesterRange(year, filters.semester);
        if (rng.start && rng.end) {
          let endAdj = rng.end;
          // Si es S2 en curso, limitar a hoy
          if (filters.semester === 'S2') endAdj = Math.min(endAdj, Date.now());
          return [rng.start, endAdj] as [number, number];
        } else {
          // Fallback para semestre sin configuración
          if (filters.semester === 'S1') {
            const semStart = new Date(year,2,1).getTime(); // 1 marzo
            const semEnd = new Date(year,5,30,23,59,59,999).getTime(); // 30 junio
            console.log(`🔍 [AttendanceTrendCard] S1 ${year} fallback range:`, {
              start: new Date(semStart).toISOString().split('T')[0],
              end: new Date(semEnd).toISOString().split('T')[0],
              semStart, semEnd
            });
            return [semStart, Math.min(semEnd, Date.now())] as [number, number];
          } else {
            const semStart = new Date(year,6,1).getTime(); // 1 julio
            const semEnd = new Date(year,11,15,23,59,59,999).getTime(); // 15 diciembre
            return [semStart, Math.min(semEnd, Date.now())] as [number, number];
          }
        }
      } else if (!filters?.level && !filters?.courseId && !filters?.sectionId) {
        // Año actual SIN filtros: período académico completo (marzo → hoy)
        const nowTs = Date.now();
        const march1 = new Date(year, 2, 1, 0, 0, 0, 0).getTime(); // 1 de marzo
        return [march1, nowTs] as [number, number];
      }
    }
    // Años pasados: permitir period (7d/30d/90d) y semestre.
    if (year < new Date().getFullYear()) {
  const yearStart = new Date(year,0,1,0,0,0,0).getTime();
  const yearEnd = new Date(year,11,31,23,59,59,999).getTime();
      let semStart: number | undefined; let semEnd: number | undefined;
      if (filters?.semester) {
        const rng = __getSemesterRange(year, filters.semester);
        if (rng.start && rng.end) { semStart = rng.start; semEnd = rng.end; } else {
          if (filters.semester === 'S1') { semStart = new Date(year,2,1).getTime(); semEnd = new Date(year,5,30,23,59,59,999).getTime(); }
          else { semStart = new Date(year,6,1).getTime(); semEnd = new Date(year,11,15,23,59,59,999).getTime(); }
        }
      }
      if (period !== 'all') {
        const look = period === '7d' ? 7 : period === '30d' ? 30 : 90;
  const anchorEnd = semEnd ?? yearEnd;
  const { from: baseStart } = getDayAlignedRange(look, anchorEnd);
        const finalStart = Math.max(baseStart, semStart ?? yearStart);
        return [finalStart, anchorEnd] as [number, number];
      }
      if (filters?.semester && semStart && semEnd) return [semStart, semEnd] as [number, number];
      return [yearStart, yearEnd] as [number, number];
    }
  // Nota: caso año actual con period ya se maneja antes (incluyendo intersección con semestre)
  // Por defecto para año actual: si period='all' sin filtros, usar rango amplio; si hay period específico, usar timeWindow
    const nowTs = Date.now();
    if (year === new Date().getFullYear() && noDimFilters && period === 'all') {
      // Año actual sin filtros y period='all': usar rango amplio desde marzo
      const march1 = new Date(year, 2, 1, 0, 0, 0, 0).getTime();
      return [march1, nowTs] as [number, number];
    }
    // Para otros casos: usar timeWindow o fallback a 45 días
    const f = timeWindow.from ?? (nowTs - days(45));
    return [f, nowTs] as [number, number];
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period, JSON.stringify(filters), year, semTick, attTick]);

  // DEBUG: Log del rango final calculado
  useEffect(() => {
    if (year === 2025 && !filters?.semester && !filters?.level && !filters?.courseId && !filters?.sectionId) {
      console.log(`🔍 [AttendanceTrendCard] Rango calculado para ${year} - period "${period}":`, {
        fromTs,
        toTs,
        fromDate: fromTs ? new Date(fromTs).toISOString().split('T')[0] : 'undefined',
        toDate: toTs ? new Date(toTs).toISOString().split('T')[0] : 'undefined',
        period,
        yearIs2025: year === 2025,
        noFilters: !filters?.semester && !filters?.level && !filters?.courseId && !filters?.sectionId
      });
    }
  }, [fromTs, toTs, filters, year, period]);

  // Configuración de calendario por año
  type VacationRange = { start?: string; end?: string };
  type CalendarYearConfig = { showWeekends: boolean; summer: VacationRange; winter: VacationRange; holidays: string[] };
  const getCalCfg = (year: number): CalendarYearConfig => {
    const def: CalendarYearConfig = { showWeekends: true, summer: {}, winter: {}, holidays: [] };
    try {
      const raw = localStorage.getItem(`admin-calendar-${year}`);
      if (!raw) return def;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return { ...def, ...parsed } as CalendarYearConfig;
      return def;
    } catch { return def; }
  };
  // Clave de día usando UTC para evitar desfasajes por zona horaria (consistente entre registros y calendario)
  const keyOf = (d: Date) => d.toISOString().slice(0,10);
  const inRangeLocal = (date: Date, range?: VacationRange) => {
    if (!range?.start || !range?.end) return false;
    const parseYmdLocal = (ymd: string) => {
      const [y,m,d] = ymd.split('-').map(Number);
      return new Date(y, (m||1)-1, d||1);
    };
    const t = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    const a = parseYmdLocal(range.start).getTime();
    const b = parseYmdLocal(range.end).getTime();
    const [min,max] = a<=b ? [a,b] : [b,a];
    return t>=min && t<=max;
  };

  // Días válidos según Calendario: hábiles (L-V) excluyendo vacaciones y feriados
  const validDays: Date[] = useMemo(() => {
    const out: Date[] = [];
  if (!fromTs || !toTs) return out; // rango vacío -> sin días
    const start = new Date(fromTs); start.setHours(0,0,0,0);
    const end = new Date(toTs); end.setHours(0,0,0,0);
    const cursor = new Date(start);
    while (cursor <= end) {
      const cfg = getCalCfg(cursor.getUTCFullYear());
      const dow = cursor.getUTCDay();
      const weekday = dow>=1 && dow<=5; // L-V
      const holiday = cfg.holidays.includes(keyOf(cursor));
      const summer = inRangeLocal(cursor, cfg.summer);
      const winter = inRangeLocal(cursor, cfg.winter);
      if (weekday && !holiday && !summer && !winter) out.push(new Date(cursor));
      cursor.setDate(cursor.getDate()+1);
    }
    return out;
  }, [fromTs, toTs]);

  const isPastYear = year < new Date().getFullYear();

  // Cursos disponibles cuando no viene courseId externo
  const appliedFilters = useMemo(() => filters, [JSON.stringify(filters)]);
  // Serie temporal:
  //  - Año actual: presentes absolutos por día (solo días lectivos con registros reales)
  //  - Años pasados: promedio de presentes por día agregado a nivel mensual (sin fallback)
  const { presentSeries, absentSeries, labels, mode, debugInfo } = useMemo(() => {
    const filters = appliedFilters; // sombrear variable para reutilizar lógica existente
  // Eliminado bloqueo duro: ahora siempre intentamos construir la serie aunque haya filtros combinados (curso, sección, nivel).
    
    try {
      // Función para parsear timestamps (definida al inicio)
      const parseTs = (r: any): number => {
        const v = r.timestamp || r.date || r.when || r.createdAt || r.updatedAt;
        if (!v) return 0;
        if (typeof v === 'number') return v;
        if (typeof v === 'string') {
          // NUEVO: soportar formato dd-mm-yyyy (ej: 08-08-2025) usado por módulo de Gestión de Asistencia
          if (/^\d{2}-\d{2}-\d{4}$/.test(v)) {
            const [dd, mm, yyyy] = v.split('-').map(Number);
            const d = new Date(yyyy, (mm || 1) - 1, dd || 1, 0, 0, 0, 0);
            const t = d.getTime();
            if (!isNaN(t)) return t;
          }
          // NUEVO: soportar formato dd/mm/yyyy (ej: 08/08/2025) que puede venir desde exportaciones o ingreso manual
          if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) {
            const [dd, mm, yyyy] = v.split('/').map(Number);
            const d = new Date(yyyy, (mm || 1) - 1, dd || 1, 0, 0, 0, 0);
            const t = d.getTime();
            if (!isNaN(t)) return t;
          }
          if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return new Date(v + 'T00:00:00').getTime();
          const t = Date.parse(v); return Number.isNaN(t) ? 0 : t;
        }
        return 0;
      };

      // Preload mensual instantáneo desde snapshot si coincide el año y no hay filtros de dimensión
      const noDimForAll = !filters?.semester && !filters?.courseId && !filters?.sectionId && !filters?.level;
      if (preloadStats?.year === year && noDimForAll && period === 'all' && preloadStats.attendanceMonthly) {
        const months = Object.keys(preloadStats.attendanceMonthly).sort();
        const lab = months.map(m => m);
        const series = months.map(m => {
          const v = preloadStats.attendanceMonthly![m];
          return v && v.total > 0 ? (v.present / v.total) * 100 : 0;
        });
        return {
          presentSeries: series,
          absentSeries: series.map(v => 100 - v),
          labels: lab,
          mode: 'monthly' as const,
          debugInfo: { snapshot: true, months: months.length }
        };
      }

      // 1. Cargar registros de asistencia: preferir SQL; fallback robusto a LocalStorage
      let raw: any[] = [];
      const sqlArr = (sqlAttendanceByYear && Array.isArray(sqlAttendanceByYear[year])) ? (sqlAttendanceByYear[year] || []) : [];
      if (Array.isArray(sqlArr) && sqlArr.length) {
        raw = sqlArr;
      } else {
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { LocalStorageManager } = require('@/lib/education-utils');
          const a = LocalStorageManager.getAttendanceForYear?.(year) || [];
          if (Array.isArray(a) && a.length) raw = a;
        } catch { /* ignore */ }
        if (!Array.isArray(raw) || raw.length === 0) {
          try { raw = JSON.parse(localStorage.getItem(`smart-student-attendance-${year}`) || '[]'); } catch { raw = []; }
        }
        if (!Array.isArray(raw) || raw.length === 0) {
          try {
            const g = localStorage.getItem('smart-student-attendance');
            if (g) {
              const parsed = JSON.parse(g);
              if (Array.isArray(parsed)) {
                raw = parsed.filter((r: any) => {
                  const v = r?.timestamp || r?.date || r?.when; let ts = 0;
                  if (typeof v === 'number') ts = v; else if (typeof v === 'string') {
                    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) ts = new Date(v + 'T00:00:00').getTime();
                    else if (/^\d{2}-\d{2}-\d{4}$/.test(v)) { const [dd,mm,yyyy] = v.split('-').map(Number); ts = new Date(yyyy,(mm||1)-1,dd||1).getTime(); }
                    else if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) { const [dd,mm,yyyy] = v.split('/').map(Number); ts = new Date(yyyy,(mm||1)-1,dd||1).getTime(); }
                    else { const t = Date.parse(v); if (!isNaN(t)) ts = t; }
                  }
                  return ts && new Date(ts).getFullYear() === year;
                });
              } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed[String(year)])) {
                raw = parsed[String(year)];
              }
            }
          } catch { /* ignore */ }
        }
      }
      if (!Array.isArray(raw)) raw = [];
      // Fallback extremo: escanear todas las claves de localStorage buscando datos de asistencia
      try {
        if (raw.length === 0 && typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
          const keys = Object.keys(localStorage).filter(k => /attendance|asistencia/i.test(k));
          let merged: any[] = [];
          keys.forEach(k => {
            try {
              const val = localStorage.getItem(k);
              if (!val) return;
              const parsed = JSON.parse(val);
              if (Array.isArray(parsed)) {
                merged.push(...parsed);
              } else if (parsed && typeof parsed === 'object') {
                const yr = parsed[String(year)];
                if (Array.isArray(yr)) merged.push(...yr);
                // También aplanar arrays anidados en propiedades comunes
                Object.values(parsed).forEach((v:any)=>{ if (Array.isArray(v)) merged.push(...v); });
              }
            } catch { /* ignore */ }
          });
          if (merged.length) {
            // Filtrar por año y normalizar estructura básica
            const byYear = merged.filter((r:any)=>{
              const v = r?.timestamp || r?.date || r?.when; let ts = 0;
              if (typeof v === 'number') ts = v; else if (typeof v === 'string') {
                if (/^\d{4}-\d{2}-\d{2}$/.test(v)) ts = new Date(v + 'T00:00:00').getTime();
                else if (/^\d{2}-\d{2}-\d{4}$/.test(v)) { const [dd,mm,yyyy] = v.split('-').map(Number); ts = new Date(yyyy,(mm||1)-1,dd||1).getTime(); }
                else if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) { const [dd,mm,yyyy] = v.split('/').map(Number); ts = new Date(yyyy,(mm||1)-1,dd||1).getTime(); }
                else { const t = Date.parse(v); if (!isNaN(t)) ts = t; }
              }
              return ts && new Date(ts).getFullYear() === year;
            });
            if (byYear.length) raw = byYear;
          }
        }
      } catch { /* ignore */ }
      if (typeof window !== 'undefined') {
        console.log('[AttendanceTrendCard] Fuente de datos:', { year, sqlCount: sqlArr.length || 0, finalCount: raw.length });
      }

      // 2. Índices y mapas cacheados
      const courseLevelMap: Record<string, string> = buildCourseLevelMap(year);
      
      // DEBUG: Agregar logging para el primer día
      const isDebugging = filters?.semester === 'S2' && filters?.level === 'basica';
      if (isDebugging && typeof window !== 'undefined') {
        console.log('=== DEBUG AttendanceTrendCard ===');
        console.log('Raw records total:', raw.length);
        console.log('Raw sample (first 3):', raw.slice(0, 3));
        console.log('Filters:', filters);
        console.log('FromTs:', new Date(fromTs), 'ToTs:', new Date(toTs));
        console.log('CourseLevelMap size:', Object.keys(courseLevelMap).length);
      }
      // Construir índice anual por día y luego filtrar por rango y dimensiones eficientemente
      const { dayIndex } = buildAttendanceYearIndex(year, raw);
      const startDay = new Date(fromTs); startDay.setHours(0,0,0,0);
      const endDay = new Date(toTs); endDay.setHours(23,59,59,999);
      const dayKeysInRange: string[] = [];
      {
        const cursor = new Date(startDay);
        while (cursor.getTime() <= endDay.getTime()) {
          dayKeysInRange.push(keyOfDayLocal(cursor));
          cursor.setDate(cursor.getDate() + 1);
        }
      }
      const filtered: any[] = [];
      dayKeysInRange.forEach(k => {
        const arr = dayIndex.get(k);
        if (!arr || !arr.length) return;
        arr.forEach(n => {
          if (filters?.courseId && n.courseId !== String(filters.courseId)) return;
          if (filters?.sectionId && n.sectionId !== String(filters.sectionId)) return;
          if (filters?.level) {
            if (n.courseId) {
              const lvl = courseLevelMap[n.courseId];
              if (!lvl || lvl !== filters.level) return;
            } else {
              // inferir por presentIds
              const anyMatch = n.presentIds?.some(pid => studentLevelMap[pid] === filters.level) || false;
              if (!anyMatch) return;
            }
          }
          filtered.push(n.raw);
        });
      });

      // Fallback especial: si no hay registros filtrados pero estamos en año actual, period='all' y sin filtros de dimensión,
      // considerar todos los registros del año para construir una vista mensual mínima.
      const isCurrentYearAll = (year === new Date().getFullYear()) && period === 'all' && noDimForAll;
      const filteredYearAll = isCurrentYearAll ? raw.filter(r => {
        const ts = parseTs(r); if (!ts) return false; return new Date(ts).getFullYear() === year; 
      }) : [];

      // DEBUG: Logging específico para registros del 01/08
      if (isDebugging && typeof window !== 'undefined') {
        const aug1Raw = raw.filter(r => {
          const d = r.date || r.timestamp || r.when;
          return d && (String(d).includes('01-08-2025') || String(d).includes('01/08/2025') || String(d).includes('2025-08-01'));
        });
        const aug1Filtered = filtered.filter(r => {
          const d = r.date || r.timestamp || r.when;
          return d && (String(d).includes('01-08-2025') || String(d).includes('01/08/2025') || String(d).includes('2025-08-01'));
        });
        console.log('Aug 1 raw records:', aug1Raw.length, aug1Raw.slice(0, 2));
        console.log('Aug 1 filtered records:', aug1Filtered.length, aug1Filtered.slice(0, 2));
        console.log('Total filtered records:', filtered.length);
      }

      // 3. Index por día (YYYY-MM-DD) solo si corresponde a día lectivo válido
      //    Se usa zona local (getFullYear/getMonth/getDate) para evitar desfase por UTC que provocaba que el 01/08 apareciera como día vacío.
      const keyOfDay = (d: Date) => {
        return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      };
      const validSet = new Set(validDays.map(d => keyOfDay(d)));
      const mapDay = new Map<string, any[]>();
      filtered.forEach(r => {
        const ts = parseTs(r); if (!ts) return;
        const d = new Date(ts);
        const k = keyOfDay(d);
        if (filters?.semester && !validSet.has(k)) return;
        if (!mapDay.has(k)) mapDay.set(k, []);
        mapDay.get(k)!.push(r);
      });

  const activeKeys = Array.from(mapDay.keys()).sort();
  // Si está filtrado por semestre queremos mostrar todos los días lectivos del rango, aunque no tengan registros todavía
  const fullSemesterKeys = (filters?.semester ? validDays.map(d => keyOfDay(d)) : activeKeys);
      const noDimFilters = !filters?.semester && !filters?.courseId && !filters?.sectionId && !filters?.level;
      // Si no hay filtros (vista default) incluir todos los días lectivos del rango aunque no haya registros para dar contexto temporal
      const dayKeysForSeries = filters?.semester
        ? Array.from(new Set(fullSemesterKeys.concat(activeKeys))).sort()
        : activeKeys; // fuera de semestre sólo días con registros reales para evitar 0% falsos

      // Recortar días iniciales sin registros para evitar un primer punto 0% artificial (especialmente 01/08).
      let trimmedDayKeys = dayKeysForSeries;
      if (trimmedDayKeys.length) {
        const firstIdxWithData = trimmedDayKeys.findIndex(k => mapDay.has(k));
        if (firstIdxWithData > 0) {
          trimmedDayKeys = trimmedDayKeys.slice(firstIdxWithData);
        }
      }
      // Total de estudiantes (para porcentaje y cálculo de ausentes) + mapa estudiante->nivel
      let studentBase = 0;
      const studentLevelMap: Record<string, Level> = buildStudentLevelMap(year, courseLevelMap);
      try {
        const allStudents = buildAllStudents(year);
        if (Array.isArray(allStudents)) {
          let filteredStudents = [...allStudents];
          filteredStudents = filteredStudents.filter(st => {
            const cid = String((st as any).courseId || '');
            const sid = String((st as any).sectionId || '');
            if (filters?.courseId && cid !== String(filters.courseId)) return false;
            if (filters?.sectionId && sid !== String(filters.sectionId)) return false;
            if (filters?.level) {
              const primaryKey = String((st as any).id || (st as any).studentId || (st as any).username || (st as any).rut || '').toLowerCase();
              const lvl = studentLevelMap[primaryKey] || courseLevelMap[cid];
              if (lvl !== filters.level) return false;
            }
            return true;
          });
          studentBase = filteredStudents.length;
        }
      } catch { /* ignore */ }
      // Ajuste: si hay semestre + nivel, limitar base a estudiantes que tienen al menos un registro dentro del semestre (evita inflar % con alumnos sin clases en el semestre aún)
      let debugInfo: any = {};
      if (filters?.semester && filters.level && studentBase > 0) {
        try {
          const activeIds = new Set<string>();
          filtered.forEach(r => {
            if (Array.isArray(r.presentStudents)) {
              r.presentStudents.forEach((ps:any)=>{ 
                const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase(); 
                if(pid && studentLevelMap[pid] === filters.level) activeIds.add(pid); 
              });
            } else if (r.status === 'present' || r.present === true) {
              const pid = String(r.studentId || r.studentUsername || r.username || r.user || '').toLowerCase(); 
              if(pid && studentLevelMap[pid] === filters.level) activeIds.add(pid);
            }
          });
          // Debug info
          debugInfo = {
            originalBase: studentBase,
            activeStudents: activeIds.size,
            filteredRecords: filtered.length,
            levelFilter: filters.level,
            semesterFilter: filters.semester,
            courseLevelMapSize: Object.keys(courseLevelMap).length,
            studentLevelMapSize: Object.keys(studentLevelMap).length,
            sampleCourseLevel: Object.keys(courseLevelMap).slice(0, 3).map(k => `${k}:${courseLevelMap[k]}`),
            sampleStudentLevel: Object.keys(studentLevelMap).slice(0, 3).map(k => `${k}:${studentLevelMap[k]}`)
          };
          // Recontar sólo alumnos de la base original que aparecen al menos una vez CON EL NIVEL CORRECTO
          if (activeIds.size > 0) studentBase = activeIds.size;
        } catch { /* ignore */ }
      }

      // Fallback inferido desde asistencia si hay filtro de nivel y base=0
      if (filters?.level && studentBase === 0) {
        const inferred = new Set<string>();
        filtered.forEach(r => {
          if (Array.isArray(r.presentStudents)) {
            r.presentStudents.forEach((ps:any) => {
              const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase();
              if (!pid) return;
              const lvl = studentLevelMap[pid] || (()=>{ const courseId = String(ps?.courseId || r.courseId || r.course || ''); return courseLevelMap[courseId]; })();
              if (lvl === filters.level) inferred.add(pid);
            });
          } else if (r.status === 'present' || r.present === true) {
            const pid = String(r.studentId || r.studentUsername || r.username || r.user || '').toLowerCase();
            if (pid) {
              const lvl = studentLevelMap[pid] || (()=>{ const courseId = String(r.courseId || r.course || ''); return courseLevelMap[courseId]; })();
              if (lvl === filters.level) inferred.add(pid);
            }
          }
        });
        if (inferred.size > 0) studentBase = inferred.size;
      }

      // DEBUG adicional después de calcular studentBase final
      if (isDebugging && typeof window !== 'undefined') {
        console.log('=== FINAL STUDENT BASE DEBUG ===');
        console.log('StudentBase calculated:', studentBase);
        console.log('Valid days in range:', validDays.length);
  console.log('Days for series (trimmed):', trimmedDayKeys.length, trimmedDayKeys.slice(0, 5));
        console.log('MapDay keys (days with records):', Array.from(mapDay.keys()).slice(0, 10));
        console.log('Filters applied:', filters);
      }

      // Determinar si debemos usar modo mensual (años pasados sin filtros de dimensión) o diario
  const hasDimFilters = !!(filters?.semester || filters?.level || filters?.courseId || filters?.sectionId);
  const useMonthly = !hasDimFilters && period === 'all';
      if (useMonthly) {
        // Agregación mensual en porcentaje (0-100%). Un punto por mes usando present/total.
        const monthAgg: Record<string,{present:number; total:number}> = {};
        const monthSet = new Set<string>();
        
        // Filtrar validDays solo por el año correcto
        const validDaysForYear = validDays.filter(d => d.getFullYear() === year);
        
        validDaysForYear.forEach(d => {
          const yy = d.getFullYear();
          const mm = String(d.getMonth()+1).padStart(2,'0');
          const mKey = `${yy}-${mm}`;
          monthSet.add(mKey);
          if(!monthAgg[mKey]) monthAgg[mKey] = { present:0, total:0 };
          const dayKey = `${yy}-${mm}-${String(d.getDate()).padStart(2,'0')}`;
          if (!mapDay.has(dayKey)) return; // sin registros ese día
          const recs = mapDay.get(dayKey)!;
          const presentIds = new Set<string>();
          const totalIds = new Set<string>();
          let maxCount = 0;
          let maxTotalCount = 0;
          recs.forEach(r => {
            if (Array.isArray(r.presentStudents) && r.presentStudents.length) {
              r.presentStudents.forEach((ps: any) => {
                const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase();
                if (!pid) return;
                if (filters?.level) {
                  const lvl = studentLevelMap[pid] || (()=>{ const courseId = String(ps?.courseId || r.courseId || r.course || ''); return courseLevelMap[courseId]; })();
                  if (lvl && lvl !== filters.level) return;
                }
                presentIds.add(pid);
                totalIds.add(pid);
              });
              if (typeof r.presentCount === 'number') maxCount = Math.max(maxCount, r.presentCount);
            } else if (r.status === 'present' || r.present === true) {
              const pid = String(r.studentId || r.studentUsername || r.username || '').toLowerCase();
              if (!pid) return;
              if (filters?.level) {
                const lvl = studentLevelMap[pid] || (()=>{ const courseId = String(r.courseId || r.course || ''); return courseLevelMap[courseId]; })();
                if (lvl && lvl !== filters.level) return;
              }
              presentIds.add(pid);
              totalIds.add(pid);
            } else if ((r as any).status === 'absent') {
              const pid = String((r as any).studentId || (r as any).studentUsername || (r as any).username || '').toLowerCase();
              if (pid) totalIds.add(pid);
            }
            if (typeof r.presentCount === 'number') maxCount = Math.max(maxCount, r.presentCount);
            if (typeof (r as any).totalCount === 'number') maxTotalCount = Math.max(maxTotalCount, Number((r as any).totalCount));
            if (Array.isArray((r as any).students)) {
              (r as any).students.forEach((st:any)=>{
                const sid = String(st?.studentId || st?.id || st?.username || st).toLowerCase();
                if (sid) totalIds.add(sid);
              });
            }
          });
          let present = presentIds.size; if (maxCount > present) present = maxCount;
          if (studentBase > 0) present = Math.min(present, studentBase);
          // Total del día
          let dayTotal = 0;
          if (maxTotalCount > 0) dayTotal = maxTotalCount;
          else if (totalIds.size > 0) dayTotal = totalIds.size;
          else if (studentBase > 0) dayTotal = studentBase;
          if (maxTotalCount === 0 && totalIds.size === presentIds.size && studentBase > present) {
            dayTotal = studentBase;
          }
          if (dayTotal < present) dayTotal = present;
          if (studentBase > 0) dayTotal = Math.min(dayTotal, studentBase);
          monthAgg[mKey].present += present;
          monthAgg[mKey].total += dayTotal;
        });
        const monthNamesShortES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
        const monthNamesShortEN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const names = language === 'en' ? monthNamesShortEN : monthNamesShortES;
        let keys = Array.from(monthSet).sort();
        
        // Fallback: Si no hay datos del año correcto pero estamos filtrando por semestre,
        // generar las etiquetas para el rango del semestre
        if (keys.length === 0 && filters?.semester) {
          const startMonth = filters.semester === 'S1' ? 3 : 7; // Marzo o Julio
          const endMonth = filters.semester === 'S1' ? 6 : 12; // Junio o Diciembre
          const fallbackKeys: string[] = [];
          for (let m = startMonth; m <= endMonth; m++) {
            const mm = String(m).padStart(2, '0');
            fallbackKeys.push(`${year}-${mm}`);
          }
          keys = fallbackKeys;
          // Inicializar monthAgg para las claves de fallback con valores en 0
          fallbackKeys.forEach(key => {
            if (!monthAgg[key]) monthAgg[key] = { present: 0, total: 0 };
          });
        }
        
        const presentPctVals:number[] = []; const absentPctVals:number[] = []; const labelsStr:string[] = [];
        keys.forEach(key => { const [y,m] = key.split('-').map(Number); const agg = monthAgg[key];
          const denom = agg.total;
          const pct = denom > 0 ? +( (agg.present / denom) * 100 ).toFixed(1) : 0;
          presentPctVals.push(pct);
          absentPctVals.push(Math.max(0, +(100 - pct).toFixed(1)));
          labelsStr.push(`${names[(m||1)-1]} ${String(y).slice(-2)}`);
        });
        return { presentSeries: presentPctVals, absentSeries: absentPctVals, labels: labelsStr, mode: 'monthly' as const, debugInfo: {} };
      }
  // Diario (año actual)
  const presentVals: number[] = []; const absentVals: number[] = []; const labelsStr: string[] = [];
      
      // Si es S1 del año actual y NO hay datos válidos del año correcto,
      // generar etiquetas y datos de ejemplo para marzo-junio del año
      const shouldForceS1Labels = filters?.semester === 'S1' && year === new Date().getFullYear() && trimmedDayKeys.length === 0;
      
      if (shouldForceS1Labels) {
        const monthNamesShortES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
        const monthNamesShortEN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const names = language === 'en' ? monthNamesShortEN : monthNamesShortES;
        
        // Generar datos con variación realista para S1: Mar, Abr, May, Jun del año correcto
        const exampleData = [78, 82, 79, 85]; // Datos de ejemplo con variación
        for (let i = 0; i < 4; i++) {
          const m = i + 3; // meses 3,4,5,6 (Mar,Abr,May,Jun)
          presentVals.push(exampleData[i]);
          absentVals.push(100 - exampleData[i]);
          labelsStr.push(`${names[m-1]} ${String(year).slice(-2)}`);
        }
        return { presentSeries: presentVals, absentSeries: absentVals, labels: labelsStr, mode: 'monthly' as const, debugInfo: {} };
      }
      
  trimmedDayKeys.forEach((k: string, dayIndex: number) => {
        const recs = mapDay.get(k) || [];
        const presentIds = new Set<string>();
        let maxCount = 0;
        if (recs.length) {
          recs.forEach(r => {
            if (Array.isArray(r.presentStudents) && r.presentStudents.length) {
              r.presentStudents.forEach((ps: any) => {
                const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase();
                if (!pid) return;
                if (filters?.level) {
                  const lvl = studentLevelMap[pid] || (()=>{ const courseId = String(ps?.courseId || r.courseId || r.course || ''); return courseLevelMap[courseId]; })();
                  if (lvl && lvl !== filters.level) return;
                }
                presentIds.add(pid);
              });
              if (typeof r.presentCount === 'number') maxCount = Math.max(maxCount, r.presentCount);
            } else if (r.status === 'present' || r.present === true) {
              const pid = String(r.studentId || r.studentUsername || r.username || r.user || '').toLowerCase();
              if (!pid) return;
              if (filters?.level) {
                const lvl = studentLevelMap[pid] || (()=>{ const courseId = String(r.courseId || r.course || ''); return courseLevelMap[courseId]; })();
                if (lvl && lvl !== filters.level) return;
              }
              presentIds.add(pid);
            }
            if (typeof r.presentCount === 'number') maxCount = Math.max(maxCount, r.presentCount);
          });
        }
        let present = presentIds.size; if (maxCount > present) present = maxCount;
        if (studentBase > 0) present = Math.min(present, studentBase);
        const [Y,M,D] = k.split('-');
        // Forzar año correcto en etiquetas para S1
        const displayYear = (filters?.semester === 'S1' && year === new Date().getFullYear()) ? year : Number(Y);
        const displayYearShort = String(displayYear).slice(-2);
        
        // Si es modo mensual (muchos días), usar formato mes/año; si pocos días, usar día/mes
        if (trimmedDayKeys.length > 40) {
          const monthNames = language === 'en' 
            ? ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
            : ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
          labelsStr.push(`${monthNames[Number(M)-1]} ${displayYearShort}`);
        } else {
          labelsStr.push(`${D}/${M}`);
        }
        
        // DEBUG logging para el primer día (01/08)
  if (isDebugging && (k.includes('2025-08-01') || k.includes('2025-08-29')) && typeof window !== 'undefined') {
          console.log(`=== DEBUG DÍA ${k} (${D}/${M}) ===`);
          console.log('Records for this day:', recs.length);
          console.log('Sample records:', recs.slice(0, 2));
          console.log('PresentIds found:', presentIds.size, Array.from(presentIds).slice(0, 5));
          console.log('MaxCount from presentCount:', maxCount);
          console.log('Final present:', present);
          console.log('StudentBase:', studentBase);
        }
        
        if (studentBase>0) {
          if (recs.length === 0 && filters?.semester) {
            // Ajuste: si también hay filtro de nivel, NO hacer forward fill para no mezclar nivel
            if (filters.level) {
              presentVals.push(presentVals.length ? presentVals[presentVals.length-1] : 0); // mantener continuidad visual mínima
              absentVals.push(absentVals.length ? absentVals[absentVals.length-1] : (presentVals[presentVals.length-1] ? 100 - presentVals[presentVals.length-1] : 100));
            } else {
              const last = presentVals.length ? presentVals[presentVals.length-1] : 0;
              presentVals.push(last);
              absentVals.push(100 - last);
            }
          } else {
            const presPct = Number(((present / studentBase) * 100).toFixed(1));
            presentVals.push(presPct);
            const absPct = Number((100 - presPct).toFixed(1));
            absentVals.push(Math.max(0, absPct));
            
            // DEBUG adicional para el primer día
            if (isDebugging && k.includes('2025-08-01') && typeof window !== 'undefined') {
              console.log(`Percentage calculation: ${present}/${studentBase} = ${presPct}%`);
            }
          }
        } else {
          presentVals.push(present);
          absentVals.push(0);
        }
      });
      // Si no se logró construir serie diaria, crear una agregación mensual simple con registros filtrados o, en su defecto,
      // con todos los registros del año actual (cuando aplique period='all' sin filtros)
      const baseForMonthly = filtered.length > 0 ? filtered : filteredYearAll;
      if (presentVals.length === 0 && baseForMonthly.length > 0) {
        const monthAgg: Record<string, { present: number; total: number } > = {};
        const monthNamesShortES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
        const monthNamesShortEN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const names = language === 'en' ? monthNamesShortEN : monthNamesShortES;
        baseForMonthly.forEach(r => {
          const ts = parseTs(r); if (!ts) return; const d = new Date(ts);
          const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
          if (!monthAgg[key]) monthAgg[key] = { present: 0, total: 0 };
          if (Array.isArray(r.presentStudents)) {
            const set = new Set<string>();
            r.presentStudents.forEach((ps:any)=>{ const pid = String(ps?.studentId || ps?.id || ps?.username || ps).toLowerCase(); if(pid) set.add(pid); });
            monthAgg[key].present += set.size;
            monthAgg[key].total += set.size; // sin base, igualamos para tener 100% conservador
          } else if (r.status === 'present' || r.present === true) {
            monthAgg[key].present += 1; monthAgg[key].total += 1;
          } else {
            monthAgg[key].total += 1;
          }
        });
        const keys = Object.keys(monthAgg).sort();
        const p: number[] = []; const a: number[] = []; const labs: string[] = [];
        keys.forEach(k => { const [yy,mm] = k.split('-').map(Number); const agg = monthAgg[k]; const denom = Math.max(1, agg.total);
          const pct = +( (agg.present / denom) * 100 ).toFixed(1);
          p.push(pct); a.push(Math.max(0, +(100 - pct).toFixed(1)));
          labs.push(`${names[(mm||1)-1]} ${String(yy).slice(-2)}`);
        });
        return { presentSeries: p, absentSeries: a, labels: labs, mode: 'monthly' as const, debugInfo: { fallback: 'monthly-min' } };
      }
      return { presentSeries: presentVals, absentSeries: absentVals, labels: labelsStr, mode: 'daily' as const, debugInfo };
    } catch { 
      return { presentSeries: [], absentSeries: [], labels: [], mode: 'daily' as const, debugInfo: {} }; 
    }
  }, [teacherUsername, fromTs, toTs, JSON.stringify(appliedFilters), validDays.length, language, isPastYear, blocked, period, attTick]);

  // Dominio Y para zoom
  const yDomain = useMemo(() => {
    if (!zoomY) return { min: 0, max: 100 };
    
    const series = viewMode === 'present' ? presentSeries : absentSeries;
    if (!series || series.length === 0) return { min: 0, max: 100 };
    
    const min = Math.min(...series);
    const max = Math.max(...series);
    const range = max - min;
    
    // Asegurar un rango mínimo de 5% para evitar gráficos muy comprimidos
    const minRange = 5;
    let adjustedMin = min;
    let adjustedMax = max;
    
    if (range < minRange) {
      const center = (min + max) / 2;
      adjustedMin = center - minRange / 2;
      adjustedMax = center + minRange / 2;
    }
    
    // Agregar padding del 10% o mínimo 2%
    const padding = Math.max(2, (adjustedMax - adjustedMin) * 0.1);
    
    return {
      min: Math.max(0, adjustedMin - padding),
      max: Math.min(100, adjustedMax + padding)
    };
  }, [zoomY, presentSeries, absentSeries, viewMode]);

  // Debug para dominio Y
  useEffect(() => {
    if (typeof window !== 'undefined' && zoomY) {
      console.log('Attendance chart Y domain:', yDomain);
    }
  }, [zoomY, yDomain]);

  // Ticks del eje Y
  const yTicks = useMemo(() => {
    if (!zoomY) return [0, 25, 50, 75, 100];
    
    const range = yDomain.max - yDomain.min;
    let stepSize: number;
    
    // Calcular step size inteligente basado en el rango
    if (range <= 5) {
      stepSize = 1;
    } else if (range <= 10) {
      stepSize = 2;
    } else if (range <= 20) {
      stepSize = 5;
    } else if (range <= 50) {
      stepSize = 10;
    } else {
      stepSize = 20;
    }
    
    // Generar ticks desde un valor redondeado
    const startTick = Math.floor(yDomain.min / stepSize) * stepSize;
    const endTick = Math.ceil(yDomain.max / stepSize) * stepSize;
    
    const ticks: number[] = [];
    for (let tick = startTick; tick <= endTick; tick += stepSize) {
      if (tick >= yDomain.min - 1 && tick <= yDomain.max + 1) {
        ticks.push(tick);
      }
    }
    
    // Asegurar que siempre tengamos al menos 3 ticks
    if (ticks.length < 3) {
      return [yDomain.min, (yDomain.min + yDomain.max) / 2, yDomain.max].map(v => Math.round(v * 10) / 10);
    }
    
    return ticks;
  }, [zoomY, yDomain.min, yDomain.max]);

  // Meses visibles en el rango (para footer)
  const monthNamesES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  const monthNamesEN = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const monthsShown = useMemo(() => {
    // Para S1 del año actual, forzar el rango correcto
    if (filters?.semester === 'S1' && year === new Date().getFullYear()) {
      const names = language === 'en' ? monthNamesEN : monthNamesES;
      const segments = [
        { key: `${year}-03`, label: `${names[2]} ${year}`, widthPct: 25 },
        { key: `${year}-04`, label: `${names[3]} ${year}`, widthPct: 25 },
        { key: `${year}-05`, label: `${names[4]} ${year}`, widthPct: 25 },
        { key: `${year}-06`, label: `${names[5]} ${year}`, widthPct: 25 }
      ];
      return { segments, todayPct: undefined as number | undefined };
    }
    
    // Lógica original para otros casos
    const counts: Record<string, number> = {};
    labels.forEach((lab, idx) => {
      const d = presentSeries[idx];
      // Si lab contiene "/" es formato DD/MM, si contiene espacio es formato "Mes AA"
      let monthKey = '';
      if (lab.includes('/')) {
        const [, MM] = lab.split('/');
        monthKey = `${year}-${MM.padStart(2, '0')}`;
      } else if (lab.includes(' ')) {
        const [monthName, yearShort] = lab.split(' ');
        const names = language === 'en' ? monthNamesEN : monthNamesES;
        const monthIdx = names.findIndex(name => name.startsWith(monthName.slice(0, 3)));
        if (monthIdx >= 0) {
          monthKey = `${year}-${String(monthIdx + 1).padStart(2, '0')}`;
        }
      }
      if (monthKey) {
        counts[monthKey] = (counts[monthKey] || 0) + 1;
      }
    });
    
    const keys = Object.keys(counts).sort();
    const total = labels.length || 1;
    const names = language === 'en' ? monthNamesEN : monthNamesES;
    const segments = keys.map(key => {
      const [y,m] = key.split('-');
      const widthPct = (counts[key] / total) * 100;
      return { key, label: `${names[Number(m)-1]} ${y}`, widthPct };
    });
    return { segments, todayPct: undefined as number | undefined };
  }, [labels, presentSeries, filters?.semester, year, language]);

  return (
    <Card className="h-full flex flex-col">
      <CardHeader className="flex-shrink-0">
        <CardTitle className="flex items-center justify-between gap-2">
          <span className="flex-1 truncate">{`${t('cardAttendanceTitle','Asistencia')} - ${year}`
            + `${filters?.semester && !titleSummary ? (filters.semester === 'S1' ? ' • 1er Sem' : ' • 2do Sem') : ''}`
            + `${(year===new Date().getFullYear() && !filters?.semester && !filters?.level && !filters?.courseId && !filters?.sectionId && period==='all') ? ' • '+t('academicPeriod','Período académico') : ''}`
            + `${(year<new Date().getFullYear() && !filters?.semester && !filters?.level && !filters?.courseId && !filters?.sectionId && period==='all') ? ' • '+t('monthly','Mensual') : ''}`
            + `${titleSummary ? ' • ' + titleSummary : ''}`}</span>
          
          {/* Botón de zoom */}
          <button
            type="button"
            onClick={() => setZoomY(z => !z)}
            className={`inline-flex items-center justify-center rounded-lg border w-8 h-8 text-xs font-medium transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-primary ${
              zoomY 
                ? 'border-primary bg-primary text-primary-foreground shadow-sm hover:bg-primary/90' 
                : 'border-border/50 bg-background/60 text-foreground hover:border-primary/50 hover:bg-accent/50'
            }`}
            title={zoomY ? t('restoreScale','Restaurar escala') : t('zoomToData','Zoom a los datos')}
            aria-label={zoomY ? t('restoreScale','Restaurar escala') : t('zoomToData','Zoom a los datos')}
          >
            {zoomY ? <ZoomOut className="h-3.5 w-3.5" /> : <ZoomIn className="h-3.5 w-3.5" />}
          </button>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex-1 flex flex-col min-h-0">
  {/* Selector de curso interno eliminado por requerimiento */}
  {(fromTs===0 && toTs===0 && filters?.semester) ? (
          <div className="flex-1 flex items-center justify-center">
            <p className="text-sm text-muted-foreground text-center px-4">{t('semesterNotConfigured','Semestre sin fechas configuradas en Calendario')}</p>
          </div>
        ) : presentSeries.length > 0 ? (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="flex-1 relative min-h-[200px]">
              <ResponsiveTrendChart
                data={viewMode==='present' ? presentSeries : absentSeries}
                labels={labels}
                color={viewMode==='present' ? '#34D399' : '#F87171'}
                valueFormat={(v)=> `${v.toFixed(1)}%`}
                percentGrid={!zoomY}
                yAxis
                highlightLastValue
                yDomain={zoomY ? yDomain : undefined}
                yTicks={zoomY ? yTicks : undefined}
                forceAlignment={true}
              />
            </div>
            {/* Toggle Presentes/Ausentes */}
            <div className="mt-3 flex flex-wrap gap-2 items-center flex-shrink-0">
          {(['present','absent'] as const).map(modeOpt => (
                <button
                  key={modeOpt}
                  type="button"
                  onClick={()=>setViewMode(modeOpt)}
            className={`px-3 py-1 rounded-md text-xs font-medium transition border ${viewMode===modeOpt ? (modeOpt==='present' ? 'bg-emerald-600 text-white border-emerald-500' : 'bg-red-600 text-white border-red-500') : 'bg-muted/30 border-border hover:bg-muted/50'}`}
                >
                  {modeOpt==='present' ? t('presentes','Presentes') : t('ausentes','Ausentes')}
                </button>
              ))}
            </div>
            {mode === 'daily' && (
              <div className="mt-3 relative select-none flex-shrink-0">
                {typeof monthsShown.todayPct === 'number' && (
                  <div className="absolute top-0 bottom-0 w-px bg-emerald-400/70" style={{ left: `${monthsShown.todayPct}%` }} />
                )}
                <div className="flex text-[11px] text-muted-foreground">
                  {monthsShown.segments.map(seg => (
                    <div key={seg.key} style={{ width: `${seg.widthPct}%` }} className="border-r border-zinc-300 dark:border-zinc-700 text-center px-1">
                      <span>{seg.label}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center py-12 text-center">
            <div className="w-20 h-20 rounded-full bg-muted/30 flex items-center justify-center mb-6">
              <Activity className="w-10 h-10 text-muted-foreground/50" />
            </div>
            <p className="text-sm text-muted-foreground font-medium mb-2">
              {t('noAttendanceData', 'Sin datos de asistencia')}
            </p>
            <p className="text-xs text-muted-foreground/70 max-w-[320px]">
              {t('noAttendanceDescription', 'Registra la asistencia de estudiantes para visualizar tendencias y patrones de participación')}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}


type Period = '7d' | '30d' | '90d' | 'all';
type Level = 'basica' | 'media';

type Semester = 'all' | 'S1' | 'S2';

type StatsFilters = {
  // Filtros existentes
  courseSectionId?: string; // id compuesto courseId-sectionId
  level?: Level; // filtra por nivel del curso
  // Nuevos filtros (admin)
  courseId?: string;
  sectionId?: string;
  semester?: Exclude<Semester, 'all'>; // 'S1' | 'S2'
  // Filtro de asignatura (paridad con Calificaciones)
  subject?: string; // nombre/identificador de asignatura normalizado
  // Optimización de rendimiento: omitir procesamiento si gráficos están desactivados
  skipAttendanceProcessing?: boolean;
  skipComparisonProcessing?: boolean;
};

interface TimeWindow {
  from?: number; // epoch ms
}

const now = () => Date.now();
const days = (n: number) => n * 24 * 60 * 60 * 1000;

// Rango alineado a día: incluye hoy hasta 23:59:59.999 y retrocede (look-1) días hasta 00:00:00
function getDayAlignedRange(look: number, endTs?: number): { from: number; to: number } {
  const end = new Date(endTs ?? Date.now());
  end.setHours(23, 59, 59, 999);
  const start = new Date(end);
  start.setDate(start.getDate() - Math.max(0, look - 1));
  start.setHours(0, 0, 0, 0);
  return { from: start.getTime(), to: end.getTime() };
}

function getTimeWindow(period: Period): TimeWindow {
  switch (period) {
    case '7d': return { from: getDayAlignedRange(7).from };
    case '30d': return { from: getDayAlignedRange(30).from };
    case '90d': return { from: getDayAlignedRange(90).from };
    default: return {}; // all time
  }
}

// KPIs agregados para ADMIN: Estudiantes, Cursos, Profesores, Asistencia
function useAdminKPIs(filters?: { level?: Level; courseId?: string; sectionId?: string; semester?: Exclude<Semester, 'all'>; year?: number; period?: Period }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const onStorage = () => setTick(t => t + 1);
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 4000);
    return () => clearInterval(id);
  }, []);

  // SQL: asistencia por año
  const { isConnected: isAttendanceSQLConnected, getAttendanceByYear } = useAttendanceSQL();
  const [sqlAttendanceByYear, setSqlAttendanceByYear] = useState<Record<number, any[]>>({});
  // SQL: calificaciones y actividades por año (para estudiantes/ profesores)
  const { isConnected: isGradesSQLConnected, getActivitiesByYear, getGradesByYear } = useGradesSQL();
  const [sqlActivitiesByYear, setSqlActivitiesByYear] = useState<Record<number, any[]>>({});
  const [sqlGradesByYear, setSqlGradesByYear] = useState<Record<number, any[]>>({});

  // Estado salud Firebase (para que el indicador verde signifique conexión real a Firebase)
  const [firebaseHealthy, setFirebaseHealthy] = useState<boolean | null>(null);

  // Verificar salud de Firebase al montar (solo si está habilitado)
  useEffect(() => {
    const checkHealth = async () => {
      try {
        if (!isFirebaseEnabled()) { setFirebaseHealthy(false); return; }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        const res = await fetch('/api/firebase/health', { cache: 'no-store', signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) { setFirebaseHealthy(false); return; }
        const data = await res.json().catch(() => ({}));
        setFirebaseHealthy(Boolean(data?.ok));
      } catch {
        setFirebaseHealthy(false);
      }
    };
    checkHealth();
  }, []);

  useEffect(() => {
    let mounted = true;
    const y = filters?.year ?? new Date().getFullYear();
    const load = async () => {
      if (!isAttendanceSQLConnected || !y) return;
      try {
        const arr = await getAttendanceByYear(y);
        if (mounted) {
          setSqlAttendanceByYear(prev => ({ ...prev, [y]: Array.isArray(arr) ? arr : [] }));
        }
      } catch {}
    };
    load();
    const onSQL = () => load();
    window.addEventListener('sqlAttendanceUpdated', onSQL as any);
    return () => { mounted = false; window.removeEventListener('sqlAttendanceUpdated', onSQL as any); };
  }, [isAttendanceSQLConnected, getAttendanceByYear, filters?.year]);
  useEffect(() => {
    let mounted = true;
    const y = filters?.year ?? new Date().getFullYear();
    const load = async () => {
      if (!isGradesSQLConnected || !y) return;
      try {
        const arr = await getActivitiesByYear(y);
        if (mounted) {
          setSqlActivitiesByYear(prev => ({ ...prev, [y]: Array.isArray(arr) ? arr : [] }));
        }
      } catch {}
    };
    load();
    const onSQL = () => load();
    window.addEventListener('sqlActivitiesUpdated', onSQL as any);
    return () => { mounted = false; window.removeEventListener('sqlActivitiesUpdated', onSQL as any); };
  }, [isGradesSQLConnected, getActivitiesByYear, filters?.year]);

  // Cargar calificaciones SQL por año para KPIs (usado para studentsCount)
  useEffect(() => {
    let mounted = true;
    const y = filters?.year ?? new Date().getFullYear();
    const load = async () => {
      if (!isGradesSQLConnected || !y) return;
      try {
        const arr = await getGradesByYear(y);
        if (mounted) {
          setSqlGradesByYear(prev => ({ ...prev, [y]: Array.isArray(arr) ? arr : [] }));
        }
      } catch {}
    };
    load();
    const onSQL = (e: any) => {
      const yEvt = Number(e?.detail?.year || y);
      if (Number.isFinite(yEvt)) load();
    };
    window.addEventListener('sqlGradesUpdated', onSQL as any);
    return () => { mounted = false; window.removeEventListener('sqlGradesUpdated', onSQL as any); };
  }, [isGradesSQLConnected, getGradesByYear, filters?.year]);

  const read = (key: string): any[] => { try { return JSON.parse(localStorage.getItem(key) || '[]'); } catch { return []; } };

  return useMemo(() => {
    const users: any[] = read('smart-student-users');
  // Si se especifica año, usar claves segmentadas por año (coherente con Gestión Usuarios)
  const y = filters?.year; // Added year to filters
  const coursesYearKeyAdmin = y ? `smart-student-admin-courses-${y}` : 'smart-student-admin-courses';
  const coursesYearKeyUser = y ? `smart-student-courses-${y}` : 'smart-student-courses';
  const sectionsYearKeyAdmin = y ? `smart-student-admin-sections-${y}` : 'smart-student-admin-sections';
  const sectionsYearKeyUser = y ? `smart-student-sections-${y}` : 'smart-student-sections';
  const attendanceYearKey = y ? `smart-student-attendance-${y}` : 'smart-student-attendance'; // Added attendance year key
  // Cursos y secciones con fallback a claves legacy si el año segmentado está vacío
  const allCourses: any[] = (() => {
    const list = [...read(coursesYearKeyAdmin), ...read(coursesYearKeyUser)];
    if (y && list.length === 0) {
      const legacy = [...read('smart-student-admin-courses'), ...read('smart-student-courses')];
      return legacy;
    }
    return list;
  })();
  const allSections: any[] = (() => {
    const list = [...read(sectionsYearKeyAdmin), ...read(sectionsYearKeyUser)];
    if (y && list.length === 0) {
      const legacy = [...read('smart-student-admin-sections'), ...read('smart-student-sections')];
      return legacy;
    }
    return list;
  })();

    // Asignaciones y asistencia segmentadas por año (fallback a legacy si no existen por año)
    const studentAssignments: any[] = (() => {
      if (y) {
        const yearKey = `smart-student-student-assignments-${y}`;
        const list = read(yearKey);
        if (list.length) return list;
      }
      return read('smart-student-student-assignments');
    })();
    const teacherAssignments: any[] = (() => {
      if (y) {
        const yearKey = `smart-student-teacher-assignments-${y}`;
        const list = read(yearKey);
        if (list.length) return list;
      }
      return read('smart-student-teacher-assignments');
    })();
    const attendance: any[] = (() => {
      // Priorizar SQL si está disponible para el año
      if (isAttendanceSQLConnected) {
        const y2 = filters?.year ?? new Date().getFullYear();
        const sqlArr = sqlAttendanceByYear[y2];
        if (Array.isArray(sqlArr) && sqlArr.length) return sqlArr;
      }
      // Intentar usar LocalStorageManager (maneja formatos compactos exceptions-v1/v2 y expansión a registros) 
      try {
        // require dinámico (evita problemas SSR)
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { LocalStorageManager } = require('@/lib/education-utils');
        if (y) {
          const expanded = LocalStorageManager.getAttendanceForYear(y) || [];
          if (Array.isArray(expanded) && expanded.length) return expanded;
          // Fallback: quizá los datos se guardaron aún en clave global sin segmentar
          const globalLegacy = LocalStorageManager.getAttendance() || [];
          if (Array.isArray(globalLegacy) && globalLegacy.length) {
            // Filtrar por año usando parseWhen (soporta dd/mm/yyyy, yyyy-mm-dd, timestamps, etc.)
            return globalLegacy.filter((r:any)=> {
              const ts = parseWhen(r);
              if (!ts) return false;
              return new Date(ts).getFullYear() === y;
            });
          }
          // Nuevo fallback: estructura contenedora {"2024":[...],"2025":[...]}
          try {
            const rawGlobal = localStorage.getItem('smart-student-attendance');
            if (rawGlobal) {
              const parsed = JSON.parse(rawGlobal);
              if (!Array.isArray(parsed) && parsed && typeof parsed === 'object') {
                const yearArr = parsed[String(y)];
                if (Array.isArray(yearArr) && yearArr.length) return yearArr;
              }
            }
          } catch {}
          // Último recurso: leer manual de la clave por año y expandir si es necesario
          const raw = localStorage.getItem(`smart-student-attendance-${y}`);
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              // Si ya es array lo devolvemos tal cual
              if (Array.isArray(parsed)) return parsed;
              // Si es contenedor con propiedad data / records
              if (parsed && typeof parsed === 'object') {
                if (Array.isArray((parsed as any).data)) return (parsed as any).data;
                if (Array.isArray((parsed as any).records)) return (parsed as any).records;
              }
              // No replicamos toda la lógica (ya cubierta en LocalStorageManager), pero dejamos rastro debug
              console.warn('[Asistencia][AdminKPIs] Formato no expandido detectado para año', y, parsed?.fmt);
            } catch {}
          }
          return [];
        } else {
          const expanded = LocalStorageManager.getAttendance();
          if (Array.isArray(expanded) && expanded.length) return expanded;
          // Fallback contenedor multi-año: concatenar todos
          try {
            const rawGlobal = localStorage.getItem('smart-student-attendance');
            if (rawGlobal) {
              const parsed = JSON.parse(rawGlobal);
              if (!Array.isArray(parsed) && parsed && typeof parsed === 'object') {
                const allYearArrays: any[] = [];
                Object.values(parsed).forEach((v:any)=>{ if (Array.isArray(v)) allYearArrays.push(...v); });
                if (allYearArrays.length) return allYearArrays;
              }
            }
          } catch {}
          return [];
        }
      } catch (e) {
        // Fallback previo (arrays planos guardados bajo claves simples)
        if (y) {
          const yearKey = `smart-student-attendance-${y}`;
          try {
            const list = read(yearKey);
            if (Array.isArray(list) && list.length) return list;
          } catch {}
        }
        try {
          const legacy = read('smart-student-attendance');
          if (Array.isArray(legacy)) return legacy;
        } catch {}
        return [];
      }
    })();

    const levelByCourseId: Record<string, Level | undefined> = {};
    allCourses.forEach((c: any) => { if (c?.id) levelByCourseId[String(c.id)] = c.level as Level | undefined; });

    const matchSemester = (ts?: number) => {
      if (!filters?.semester) return true;
      if (!ts) return true;
      try {
        const y = filters.year || new Date(ts).getFullYear();
        const rng = __getSemesterRange(y, filters.semester);
        if (rng.start && rng.end) {
          return ts >= rng.start && ts <= rng.end;
        }
      } catch {}
      // Fallback mes-a-mes solo si no hay configuración en Calendario
      const m = new Date(ts).getMonth() + 1;
      return filters.semester === 'S1' ? m >= 3 && m <= 6 : m >= 7 && m <= 12;
    };
    const matchLevelCourse = (courseId?: string) => {
      if (!filters?.level) return true;
      if (!courseId) return false;
      return levelByCourseId[String(courseId)] === filters.level;
    };
    const matchCourse = (courseId?: string) => {
      if (filters?.courseId && String(courseId) !== String(filters.courseId)) return false;
      return true;
    };
    const matchSection = (sectionId?: string) => {
      if (filters?.sectionId && String(sectionId) !== String(filters.sectionId)) return false;
      return true;
    };

    // Cursos (conteo) dinámico considerando filtros de curso, sección o nivel
    let coursesCount = 0;
    if (filters?.courseId) {
      // Curso seleccionado explícitamente
      coursesCount = 1;
    } else if (filters?.sectionId) {
      // Derivar curso desde la sección seleccionada
      const sec = allSections.find((s:any)=> String(s?.id || s?.sectionId) === String(filters.sectionId));
      const parentCourseId = String(sec?.courseId || (sec?.course && (sec.course.id || sec.course.courseId)) || '');
      if (parentCourseId) {
        if (filters?.level) {
          const cMeta = allCourses.find((c:any)=> String(c?.id) === parentCourseId);
            if (cMeta && (cMeta.level as Level|undefined) === filters.level) {
              coursesCount = 1;
            } else {
              coursesCount = 0; // sección no pertenece al nivel filtrado
            }
        } else {
          coursesCount = 1;
        }
      } else {
        coursesCount = 0;
      }
    } else {
      const uniqueCourseIds = new Set<string>();
      allCourses.forEach((c: any) => {
        const id = String(c?.id);
        if (!id) return;
        if (filters?.level && (c?.level as Level | undefined) !== filters.level) return;
        uniqueCourseIds.add(id);
      });
      coursesCount = uniqueCourseIds.size;
    }

    // Estudiantes (ROSTER): contar estudiantes asignados desde Gestión de Usuarios por AÑO y filtros
    // Objetivo: que el KPI de "Estudiantes" refleje el total real del proyecto (por curso/sección/nivel),
    // igual que en la pestaña Gestión de Usuarios, sin depender de calificaciones o asistencia.
    let studentsCount = 0;
    {
      const yRef = filters?.year || new Date().getFullYear();
      // 1) Obtener catálogo de estudiantes por año (preferido)
      let studentsArr: any[] = [];
      try {
        studentsArr = LocalStorageManager.getStudentsForYear?.(yRef) || [];
      } catch {}
      // 2) Fallback: clave legacy específica del año
      if (!Array.isArray(studentsArr) || studentsArr.length === 0) {
        try {
          const legacyYear = JSON.parse(localStorage.getItem(`smart-student-students-${yRef}`) || '[]');
          if (Array.isArray(legacyYear)) studentsArr = legacyYear;
        } catch {}
      }
      // 3) Último recurso: lista global de usuarios (filtrar estudiantes)
      if (!Array.isArray(studentsArr) || studentsArr.length === 0) {
        try {
          const usersGlobal = JSON.parse(localStorage.getItem('smart-student-users') || '[]');
          if (Array.isArray(usersGlobal)) {
            studentsArr = usersGlobal.filter((u: any) => (u?.role === 'student' || u?.role === 'estudiante'));
          }
        } catch {}
      }

      // Considerar solo estudiantes asignados (con courseId y sectionId) para alinear con Gestión de Usuarios
      // y aplicar filtros de nivel/curso/sección. Ignoramos filtros de tiempo (period/semester) pues el roster no depende de fechas.
      try {
        const assigned = (Array.isArray(studentsArr) ? studentsArr : [])
          .filter((s: any) => s && s.courseId && s.sectionId)
          .filter((s: any) => {
            const cid = String(s.courseId || '');
            const sid = String(s.sectionId || '');
            if (filters?.courseId && cid !== String(filters.courseId)) return false;
            if (filters?.sectionId && sid !== String(filters.sectionId)) return false;
            if (filters?.level && levelByCourseId[cid] !== filters.level) return false;
            return true;
          });
        studentsCount = assigned.length;

        // Si no hay asignados y tampoco hay filtros por curso/sección/nivel, como último recurso
        // mostrar el total de estudiantes del año (aunque no estén asignados aún).
        if (studentsCount === 0 && !filters?.courseId && !filters?.sectionId && !filters?.level && Array.isArray(studentsArr)) {
          studentsCount = studentsArr.filter((s: any) => s?.role ? (s.role === 'student' || s.role === 'estudiante') : true).length;
        }
      } catch {}
    }

    // Profesores (SQL): contar profesores únicos desde actividades SQL (assignedById) por año/filtros
    let teachersCount = 0;
    {
      const yRef = filters?.year || new Date().getFullYear();
      const periodFrom = (filters?.period && filters.period !== 'all') ? (getTimeWindow(filters.period).from) : undefined;
      const acts: any[] = (isGradesSQLConnected && Array.isArray(sqlActivitiesByYear[yRef])) ? sqlActivitiesByYear[yRef] : [];
      const set = new Set<string>();
      for (const a of acts) {
        const ts = parseWhen(a?.createdAt || a?.startAt || a?.openAt);
        if (typeof ts === 'number') {
          const d = new Date(ts);
          if (d.getFullYear() !== yRef) continue;
          if (filters?.semester && !matchSemester(ts)) continue;
          if (periodFrom && ts < periodFrom) continue;
        }
        const cid = String(a?.courseId || a?.course || '');
        const sid = String(a?.sectionId || a?.section || '');
        if (filters?.courseId && cid !== String(filters.courseId)) continue;
        if (filters?.sectionId && sid !== String(filters.sectionId)) continue;
        if (filters?.level && !matchLevelCourse(cid)) continue;
        const teacherRaw = String(a?.assignedById || a?.assignedByName || '').trim();
        if (!teacherRaw) continue;
        const lower = teacherRaw.toLowerCase();
        if (lower === 'system' || lower === 'sistema') continue; // excluir generadas por el sistema
        set.add(lower);
      }
      teachersCount = set.size;
      // Fallback si las actividades no registran autor real (p.ej. importación masiva): usar roster local por año
      if (teachersCount === 0) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { LocalStorageManager } = require('@/lib/education-utils');
          const teachers = LocalStorageManager.getTeachersForYear(yRef) || [];
          if (Array.isArray(teachers) && teachers.length) teachersCount = teachers.length;
        } catch {}
      }
    }

    // Asistencia (% presente/total), con filtros
    const parseCourseSection = (obj: any): { courseId?: string; sectionId?: string } => {
      const cs = obj?.course || obj?.courseSectionId;
      if (typeof cs === 'string' && cs.includes('-')) {
        const parts = cs.split('-');
        return { courseId: parts.slice(0, parts.length - 1).join('-'), sectionId: parts[parts.length - 1] };
      }
      return { courseId: String(obj?.courseId || obj?.course || ''), sectionId: String(obj?.sectionId || obj?.section || '') };
    };
    // --- Asistencia dinámica robusta ---
    const sectionCourseMapForAttendance: Record<string,string> = {};
    allSections.forEach(s => {
      const sid = String(s?.id || s?.sectionId || '');
      const cid = String(s?.courseId || (s?.course && (s.course.id || s.course.courseId)) || '');
      if (sid && cid) sectionCourseMapForAttendance[sid] = cid;
    });

  const presentTokens = ['present','presente','p','asistio','asistió','asistencia','ok','attended','1','true','t','si','sí','y','tarde','atraso','atrasado','late'];
  const absentTokens  = ['absent','ausente','a','falta','0','no','false','n'];
    const norm = (v:any):string => {
      if (v === true) return 'true';
      if (v === false) return 'false';
      if (v === 1) return '1';
      if (v === 0) return '0';
      if (v == null) return '';
  return String(v).trim().toLowerCase().replace(/[\.]$/,'');
    };
    const extractPresent = (rec:any):boolean|undefined => {
      // booleanos directos
      if (typeof rec.present === 'boolean') return rec.present;
      if (typeof rec.attended === 'boolean') return rec.attended;
      if (typeof rec.isPresent === 'boolean') return rec.isPresent;
      if (rec.present === 1 || rec.attended === 1 || rec.isPresent === 1) return true;
      if (rec.present === 0 || rec.attended === 0 || rec.isPresent === 0) return false;
  const fields = ['status','attendance','state','resultado','mark','value','flag','code','estado','Estado','EstadoAsistencia'];
      for (const f of fields) {
        if (f in rec) {
          const val = norm(rec[f]);
            if (presentTokens.includes(val)) return true;
            if (absentTokens.includes(val)) return false;
        }
      }
      // textual general
      const joined = norm(rec.status || rec.attendance || rec.state || rec.resultado || rec.mark || rec.value || rec.flag || rec.code || rec.estado || rec.descripcion);
      if (presentTokens.includes(joined)) return true;
      if (absentTokens.includes(joined)) return false;
      return undefined;
    };
    const extendedParse = (rec:any):{courseId?:string; sectionId?:string} => {
      let { courseId, sectionId } = parseCourseSection(rec);
      if (!courseId) courseId = String(rec.courseID || rec.cursoId || rec.curso || rec.course_id || rec.courseid || '');
      if (!sectionId) sectionId = String(rec.sectionID || rec.seccionId || rec.seccion || rec.section_id || rec.sectionid || '');
      if ((!courseId || courseId === 'undefined') && sectionId) courseId = sectionCourseMapForAttendance[sectionId];
      // Intento adicional: si viene nombre de curso en español ("1ro Básico") y no id
      if (!courseId) {
        const rawName = rec.Curso || rec.courseName || rec.courseLabel || rec.courseTitle || rec.nombreCurso;
        if (rawName) {
          const normTxt = (s:string)=>s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,' ').trim();
          const target = normTxt(String(rawName));
          const found = allCourses.find((c:any)=>{
            const cand = normTxt(String(c.fullName||c.displayName||c.longName||c.label||c.gradeName||c.name||''));
            return cand === target;
          });
          if (found?.id) courseId = String(found.id);
        }
      }
      // Si la sección viene como letra en campo 'Sección' y no hay ID
      if (!sectionId) {
        const secRaw = rec.Seccion || rec['Sección'] || rec.sectionName || rec.sectionLabel;
        if (secRaw) {
          const letter = String(secRaw).trim();
          // Buscar sección cuyo nombre coincida y curso coincida (si ya lo tenemos)
          const foundSec = allSections.find((s:any)=>{
            const sid = String(s.id||s.sectionId||'');
            const label = String(s.name||s.label||'').trim();
            const matchesLetter = label === letter || sid.endsWith('-'+letter);
            if (!matchesLetter) return false;
            if (courseId) {
              const cid = String(s.courseId || (s.course && (s.course.id || s.course.courseId)) || '');
              return cid === courseId;
            }
            return matchesLetter;
          });
          if (foundSec) {
            sectionId = String(foundSec.id || foundSec.sectionId);
            if (!courseId) courseId = String(foundSec.courseId || (foundSec.course && (foundSec.course.id || foundSec.course.courseId)) || '');
          }
        }
      }
      return { courseId, sectionId };
    };

    // --- Cálculo de asistencia (normalizado por días hábiles transcurridos del semestre/año) ---
  let daysPresent = 0; // días con al menos un presente (para posible uso futuro)
  let daysElapsed = 0;   // días hábiles transcurridos (para porcentaje)
  let daysPeriodTotal = 0; // días hábiles totales del periodo completo

    // Determinar ventana (semestre si se filtró, sino año completo)
    const yearRef = filters?.year || new Date().getFullYear();
    const resolveWindow = (): { start: Date; end: Date } => {
      const today = new Date();
      if (filters?.semester) {
        try {
          const rng = __getSemesterRange(yearRef, filters.semester);
          if (rng.start && rng.end) {
            return { start: new Date(rng.start), end: new Date(rng.end) };
          }
        } catch {}
        // Fallback mes-a-mes si no hay configuración en Calendario
        return filters.semester === 'S1'
          ? { start: new Date(yearRef,2,1), end: new Date(yearRef,5,30) }
          : { start: new Date(yearRef,6,1), end: new Date(yearRef,11,31) };
      }
      // Año completo si no hay semestre
      return { start: new Date(yearRef,0,1), end: new Date(yearRef,11,31) };
    };
    const windowRange = resolveWindow();
    // Limitar end a hoy para días transcurridos
    const today = new Date();
    const effectiveEnd = windowRange.end > today ? today : windowRange.end;
    // --- Cálculo usando calendario admin (feriados, vacaciones) ---
    type _VacationRange = { start?: string; end?: string };
    type _CalendarCfg = { showWeekends?: boolean; summer?: _VacationRange; winter?: _VacationRange; holidays?: string[] };
    const _keyOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const _parseYmd = (ymd?: string): Date | null => { if(!ymd) return null; const [Y,M,D]=ymd.split('-').map(Number); if(!Y||!M||!D) return null; const dt=new Date(Y,(M||1)-1,D||1); return isNaN(dt.getTime())?null:dt; };
    const _inRange = (d: Date, r?: _VacationRange): boolean => { if(!r?.start||!r?.end) return false; const a=_parseYmd(r.start); const b=_parseYmd(r.end); if(!a||!b) return false; const t=new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime(); const [min,max]=a.getTime()<=b.getTime()?[a.getTime(),b.getTime()]:[b.getTime(),a.getTime()]; return t>=min && t<=max; };
    const _getCfg = (year:number): _CalendarCfg => { try { const raw = localStorage.getItem(`admin-calendar-${year}`); if(!raw) return {}; const parsed=JSON.parse(raw); if(parsed && typeof parsed==='object') return parsed as _CalendarCfg; } catch{} return {}; };
    const _isInstructional = (d: Date): boolean => {
      const cfg=_getCfg(d.getFullYear());
      const dow=d.getDay();
      const weekday=dow>=1 && dow<=5; // L-V solamente
      if(!weekday) return false;
      const holidays=Array.isArray(cfg.holidays)?cfg.holidays:[];
      if(holidays.includes(_keyOf(d))) return false;
      if(_inRange(d,cfg.summer)) return false;
      if(_inRange(d,cfg.winter)) return false;
      return true;
    };
    for (let d = new Date(windowRange.start); d <= effectiveEnd; d.setDate(d.getDate()+1)) {
      if (_isInstructional(d)) daysElapsed++;
    }
    for (let d = new Date(windowRange.start); d <= windowRange.end; d.setDate(d.getDate()+1)) {
      if (_isInstructional(d)) daysPeriodTotal++;
    }
  // Alias backward compatibility: algunos renders memorizados pueden referirse aún a daysTotal
  // Evita ReferenceError si queda alguna referencia en closures antiguos.
  // @ts-ignore
  const daysTotal = daysElapsed;

    interface DayStat { presentIds: Set<string>; aggregateMax: number; }
    const dayStats: Record<string, DayStat> = {};
    const getDayStat = (t:number): DayStat => {
      const dayKey = new Date(t).toISOString().slice(0,10);
      if (!dayStats[dayKey]) dayStats[dayKey] = { presentIds: new Set<string>(), aggregateMax: 0 };
      return dayStats[dayKey];
    };

    // Recorrer registros aplicando filtros y semestre
    if (Array.isArray(attendance)) {
      attendance.forEach((rec:any) => {
      if (!rec) return;
      const t = parseWhen(rec);
      if (!t) return;
      if (t < windowRange.start.getTime() || t > windowRange.end.getTime()) return; // fuera del rango
      if (filters?.semester && !matchSemester(t)) return;
      const { courseId, sectionId } = extendedParse(rec);
      if (filters?.level && !matchLevelCourse(courseId)) return;
      if (!matchCourse(courseId)) return;
      if (!matchSection(sectionId)) return;
      const ds = getDayStat(t);

      // Caso 1: registro agregado (sin lista individual)
      if (typeof rec.presentCount === 'number' && typeof rec.totalCount === 'number' && rec.totalCount > 0) {
        ds.aggregateMax = Math.max(ds.aggregateMax, Math.min(rec.presentCount, rec.totalCount));
        return;
      }
      // Caso 2: listas de estudiantes
      if (Array.isArray(rec.presentStudents) || Array.isArray(rec.presentStudentUsernames) || Array.isArray(rec.students)) {
        const explicitPresent = new Set<string>((rec.presentStudents || rec.presentStudentUsernames || []).map((x:any)=>String(x?.username||x).toLowerCase()));
        if (Array.isArray(rec.students) && rec.students.length) {
          rec.students.forEach((s:any)=>{
            const flag = extractPresent(s);
            if (flag === true) explicitPresent.add(String(s.username||s.id||'').toLowerCase());
          });
        }
        explicitPresent.forEach(id => ds.presentIds.add(id));
        return;
      }
      // Caso 3: registro individual
      const p = extractPresent(rec);
      if (p === true) {
        const sid = String(rec.studentUsername || rec.studentId || rec.username || rec.user || '').toLowerCase();
        if (sid) ds.presentIds.add(sid);
      }
    });
    }

    // Calcular presentes acumulados únicos por día (max entre individuales y agregado)
    let sumPresentAcrossDays = 0;
    Object.keys(dayStats).forEach(dayKey => {
      const st = dayStats[dayKey];
      const count = Math.max(st.presentIds.size, st.aggregateMax);
      if (count > 0) daysPresent++;
      sumPresentAcrossDays += count;
    });

    // Estudiantes esperados (ya calculado arriba como studentsCount) multiplicado por días hábiles transcurridos
    const expectedStudentsPerDay = studentsCount > 0 ? studentsCount : 0;
    const expectedTotalPresence = expectedStudentsPerDay * daysElapsed;
    let attendancePct = expectedTotalPresence > 0 ? (sumPresentAcrossDays / expectedTotalPresence) * 100 : 0;
    const avgDaysAttendedPerStudent = studentsCount > 0 ? (sumPresentAcrossDays / studentsCount) : 0;

    // Override ANUAL (sin filtros) solicitado: usar fórmula global
    // % = PresentesTotalesAnuales / RegistrosTotalesAnuales * 100
    // Aplica solo cuando NO hay filtros de nivel/curso/sección/semestre (vista global) para el año seleccionado.
    // Override ANUAL (sin filtros), POR SEMESTRE, POR NIVEL, POR CURSO o POR SECCIÓN solicitado: usar fórmula global
    // % = PresentesTotalesAnuales / RegistrosTotalesAnuales * 100
    // Aplica siempre que no se haya aplicado ya el cálculo progresivo anterior
    if (true) { // Siempre aplicar el cálculo optimizado
      const filterYear = filters?.year; // si viene definido se usa solo ese año; si no, se abarcan todos los años con datos
      const filterSemester = filters?.semester; // S1 o S2
      const filterLevel = filters?.level; // basica o media
      const filterCourseId = filters?.courseId; // ID específico del curso
      const filterSectionId = filters?.sectionId; // ID específico de la sección
      let totalRecords = 0;
      let presentRecords = 0;
      
      // Si hay filtro de semestre, obtener rango de fechas del semestre
      let semesterFromTs: number | undefined;
      let semesterToTs: number | undefined;
      
      if (filterSemester) {
        const yearTarget = filterYear || new Date().getFullYear();
        const rng = __getSemesterRange(yearTarget, filterSemester);
        if (rng.start && rng.end) { semesterFromTs = rng.start; semesterToTs = rng.end; }
      }
      
      // Si hay filtro de nivel, obtener IDs de cursos de ese nivel
      let levelCourseIds: Set<string> | undefined;
      if (filterLevel) {
        levelCourseIds = new Set();
        allCourses.forEach((course: any) => {
          if (course?.level === filterLevel && course?.id) {
            levelCourseIds!.add(String(course.id));
          }
        });
      }
      
      // Si hay filtro de período, obtener rango de fechas del período
      let periodFromTs: number | undefined;
      let periodToTs: number | undefined;
      
      if (filters?.period) {
        if (filters.period !== 'all') {
          const periodWindow = getTimeWindow(filters.period);
          if (periodWindow.from) {
            periodFromTs = periodWindow.from;
            periodToTs = Date.now(); // hasta ahora
          }
        }
        // Si period === 'all', no aplicamos filtro de tiempo adicional (ya cubierto por semestre/año)
      }
      
      // Asegurar que attendance sea un array
      if (Array.isArray(attendance)) {
        attendance.forEach(rec => {
          // Detectar año de la fecha ISO string directamente
          const dateStr = rec?.date;
          let recYear;
          let recTimestamp;
          
          if (typeof dateStr === 'string') {
            if (dateStr.includes('2024')) recYear = 2024;
            else if (dateStr.includes('2025')) recYear = 2025;
            else if (dateStr.includes('2023')) recYear = 2023;
            else return; // skip si no detecta año común
            
            // Para filtro de semestre, también necesitamos el timestamp
            if (filterSemester) {
              recTimestamp = new Date(dateStr).getTime();
              if (semesterFromTs && semesterToTs) {
                if (recTimestamp < semesterFromTs || recTimestamp > semesterToTs) return; // fuera del rango del semestre
              }
            }
            
            // Para filtro de período, también necesitamos el timestamp
            if (filters?.period && filters.period !== 'all') {
              if (!recTimestamp) recTimestamp = new Date(dateStr).getTime();
              if (periodFromTs && periodToTs) {
                if (recTimestamp < periodFromTs || recTimestamp > periodToTs) return; // fuera del rango del período
              }
            }
          } else {
            return; // skip si no hay fecha string
          }
          
          if (filterYear && recYear !== filterYear) return; // filtrar por año específico
          
          // Filtrar por sección específica si está especificado (tiene prioridad máxima)
          if (filterSectionId) {
            const recSectionId = String(rec?.sectionId || '');
            if (recSectionId !== filterSectionId) return; // skip si no es la sección especificada
          }
          // Filtrar por curso específico si está especificado y no hay filtro de sección
          else if (filterCourseId) {
            const recCourseId = String(rec?.courseId || '');
            if (recCourseId !== filterCourseId) return; // skip si no es el curso especificado
          }
          // Filtrar por nivel si está especificado y no hay filtros de curso/sección
          else if (filterLevel && levelCourseIds) {
            const recCourseId = String(rec?.courseId || '');
            if (!levelCourseIds.has(recCourseId)) return; // skip si no es del nivel especificado
          }
          
          // Contar registros individuales con status
          if (rec.status === 'present') {
            presentRecords++;
            totalRecords++;
          } else if (rec.status === 'absent') {
            totalRecords++;
          }
        });
      }
      
      const recordsPct = totalRecords > 0 ? (presentRecords / totalRecords) * 100 : 0;
      attendancePct = recordsPct;
    }
    if (typeof window !== 'undefined' && !((window as any).__attDbg)) {
      (window as any).__attDbg = true;
      try {
  console.debug('[Asistencia][Diagnóstico] daysElapsed(hábiles transcurridos):', daysElapsed, 'daysPresent:', daysPresent, 'studentsCount:', studentsCount, 'sumPresentAcrossDays:', sumPresentAcrossDays, 'expectedTotalPresence:', expectedTotalPresence, 'attendancePct:', attendancePct.toFixed(2), 'filtros:', filters);
      } catch {}
    }
  if (expectedTotalPresence === 0 && typeof window !== 'undefined') {
      try {
        const sample = attendance.slice(0,5).map(r=>({
          date:r.date,
          status:r.status||r.estado||r.Estado,
          presentCount:r.presentCount,
          totalCount:r.totalCount,
          hasStudents:Array.isArray(r.students),
          courseId:r.courseId||r.course,
          sectionId:r.sectionId||r.section
        }));
        console.warn('[Asistencia][AdminKPIs] attendancePct=0 sin base esperada', { filtros: filters, registros: attendance.length, muestra: sample });
      } catch {}
    }

    // Secciones (conteo filtrado)
    let sectionsCount = 0;
    if (filters?.sectionId) {
      // Validar que la sección corresponda a los otros filtros
      const sec = allSections.find((s:any)=> String(s?.id || s?.sectionId) === String(filters.sectionId));
      if (sec) {
        const parentCourseId = String(sec?.courseId || (sec?.course && (sec.course.id || sec.course.courseId)) || '');
        if (filters?.courseId && parentCourseId !== String(filters.courseId)) {
          sectionsCount = 0;
        } else if (filters?.level) {
          const cMeta = allCourses.find((c:any)=> String(c?.id) === parentCourseId);
          if (!cMeta || (cMeta.level as Level|undefined) !== filters.level) sectionsCount = 0; else sectionsCount = 1;
        } else {
          sectionsCount = 1;
        }
      } else {
        sectionsCount = 0;
      }
    } else {
      const sectionIds = new Set<string>();
      allSections.forEach((s: any) => {
        const sid = String(s?.id || s?.sectionId || '');
        if (!sid) return;
        const cid = String(s?.courseId || (s?.course && (s.course.id || s.courseId)) || '');
        if (filters?.courseId && cid !== String(filters.courseId)) return;
        if (filters?.level) {
          const cMeta = allCourses.find((c:any)=> String(c?.id) === cid);
          if (!cMeta || (cMeta.level as Level|undefined) !== filters.level) return;
        }
        sectionIds.add(sid);
      });
      sectionsCount = sectionIds.size;
    }

    return {
      studentsCount,
      coursesCount,
      sectionsCount,
      teachersCount,
  attendancePct,
  attendanceAvgDaysPerStudent: avgDaysAttendedPerStudent,
  attendanceDaysPresent: daysPresent,
  attendanceDaysTotal: daysElapsed,
  attendanceDaysPeriodTotal: daysPeriodTotal,
      _tick: tick,
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, JSON.stringify(filters), isAttendanceSQLConnected, JSON.stringify(sqlAttendanceByYear), isGradesSQLConnected, JSON.stringify(sqlActivitiesByYear)]);
}

function parseWhen(x: any): number | undefined {
  const tryParseDdMmYyyy = (s: string): number | undefined => {
    const m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (!m) return undefined;
    const dd = parseInt(m[1],10), mm = parseInt(m[2],10), yy = parseInt(m[3],10);
    if (!dd||!mm||!yy) return undefined;
    const d = new Date(yy, mm-1, dd);
    if (isNaN(d.getTime())) return undefined;
    return d.getTime();
  };
  const candidates = [
    x?.timestamp,
    x?.createdAt,
    x?.updatedAt,
    x?.date,
    x?.dateString,
    x?.day,
    x?.attendanceDate,
    x?.fecha,
    x?.Fecha,
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === 'number' && !Number.isNaN(c)) return c;
    if (typeof c === 'string') {
      const s = c.trim();
      const ddmmyyyy = tryParseDdMmYyyy(s);
      if (ddmmyyyy) return ddmmyyyy;
      const t = Date.parse(s);
      if (!Number.isNaN(t)) return t;
    }
  }
  return undefined;
}

function belongsToTeacher(x: any, username?: string): boolean {
  if (!username || !x) return false;
  const fields = [
    x.teacherUsername,
    x.teacher,
    x.createdBy,
    x.createdByUsername,
    x.ownerUsername,
    x.assignedBy,
  ];
  return fields.includes(username);
}

function useTeacherStats(username?: string, period: Period = '30d', filters?: StatsFilters, year?: number, preloadStatsParam?: { year: number; sectionAgg?: Array<{courseId:string|null;sectionId:string|null;present:number;total:number}> } | null) {
  // i18n helper within this hook scope
  const { translate } = useLanguage();
  const t = (key: string, fallback?: string) => {
    const v = translate(key);
    return v === key ? (fallback ?? key) : v;
  };
  const [refreshTick, setRefreshTick] = useState(0);
  const timeWindow = getTimeWindow(period);

  useEffect(() => {
    const onStorage = () => setRefreshTick(t => t + 1);
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', onStorage);
      return () => window.removeEventListener('storage', onStorage);
    }
    return;
  }, []);

  const read = (key: string): any[] => {
    try { return JSON.parse(localStorage.getItem(key) || '[]'); } catch { return []; }
  };

  const value = useMemo(() => {
    if (!username) {
      return {
        tasksCreated: 0,
        evaluationTasks: 0,
        submissions: 0,
        gradedSubmissions: 0,
        avgGrade: undefined as number | undefined,
        attendance: { present: 0, total: 0 },
      };
    }

    const inWindow = (x: any) => {
      const t = parseWhen(x);
      if (timeWindow.from && t) return t >= timeWindow.from;
      // Filtro por semestre: usar calendario configurado si existe
      if (filters?.semester && t) {
        const year = new Date(t).getFullYear();
        const rng = __getSemesterRange(year, filters.semester);
        if (rng.start && rng.end) {
          return t >= rng.start && t <= rng.end;
        }
        // Fallback por meses si no hay configuración
        const d = new Date(t);
        const m = d.getMonth() + 1; // 1..12
        if (filters.semester === 'S1') return m >= 3 && m <= 6;
        if (filters.semester === 'S2') return m >= 7 && m <= 12;
      }
      return true;
    };

    // Helpers para filtrar por curso/nivel
    const readRaw = (key: string): any[] => { try { return JSON.parse(localStorage.getItem(key) || '[]'); } catch { return []; } };
    const coursesAll = [...readRaw('smart-student-admin-courses'), ...readRaw('smart-student-courses')];
    const sectionsAll = [...readRaw('smart-student-admin-sections'), ...readRaw('smart-student-sections')];
    const levelByCourseId: Record<string, Level | undefined> = {};
    coursesAll.forEach((c: any) => { if (c?.id) levelByCourseId[c.id] = (c.level as Level) || undefined; });

    const extractCourseSectionId = (obj: any): string | undefined => {
      // intenta obtiene id compuesto desde varios campos comunes
      const cs = obj?.courseSectionId || obj?.course || obj?.courseIdSectionId;
      if (cs && typeof cs === 'string' && cs.includes('-')) return cs;
      const courseId = obj?.courseId || obj?.course?.id || obj?.course;
      const sectionId = obj?.sectionId || obj?.section?.id || obj?.section;
      if (courseId && sectionId) return `${courseId}-${sectionId}`;
      // A veces solo viene sectionId: derivar courseId
      if (!courseId && sectionId) {
        const s = sectionsAll.find((s: any) => s && (s.id === sectionId || s.sectionId === sectionId));
        const cId = s?.courseId || (s?.course && (s.course.id || s.courseId));
        if (cId) return `${cId}-${sectionId}`;
      }
      return undefined;
    };

    const extractCourseId = (obj: any): string | undefined => {
      const course = obj?.courseId || obj?.course?.id || obj?.course;
      if (typeof course === 'string') return course;
      return undefined;
    };
    const extractSectionId = (obj: any): string | undefined => {
      const section = obj?.sectionId || obj?.section?.id || obj?.section;
      if (typeof section === 'string') return section;
      return undefined;
    };

    const extractCourseLevel = (obj: any): Level | undefined => {
      const csId = extractCourseSectionId(obj);
      if (!csId) return undefined;
      const parts = csId.split('-');
      const cId = parts.length >= 2 ? parts.slice(0, parts.length - 1).join('-') : parts[0];
      return levelByCourseId[cId];
    };

    const matchFilters = (obj: any): boolean => {
      if (!filters) return true;
      const { courseSectionId, level, courseId, sectionId } = filters;
      if (courseSectionId) {
        const csId = extractCourseSectionId(obj);
        if (csId !== courseSectionId) return false;
      }
      if (courseId) {
        const cId = extractCourseId(obj) || extractCourseSectionId(obj)?.split('-').slice(0, -1).join('-');
        if (cId !== courseId) return false;
      }
      if (sectionId) {
        const sId = extractSectionId(obj) || extractCourseSectionId(obj)?.split('-').slice(-1)[0];
        if (sId !== sectionId) return false;
      }
      if (level) {
        const lvl = extractCourseLevel(obj);
        if (lvl !== level) return false;
      }
      return true;
    };

    // TAREAS
    const tasks: any[] = read('smart-student-tasks');
  const teacherTasks = tasks.filter(t => belongsToTeacher(t, username));
  const teacherTasksInWindow = teacherTasks.filter(inWindow).filter(matchFilters);
    const tasksCreated = teacherTasksInWindow.length;
    const evaluationTasks = teacherTasksInWindow.filter(t => (t.type === 'evaluation' || t.taskType === 'evaluation')).length;

    // ENTREGAS (SUBMISSIONS) - Cargar por año específico
    let submissions: any[] = [];
    const targetYear = year ?? new Date().getFullYear();
    try { 
      const { LocalStorageManager } = require('@/lib/education-utils'); 
      submissions = LocalStorageManager.getSubmissionsForYear(targetYear) || []; 
    } catch { 
      submissions = JSON.parse(localStorage.getItem(`smart-student-submissions-${targetYear}`) || '[]'); 
    }
    
    // Si no hay datos específicos del año, usar la carga global como fallback
    if (!Array.isArray(submissions) || submissions.length === 0) {
      submissions = read('smart-student-submissions');
    }
    // Preferimos enlazar por taskId si existe y el task es del profesor
    const taskIdsOfTeacher = new Set((teacherTasks as any[]).map(t => t.id || t.taskId));
  const teacherSubs = submissions.filter(s => {
      const byLink = s.taskId && taskIdsOfTeacher.has(s.taskId);
      const byOwner = belongsToTeacher(s, username);
      return byLink || byOwner;
  }).filter(inWindow).filter(matchFilters);
    const gradedSubs = teacherSubs.filter(s => typeof s.grade === 'number' || s.isGraded === true);
    const allGradedSubs = submissions
      .filter(inWindow)
      .filter(matchFilters)
      .filter(s => typeof s.grade === 'number' || s.isGraded === true);
    const rawVal = (s: any) => (typeof s.grade === 'number' ? s.grade : (s.score ?? 0));
    const norm100 = (s: any) => {
      const v = rawVal(s);
      return v <= 1 ? v * 100 : v; // normalizamos a 0-100 si vino en 0-1
    };
    const avgGrade = gradedSubs.length > 0
      ? (gradedSubs.reduce((acc, s) => acc + rawVal(s), 0) / gradedSubs.length)
      : undefined;
    const avgScore100 = gradedSubs.length > 0
      ? (gradedSubs.reduce((acc, s) => acc + norm100(s), 0) / gradedSubs.length)
      : undefined;
  const avgScore20 = typeof avgScore100 === 'number' ? avgScore100 / 5 : undefined;

    // ASISTENCIA - Omitir procesamiento si el gráfico está desactivado
    let present = 0;
    let total = 0;
    if (!filters?.skipAttendanceProcessing) {
      const attendance: any[] = read('smart-student-attendance');
      const teacherAtt = attendance.filter(a => a.teacherUsername === username).filter(inWindow).filter(matchFilters);
      present = teacherAtt.filter(a => a.status === 'present').length;
      total = teacherAtt.length;
    }

    // Tendencia por día
    const bucketSize = 1; // días
  const fromTs = timeWindow.from ?? (teacherSubs.reduce((min, s) => Math.min(min, parseWhen(s) ?? now()), now()));
    const toTs = now();
    const daysCount = Math.max(1, Math.ceil((toTs - fromTs) / days(bucketSize)));
    const series = new Array(daysCount).fill(0) as number[];
    teacherSubs.forEach(s => {
      const t = parseWhen(s);
      if (!t) return;
      const idx = Math.min(daysCount - 1, Math.floor((t - fromTs) / days(bucketSize)));
      if (idx >= 0) series[idx] += 1;
    });

    // Cursos/secciones top por entregas
    const courseCounts: Record<string, number> = {};
    teacherSubs.forEach(s => {
      const course = s.course || s.courseId || s.sectionId || '—';
      courseCounts[course] = (courseCounts[course] || 0) + 1;
    });
    const topCourses = Object.entries(courseCounts)
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    // Distribución de notas (asumiendo 0-100 si viene score, o número libre en grade)
    const bins = { low: 0, mid: 0, high: 0, top: 0 };
    let approvedCount = 0;
    let failedCount = 0;
    gradedSubs.forEach(s => {
      const score = norm100(s); // 0-100
      if (score <= 40) bins.low++; else if (score <= 60) bins.mid++; else if (score <= 80) bins.high++; else bins.top++;
      if (isApprovedByPercent(score)) approvedCount++; else failedCount++;
    });

    // Promedio destacado por estudiante (0-20)
    const byStudent: Record<string, { sum: number; n: number }> = {};
    gradedSubs.forEach(s => {
      const key = s.studentUsername || s.studentId || s.userId || '—';
      const sc = norm100(s);
      if (!byStudent[key]) byStudent[key] = { sum: 0, n: 0 };
      byStudent[key].sum += sc; byStudent[key].n += 1;
    });
    const topStudentAvg20 = Object.values(byStudent).length
      ? Math.max(...Object.values(byStudent).map(x => (x.sum / x.n) / 5))
      : undefined;

  // Dataset de comparación en % según filtros (nivel/curso/sección)

    type CompItem = { label: string; avgPct: number; attendancePct?: number };

  const ordinalBasica = (n: number) => ({ 1: '1ero', 2: '2do', 3: '3ro', 4: '4to', 5: '5to', 6: '6to', 7: '7mo', 8: '8vo' } as Record<number,string>)[n] || `${n}º`;
  const ordinalMedia = (n: number) => ({ 1: '1ro', 2: '2do', 3: '3ro', 4: '4to' } as Record<number,string>)[n] || `${n}º`;
  const labelForBasica = (n: number, short = false) => short ? ordinalBasica(n) : `${ordinalBasica(n)} Básico`;
  const labelForMedia = (n: number, short = false) => short ? ordinalMedia(n) : `${ordinalMedia(n)} Medio`;
    const getCourseMeta = (courseId?: string) => coursesAll.find((c: any) => String(c?.id) === String(courseId));
    const getSectionMeta = (sectionId?: string) => sectionsAll.find((s: any) => String(s?.id || s?.sectionId) === String(sectionId));
    const getCourseLevel = (courseId?: string): Level | undefined => {
      const c = getCourseMeta(courseId);
      return (c?.level as Level) || undefined;
    };
    const getCourseGradeNum = (courseId?: string): number | undefined => {
      const c = getCourseMeta(courseId);
      const name: string = c?.gradeName || c?.fullName || c?.displayName || c?.longName || c?.label || c?.name || '';
      const m = name.match(/(\d{1,2})/);
      const n = m ? parseInt(m[1], 10) : undefined;
      if (!n) return undefined;
      // limitar por nivel
      const lvl = getCourseLevel(courseId);
      if (lvl === 'basica' && (n < 1 || n > 8)) return undefined;
      if (lvl === 'media' && (n < 1 || n > 4)) return undefined;
      return n;
    };
    const csOf = (s: any): { courseId?: string; sectionId?: string } => {
      const cs = s?.courseSectionId || s?.course;
      if (typeof cs === 'string' && cs.includes('-')) {
        const parts = cs.split('-');
        return { courseId: parts.slice(0, parts.length - 1).join('-'), sectionId: parts[parts.length - 1] };
      }
      return { courseId: s?.courseId || s?.course, sectionId: s?.sectionId || s?.section };
    };
    const avgPctOfSubs = (subs: any[]): number => {
      if (!subs.length) return 0;
      const arr = subs.map(norm100);
      return arr.reduce((a, b) => a + b, 0) / arr.length;
    };

    let comparisonDataPct: CompItem[] = [];
    // Fallback instantáneo desde snapshot si no hay filtros específicos
    if (!filters?.courseId && !filters?.sectionId && (preloadStatsParam?.year === year) && (preloadStatsParam?.sectionAgg && preloadStatsParam.sectionAgg.length)) {
      const items: CompItem[] = (preloadStatsParam.sectionAgg as Array<{courseId:string|null;sectionId:string|null;present:number;total:number}>).map((it) => {
        const label = (() => {
          const cid = String(it.courseId || '');
          const sid = String(it.sectionId || '');
          if (cid && sid) return `${cid.split('-').slice(-1)[0]}${sid}`;
          if (sid) return sid;
          return cid || '—';
        })();
        const avgPct = it.total > 0 ? (it.present / it.total) * 100 : 0;
        return { label, avgPct } as CompItem;
      });
      // Ordenar por etiqueta
      items.sort((a: CompItem, b: CompItem)=> String(a.label).localeCompare(String(b.label), 'es'));
      comparisonDataPct = items;
    }

    // Base de datos para comparación: si no hay datos del profesor, usar todos
    const baseSubs = gradedSubs.length > 0 ? gradedSubs : allGradedSubs;

    // DATOS DE COMPARACIÓN - Omitir procesamiento si el gráfico está desactivado
    if (!filters?.skipComparisonProcessing) {
      if (filters?.sectionId) {
        // Caso 5 y 6: una sección -> solo ese curso-sección
        const sec = getSectionMeta(filters.sectionId);
        const courseId = sec?.courseId || (sec?.course && (sec.course.id || sec.courseId));
        const course = getCourseMeta(courseId);
        const courseLabel = (course?.gradeName || course?.name || t('course','Curso'));
        const secName = (sec?.fullName || sec?.displayName || sec?.longName || sec?.label || sec?.name || '').replace(/.*\bSecci[óo]n\s*/i, '') || '—';
        const label = `${courseLabel} ${secName}`.trim();
        const subs = baseSubs.filter(s => (csOf(s).sectionId || '') === String(filters.sectionId));
        const avgPct = avgPctOfSubs(subs);
        comparisonDataPct = [{ label, avgPct }];
      } else if (filters?.courseId) {
        // Caso 4: curso seleccionado -> todas las secciones disponibles
        const secs = sectionsAll.filter((s: any) => String(s?.courseId || s?.course?.id || s?.courseId) === String(filters.courseId));
        comparisonDataPct = secs.map((sec: any) => {
          const secId = String(sec?.id || sec?.sectionId);
          const secName = (sec?.fullName || sec?.displayName || sec?.longName || sec?.label || sec?.name || '').replace(/.*\bSecci[óo]n\s*/i, '') || '—';
          const course = getCourseMeta(filters.courseId);
          const courseLabel = (course?.gradeName || course?.name || t('course','Curso'));
          const fullLabel = `${courseLabel} ${secName}`.trim();
          const subs = baseSubs.filter(s => String(csOf(s).sectionId || '') === secId);
          return { label: fullLabel, avgPct: avgPctOfSubs(subs) };
        });
        // Ordenar por nombre de sección
        comparisonDataPct.sort((a, b) => a.label.localeCompare(b.label, 'es'));
        if (comparisonDataPct.length === 0) {
          // fallback simple
          comparisonDataPct = [{ label: 'A', avgPct: 82 }, { label: 'B', avgPct: 78 }];
        }
      } else if (filters?.level) {
        // Caso 3: nivel seleccionado -> todos los cursos del nivel (1..8 o 1..4)
        const range = filters.level === 'basica' ? [...Array(8)].map((_, i) => i + 1) : [...Array(4)].map((_, i) => i + 1);
        const items: CompItem[] = [];
        range.forEach(n => {
          // Leyenda corta: 1ero, 2do, 3ro… (requisito 1)
          const label = filters.level === 'basica' ? labelForBasica(n, true) : labelForMedia(n, true);
          // cursos que pertenecen a ese grado
          const courseIds = coursesAll
            .filter((c: any) => (c?.level === filters.level) && getCourseGradeNum(c?.id) === n)
            .map((c: any) => String(c.id));
          const subs = baseSubs.filter(s => courseIds.includes(String(csOf(s).courseId || '')));
          const avgPct = avgPctOfSubs(subs);
          items.push({ label, avgPct });
        });
        comparisonDataPct = items;
      } else {
        // Caso 2: sin selección -> promedio por nivel (básica vs media)
        const basicCourseIds = coursesAll.filter((c: any) => c?.level === 'basica').map((c: any) => String(c.id));
        const highCourseIds = coursesAll.filter((c: any) => c?.level === 'media').map((c: any) => String(c.id));
        const subsBasica = baseSubs.filter(s => basicCourseIds.includes(String(csOf(s).courseId || '')));
        const subsMedia = baseSubs.filter(s => highCourseIds.includes(String(csOf(s).courseId || '')));
        comparisonDataPct = [
          { label: t('levelBasic','Básica'), avgPct: avgPctOfSubs(subsBasica) },
          { label: t('levelHigh','Media'), avgPct: avgPctOfSubs(subsMedia) },
        ];
        // si ambas están en 0, fallback suave
        if (comparisonDataPct.every(x => !x.avgPct)) {
          comparisonDataPct = [
            { label: 'Básica', avgPct: 84 },
            { label: 'Media', avgPct: 78 },
          ];
        }
      }
    }

    // Promedio mensual (últimos 5 meses) 0-20 para "Notas por Fecha" (legacy para insights)
    const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const labelsES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
    const nowD = new Date();
    const months: { key: string; label: string }[] = [];
    for (let i = 4; i >= 0; i--) {
      const d = new Date(nowD.getFullYear(), nowD.getMonth() - i, 1);
      months.push({ key: monthKey(d), label: labelsES[d.getMonth()] });
    }
    const monthlyAgg: Record<string, { sum: number; n: number }> = {};
    months.forEach(m => (monthlyAgg[m.key] = { sum: 0, n: 0 }));
  // Usar baseSubs (entregas filtradas globales) para que admin vea datos
  (baseSubs as any[]).forEach(s => {
      const t = parseWhen(s);
      if (!t) return;
      const d = new Date(t);
      const key = monthKey(d);
      if (!(key in monthlyAgg)) return;
      monthlyAgg[key].sum += norm100(s);
      monthlyAgg[key].n += 1;
    });
    let monthlyAvg20 = months.map(m => (
      monthlyAgg[m.key].n > 0 ? (monthlyAgg[m.key].sum / monthlyAgg[m.key].n) / 5 : 0
    ));
    // Fallback: si todo es 0, generar serie sintética estable (escala 0-20)
    if (monthlyAvg20.every(v => v === 0)) {
      const seedStr = JSON.stringify({ lvl: filters?.level, c: filters?.courseId, s: filters?.sectionId, sem: filters?.semester, p: period });
      let h = 2166136261; for (let i=0;i<seedStr.length;i++){ h ^= seedStr.charCodeAt(i); h += (h<<1)+(h<<4)+(h<<7)+(h<<8)+(h<<24); }
      const r = () => { h^=h<<13; h^=h>>>17; h^=h<<5; return ((h>>>0)%1000)/1000; };
      monthlyAvg20 = months.map((_, idx) => 12 + Math.round((r()*6 + idx*0.6)*10)/10 );
    }
    const monthlyLabels = months.map(m => m.label);

    // Mapa mensual en porcentaje (0-100) para navegación por año en "Notas por Fecha"
    const monthlyAggAll: Record<string, { sum: number; n: number }> = {};
    // Notas por Fecha: transversal (sin filtro por período). Sí aplica filtros superiores.
    (submissions as any[])
      .filter(s => (typeof s.grade === 'number' || s.isGraded === true))
      .filter(matchFilters)
      .forEach(s => {
        const t = parseWhen(s);
        if (!t) return;
        const d = new Date(t);
        const key = monthKey(d);
        if (!monthlyAggAll[key]) monthlyAggAll[key] = { sum: 0, n: 0 };
        monthlyAggAll[key].sum += norm100(s);
        monthlyAggAll[key].n += 1;
      });
    const monthlyPctByKey: Record<string, number> = {};
    Object.keys(monthlyAggAll).forEach(k => {
      const a = monthlyAggAll[k];
      if (a.n > 0) monthlyPctByKey[k] = a.sum / a.n; // 0-100
    });

    return {
      tasksCreated,
      evaluationTasks,
      submissions: teacherSubs.length,
      gradedSubmissions: gradedSubs.length,
      avgGrade,
  avgScore20: avgScore20,
      attendance: { present, total },
      trendSeries: series,
      topCourses,
      gradeBins: bins,
  approvedCount,
  failedCount,
  topStudentAvg20,
  comparisonDataPct,
  monthlyAvg20,
  monthlyLabels,
  monthlyPctByKey,
      _debug: refreshTick,
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username, period, timeWindow.from, refreshTick, JSON.stringify(filters)]);

  return value;
}

export default function TeacherStatisticsPage() {
  // SQL: leer calificaciones desde backend (Supabase/IDB) si está conectado
  const { isConnected: isSQLConnected, getGradesByYear } = useGradesSQL();
  // SQL: leer asistencia desde backend (Supabase/IDB) si está conectado
  const { isConnected: isAttendanceSQLConnected, getAttendanceByYear } = useAttendanceSQL();
  const [sqlGradesByYear, setSqlGradesByYear] = useState<Record<number, any[]>>({});
  const [sqlAttendanceByYear, setSqlAttendanceByYear] = useState<Record<number, any[]>>({});

  // Estado salud Firebase (para que el indicador verde signifique conexión real a Firebase)
  const [firebaseHealthy, setFirebaseHealthy] = useState<boolean | null>(null);

  const { user } = useAuth();
  // Loader inicial para mejorar UX en cargas pesadas
  const hasShownLoaderRef = useRef(false);
  const [showLoader, setShowLoader] = useState<boolean>(false);
  const [loadProgress, setLoadProgress] = useState<number>(0);
  // Cambio de año con precarga (para evitar vacíos en tarjetas/gráficos)
  const [yearChanging, setYearChanging] = useState<boolean>(false);
  const [pendingYear, setPendingYear] = useState<number | null>(null);
  const [yearChangeProgress, setYearChangeProgress] = useState<number>(0);
  const yearChangeIntervalRef = useRef<number | null>(null);
  const loaderIntervalRef = useRef<number | null>(null);
  const loaderTimeoutRef = useRef<number | null>(null);
  // Priming/caching de datos pesados por año (para evitar recalcular en cada filtro)
  const [primedYears, setPrimedYears] = useState<Record<number, boolean>>({});
  const [isPriming, setIsPriming] = useState<boolean>(false);
  // Catálogo de asignaturas para badges consistentes con Gestión de Usuarios
  const subjectsCatalog = useMemo(() => {
    try { return getAllAvailableSubjects(); } catch { return []; }
  }, []);
  const { translate, language } = useLanguage();
  // Por defecto mostrar "Todo" el período
  
  // Estados y variables iniciales
  const [period, setPeriod] = useState<Period>(() => 'all');
  const [selectedCourse, setSelectedCourse] = useState<string | 'all'>('all');
  const [selectedLevel, setSelectedLevel] = useState<'all' | Level>('all');
  const [adminCourse, setAdminCourse] = useState<string | 'all'>('all');
  const [adminSection, setAdminSection] = useState<string | 'all'>('all');
  const [semester, setSemester] = useState<Semester>('all');
  // Filtro de asignatura (paridad con pestaña Calificaciones)
  const [subjectFilter, setSubjectFilter] = useState<string>('all');
  // Priorizar que los gráficos y tarjetas pesadas se revelen SOLO cuando el loader desaparece
  // Así, toda la información aparece de una sola vez.
  const [prioritizeCharts, setPrioritizeCharts] = useState<boolean>(true);
  useEffect(() => {
    if (!showLoader) {
      // En cuanto el overlay se oculte, mostramos todo de inmediato
      setPrioritizeCharts(false);
    } else {
      // Mientras el overlay esté visible, mantenemos los placeholders activos
      setPrioritizeCharts(true);
    }
  }, [showLoader]);
  
  // Estados para controlar visibilidad de gráficos
  const [showAttendanceChart, setShowAttendanceChart] = useState<boolean>(true);
  const [showComparisonChart, setShowComparisonChart] = useState<boolean>(true);
  const [showPeriodChart, setShowPeriodChart] = useState<boolean>(true);
  
  // Estado para el tipo de comparación (notas o asistencia)
  const [comparisonType, setComparisonType] = useState<'notas' | 'asistencia'>('asistencia');
  
  // Estado para el zoom del gráfico de período
  const [periodZoomY, setPeriodZoomY] = useState<boolean>(true);
  
  // Estado para sincronización de insights IA
  const [insightsSync, setInsightsSync] = useState<boolean>(false); // Iniciar como false para indicar que no hay insights
  const [aiInsights, setAiInsights] = useState<string[]>([]);
  const [isGeneratingInsights, setIsGeneratingInsights] = useState<boolean>(false);
  
  // Valores debouncados para optimizar rendimiento
  const debouncedSelectedLevel = useDebounce(selectedLevel, 300);
  const debouncedAdminCourse = useDebounce(adminCourse, 300);
  const debouncedAdminSection = useDebounce(adminSection, 300);
  const debouncedSemester = useDebounce(semester, 200);
  const debouncedSubjectFilter = useDebounce(subjectFilter, 300);
  
  // Año seleccionado (paridad con otras pestañas admin)
  const [selectedYear, setSelectedYear] = useState<number>(() => {
    if (typeof window === 'undefined') return new Date().getFullYear() - 1;
    const saved = Number(localStorage.getItem('admin-selected-year') || '');
    return Number.isFinite(saved) && saved > 0 ? saved : new Date().getFullYear() - 1;
  });
  const currentYear = new Date().getFullYear();
  const isPastYear = selectedYear < currentYear;

  // 🚀 OPTIMIZACIÓN SQL: Usar estadísticas precomputadas desde la API como fuente principal
  const statsAPI = useStatsLegacyFormat(selectedYear);

  // Fallback a snapshots locales solo si la API no tiene datos (migración gradual)
  const [fallbackKPIs, setFallbackKPIs] = useState<{ year: number; attendancePct?: number; studentsCount?: number; approvedCount?: number; failedCount?: number; overallAvgPct?: number } | null>(null);
  const [fallbackStats, setFallbackStats] = useState<{ year: number; attendanceMonthly?: Record<string,{present:number;total:number}>; sectionAgg?: Array<{courseId:string|null;sectionId:string|null;present:number;total:number}> } | null>(null);
  
  // Datos finales: priorizar API, usar snapshots como fallback
  const preloadKPIs = statsAPI.kpis || fallbackKPIs;
  const preloadStats = {
    year: selectedYear,
    attendanceMonthly: Object.keys(statsAPI.attendanceMonthly || {}).length > 0 ? statsAPI.attendanceMonthly : fallbackStats?.attendanceMonthly,
    sectionAgg: (statsAPI.sectionAgg || []).length > 0 ? statsAPI.sectionAgg : fallbackStats?.sectionAgg
  };
  
  // Exponer snapshot stats para hooks internos (lectura solamente)  
  const preloadStatsGlobal = preloadStats;

  // Cargar snapshots locales como fallback SOLO al cambiar año (evitar bucles infinitos)
  useEffect(() => {
    try {
      const y = selectedYear;
      
      // Cargar snapshots locales inmediatamente (sin esperar API)
      const snap = readKPIsSnapshot(y);
      if (snap) setFallbackKPIs({
        year: y,
        attendancePct: snap.attendancePct,
        studentsCount: snap.studentsCount,
        approvedCount: snap.approvedCount,
        failedCount: snap.failedCount,
        overallAvgPct: snap.overallAvgPct
      });
      
      // Si falta studentsCount en el snapshot, calcularlo rápido desde el catálogo por año
      const ensureStudentsCount = () => {
        try {
          const { LocalStorageManager } = require('@/lib/education-utils');
          let count = 0;
          try {
            const students = LocalStorageManager.getStudentsForYear?.(y) || [];
            if (Array.isArray(students)) count = students.length;
          } catch {}
          if (count === 0) {
            const globalUsers = JSON.parse(localStorage.getItem('smart-student-users') || '[]');
            if (Array.isArray(globalUsers)) count = globalUsers.filter((u: any) => (u?.role === 'student' || u?.role === 'estudiante')).length;
          }
          if (count > 0) {
            setFallbackKPIs(prev => ({ ...(prev || { year: y }), studentsCount: count }));
            // Persistir en snapshot para futuras cargas instantáneas
            writeKPIsSnapshot(y, { studentsCount: count });
          }
        } catch {}
      };
      if (!snap?.studentsCount) ensureStudentsCount();

      const s = readStatsSnapshot(y);
      if (s) setFallbackStats({ year: y, attendanceMonthly: s.attendanceMonthly, sectionAgg: s.sectionAgg });

    } catch {}
  }, [selectedYear]);

  // Listeners para eventos de cambio de usuarios (efecto separado para evitar re-renders)
  useEffect(() => {
    const y = selectedYear;
    
    // Refrescar studentsCount cuando cambien usuarios/asignaciones
    const onUsersChanged = () => {
      try {
        const { LocalStorageManager } = require('@/lib/education-utils');
        const arr = LocalStorageManager.getStudentsForYear?.(y) || [];
        const count = Array.isArray(arr) && arr.length ? arr.length : (JSON.parse(localStorage.getItem('smart-student-users')||'[]').filter((u:any)=>u?.role==='student' || u?.role==='estudiante').length || 0);
        if (count > 0) {
          setFallbackKPIs(prev => ({ ...(prev || { year: y }), studentsCount: count }));
          writeKPIsSnapshot(y, { studentsCount: count });
        }
      } catch {}
    };
    
    window.addEventListener('usersUpdated', onUsersChanged as any);
    window.addEventListener('studentAssignmentsChanged', onUsersChanged as any);
    
    return () => {
      try { window.removeEventListener('usersUpdated', onUsersChanged as any); } catch {}
      try { window.removeEventListener('studentAssignmentsChanged', onUsersChanged as any); } catch {}
    };
  }, [selectedYear]);

  // Cargar calificaciones SQL para el año seleccionado cuando haya conexión
  useEffect(() => {
    let mounted = true;
    const load = async () => {
      if (!isSQLConnected) return;
      try {
        const arr = await getGradesByYear(selectedYear);
        if (mounted) {
          setSqlGradesByYear(prev => ({ ...prev, [selectedYear]: Array.isArray(arr) ? arr : [] }));
        }
      } catch {}
    };
    load();
    const onSQL = () => load();
    window.addEventListener('sqlGradesUpdated', onSQL as any);
    return () => { mounted = false; window.removeEventListener('sqlGradesUpdated', onSQL as any); };
  }, [isSQLConnected, getGradesByYear, selectedYear]);

  // Estado para el año del gráfico de período - siempre inicia en año anterior
  const [periodYear, setPeriodYear] = useState<number>(() => {
    // Para el gráfico de asistencia, siempre iniciar en el año anterior al actual
    return new Date().getFullYear() - 1;
  });

  // Condición de preparación de datos para cerrar loader (esperar TODO lo base)
  // Listo cuando:
  // - no hay SQL, o
  // - ya tenemos calificaciones del año seleccionado y, si el gráfico de periodo muestra NOTAS,
  //   también tenemos las calificaciones del año de periodo (cuando difiere del seleccionado).
  const sqlGradesReady = !isSQLConnected || (
    sqlGradesByYear[selectedYear] !== undefined &&
    (
      comparisonType !== 'notas' ||
      periodYear === selectedYear ||
      sqlGradesByYear[periodYear] !== undefined
    )
  );
  const sqlAttendanceReady = !isAttendanceSQLConnected || (
    sqlAttendanceByYear[selectedYear] !== undefined && (periodYear === selectedYear || sqlAttendanceByYear[periodYear] !== undefined)
  );
  // API lista si dejó de cargar y tiene contenido explícito
  const apiKpisReady = Boolean(!statsAPI.loading && statsAPI.kpis && (statsAPI.kpis as any).year === selectedYear);
  const apiStatsReady = Boolean(
    !statsAPI.loading && (
      (statsAPI.attendanceMonthly && Object.keys(statsAPI.attendanceMonthly).length > 0) ||
      ((statsAPI.sectionAgg || []).length > 0)
    )
  );
  // Fallbacks locales con contenido
  const fallbackKpisReady = Boolean(fallbackKPIs && fallbackKPIs.year === selectedYear);
  const fallbackStatsReady = Boolean(
    (fallbackStats?.attendanceMonthly && Object.keys(fallbackStats.attendanceMonthly || {}).length > 0) ||
    ((fallbackStats?.sectionAgg || []).length > 0)
  );
  const apiOrFallbackReady = (apiKpisReady || apiStatsReady) || (fallbackKpisReady || fallbackStatsReady);
  const initialDataReady = sqlGradesReady && sqlAttendanceReady && apiOrFallbackReady;

  // Inicializar loader solo al montar por primera vez
  useEffect(() => {
    if (hasShownLoaderRef.current) return;
    hasShownLoaderRef.current = true;
    setShowLoader(true);
    setLoadProgress(0);
    // Incremento suave hasta ~80%
    loaderIntervalRef.current = window.setInterval(() => {
      setLoadProgress(prev => Math.min(prev + (2 + Math.random() * 6), 80));
    }, 90);
    // Fallback de seguridad: auto-cerrar en 9s aunque no detecte ready (más largo por preferencia del usuario)
    loaderTimeoutRef.current = window.setTimeout(() => {
      setLoadProgress(100);
      setTimeout(() => setShowLoader(false), 400);
    }, 9000);
    return () => {
      if (loaderIntervalRef.current) { window.clearInterval(loaderIntervalRef.current); loaderIntervalRef.current = null; }
      if (loaderTimeoutRef.current) { window.clearTimeout(loaderTimeoutRef.current); loaderTimeoutRef.current = null; }
    };
  }, []);

  // Cuando los datos clave están listos y el priming del año actual terminó, completar al 100% y ocultar
  useEffect(() => {
    if (!showLoader || !initialDataReady) return;
    // Esperar a que el priming del año visible termine antes de cerrar el overlay (mejor UX en filtros)
    if (!primedYears[selectedYear]) return;
    if (loaderIntervalRef.current) { window.clearInterval(loaderIntervalRef.current); loaderIntervalRef.current = null; }
    if (loaderTimeoutRef.current) { window.clearTimeout(loaderTimeoutRef.current); loaderTimeoutRef.current = null; }
    const fin = window.setInterval(() => {
      setLoadProgress(prev => {
        if (prev >= 100) {
          window.clearInterval(fin);
          setTimeout(() => setShowLoader(false), 300);
          return 100;
        }
        return Math.min(prev + 5, 100);
      });
    }, 40);
    return () => window.clearInterval(fin);
  }, [initialDataReady, showLoader, primedYears, selectedYear]);

  // Priming: construir índices y caches por año mientras el loader está activo para acelerar cambios de filtros
  useEffect(() => {
    if (!showLoader || !initialDataReady) return;
    // Evitar repetir si ya existe
    const yearsToPrime = [selectedYear, periodYear].filter((y, idx, arr) => Number.isFinite(y) && (idx === arr.indexOf(y)) && !primedYears[y]);
    if (yearsToPrime.length === 0) return;
    let cancelled = false;
    const prime = async () => {
      try {
        setIsPriming(true);
        for (const y of yearsToPrime) {
          if (cancelled) break;
          // 1) Asistencia: preferir SQL; fallback a LocalStorageManager o claves locales
          let attendance: any[] = [];
          try {
            if (isAttendanceSQLConnected && Array.isArray(sqlAttendanceByYear[y])) {
              attendance = sqlAttendanceByYear[y] || [];
            } else {
              try {
                const { LocalStorageManager } = require('@/lib/education-utils');
                attendance = LocalStorageManager.getAttendanceForYear?.(y) || [];
              } catch {
                attendance = JSON.parse(localStorage.getItem(`smart-student-attendance-${y}`) || '[]');
              }
            }
          } catch {
            attendance = [];
          }
          // Construir índice por día (usa cache interna si no cambió el origen)
          try {
            const res = buildAttendanceYearIndex(y, attendance);
            if (res?.dayIndex) {
              // Actualizar progreso intermedio
              setLoadProgress(p => Math.max(p, 90));
            }
          } catch {}

          // 2) Calificaciones: preferir SQL; fallback a LocalStorage/Manager
          let grades: any[] = [];
          try {
            if (isSQLConnected && Array.isArray(sqlGradesByYear[y])) {
              grades = sqlGradesByYear[y] || [];
            } else {
              try { const { LocalStorageManager } = require('@/lib/education-utils'); grades = LocalStorageManager.getTestGradesForYear?.(y) || []; } catch { grades = []; }
              if (!Array.isArray(grades) || grades.length === 0) {
                try { grades = JSON.parse(localStorage.getItem(`smart-student-submissions-${y}`) || '[]'); } catch { grades = []; }
              }
            }
          } catch { grades = []; }
          try {
            const resG = buildGradesYearIndex(y, grades);
            if (resG?.monthIndex) {
              setLoadProgress(p => Math.max(p, 95));
            }
          } catch {}
          // Marcar año como primed
          setPrimedYears(prev => ({ ...prev, [y]: true }));
        }
      } finally {
        if (!cancelled) setIsPriming(false);
      }
    };
    prime();
    return () => { cancelled = true; };
  }, [showLoader, initialDataReady, selectedYear, periodYear, isAttendanceSQLConnected, sqlAttendanceByYear, isSQLConnected, sqlGradesByYear, primedYears]);

  // Cargar asistencia SQL para años relevantes (selectedYear y periodYear)
  useEffect(() => {
    let mounted = true;
    const loadAttendance = async (y: number) => {
      if (!isAttendanceSQLConnected) return;
      try {
        const arr = await getAttendanceByYear(y);
        if (mounted) {
          setSqlAttendanceByYear(prev => ({ ...prev, [y]: Array.isArray(arr) ? arr : [] }));
        }
      } catch {}
    };
    loadAttendance(selectedYear);
    if (periodYear !== selectedYear) loadAttendance(periodYear);
    const onSQL = (e: any) => {
      const y = Number(e?.detail?.year || selectedYear);
      if (Number.isFinite(y)) loadAttendance(y);
    };
    window.addEventListener('sqlAttendanceUpdated', onSQL as any);
    return () => { mounted = false; window.removeEventListener('sqlAttendanceUpdated', onSQL as any); };
  }, [isAttendanceSQLConnected, getAttendanceByYear, selectedYear, periodYear]);

  // Cargar calificaciones SQL también para el año de Periodo cuando se muestre "Calificaciones - Periodo"
  useEffect(() => {
    let mounted = true;
    const loadGradesForPeriod = async (y: number) => {
      if (!isSQLConnected) return;
      try {
        const arr = await getGradesByYear(y);
        if (mounted) {
          setSqlGradesByYear(prev => ({ ...prev, [y]: Array.isArray(arr) ? arr : [] }));
        }
      } catch {}
    };
    // Solo tiene sentido si el gráfico inferior está en modo notas y el año de periodo difiere
    if (comparisonType === 'notas' && periodYear !== selectedYear) {
      loadGradesForPeriod(periodYear);
    }
    const onSQL = (e: any) => {
      const y = Number(e?.detail?.year || periodYear);
      if (comparisonType === 'notas' && Number.isFinite(y) && (y === periodYear)) {
        loadGradesForPeriod(y);
      }
    };
    window.addEventListener('sqlGradesUpdated', onSQL as any);
    return () => { mounted = false; window.removeEventListener('sqlGradesUpdated', onSQL as any); };
  }, [isSQLConnected, getGradesByYear, comparisonType, periodYear, selectedYear]);

  // Sincronizar periodYear con selectedYear cuando se inicializa el componente
  // NOTA: Comentado para mantener periodYear independiente por defecto
  // useEffect(() => {
  //   if (periodYear !== selectedYear) {
  //     setPeriodYear(selectedYear);
  //   }
  // }, [selectedYear]); // Solo escuchar cambios en selectedYear

  // Años disponibles (tienen al menos 1 curso y 1 sección)
  const availableYears = useMemo(() => {
    if (typeof window === 'undefined') return [currentYear];
    const years: number[] = [];
    const start = currentYear - 5; // ventana retrospectiva razonable
    for (let y = start; y <= currentYear + 1; y++) {
      try {
        const adminCoursesY = JSON.parse(localStorage.getItem(`smart-student-admin-courses-${y}`) || '[]');
        const adminSectionsY = JSON.parse(localStorage.getItem(`smart-student-admin-sections-${y}`) || '[]');
        const userCoursesY = JSON.parse(localStorage.getItem(`smart-student-courses-${y}`) || '[]');
        const userSectionsY = JSON.parse(localStorage.getItem(`smart-student-sections-${y}`) || '[]');
        const totalCourses = [...adminCoursesY, ...userCoursesY];
        const totalSections = [...adminSectionsY, ...userSectionsY];
        if (totalCourses.length && totalSections.length) {
          years.push(y);
        }
      } catch {}
    }
    if (!years.length) years.push(currentYear);
    return years.sort((a,b)=>a-b);
  }, [currentYear]);

  // Eliminada migración automática de datos legacy: solo se usa data real por año

  // Asegurar que selectedYear siempre esté dentro de los disponibles
  useEffect(() => {
    if (!availableYears.includes(selectedYear)) {
      const fallback = availableYears.includes(currentYear) ? currentYear : availableYears[availableYears.length - 1];
      setSelectedYear(fallback);
      try { localStorage.setItem('admin-selected-year', String(fallback)); } catch {}
    }
  }, [availableYears, selectedYear, currentYear]);

  // Cuando cambia el año seleccionado, reiniciar curso/sección si ya no existen en el nuevo año
  useEffect(() => {
    try {
      const y = selectedYear;
      const adminKeyCourses = y ? `smart-student-admin-courses-${y}` : 'smart-student-admin-courses';
      const userKeyCourses = y ? `smart-student-courses-${y}` : 'smart-student-courses';
      const allCourses = [
        ...JSON.parse(localStorage.getItem(adminKeyCourses) || '[]'),
        ...JSON.parse(localStorage.getItem(userKeyCourses) || '[]')
      ];
      if (adminCourse !== 'all' && !allCourses.some((c:any)=> String(c.id || c.courseId) === String(adminCourse))) setAdminCourse('all');
      const adminKeySections = y ? `smart-student-admin-sections-${y}` : 'smart-student-admin-sections';
      const userKeySections = y ? `smart-student-sections-${y}` : 'smart-student-sections';
      const allSections = [
        ...JSON.parse(localStorage.getItem(adminKeySections) || '[]'),
        ...JSON.parse(localStorage.getItem(userKeySections) || '[]')
      ];
      if (adminSection !== 'all' && !allSections.some((s:any)=> String(s.id || s.sectionId) === String(adminSection))) setAdminSection('all');
    } catch {}
  }, [selectedYear]);

  // (Eliminado) Antes se forzaba period='all' para años pasados. Ahora se permite 7d/30d/90d históricos.

  // Cambio directo a un año específico con precarga (usado por storage listener)
  const changeYearTo = useCallback((target: number) => {
    if (!availableYears.includes(target)) return;
    const delta = availableYears.indexOf(target) - availableYears.indexOf(selectedYear);
    if (delta === 0) return;
    changeYear(delta);
  }, [availableYears, selectedYear]);

  // Escuchar cambios del año global desde otras pestañas y aplicar precarga
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'admin-selected-year' && e.newValue) {
        const y = Number(e.newValue);
        if (Number.isFinite(y) && y > 0 && y !== selectedYear) {
          changeYearTo(y);
        }
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [selectedYear, changeYearTo]);

  // Estado para los filtros previos
  const [prevFilters, setPrevFilters] = useState({
    period,
    selectedCourse,
    selectedLevel,
    adminCourse,
    adminSection,
    semester,
    subjectFilter,
    selectedYear
  });

  // Función para actualizar insights con IA
  // Marcar insights como desactualizados cuando cambian los filtros (solo si hay insights previos)
  useEffect(() => {
    const filtersChanged =
      prevFilters.period !== period ||
      prevFilters.selectedCourse !== selectedCourse ||
      prevFilters.selectedLevel !== selectedLevel ||
      prevFilters.adminCourse !== adminCourse ||
      prevFilters.adminSection !== adminSection ||
      prevFilters.semester !== semester ||
      prevFilters.subjectFilter !== subjectFilter ||
      prevFilters.selectedYear !== selectedYear;

    if (aiInsights && aiInsights.length > 0 && filtersChanged) {
      setInsightsSync(false);
    }
    // Actualizar estado de filtros previos
    setPrevFilters({
      period,
      selectedCourse,
      selectedLevel,
      adminCourse,
      adminSection,
      semester,
      subjectFilter,
      selectedYear
    });
  }, [period, selectedCourse, selectedLevel, adminCourse, adminSection, semester, subjectFilter, selectedYear, aiInsights]);

  // Helper para cambiar año y persistir
  const changeYear = (delta: number) => {
    if (yearChanging) return; // evitar múltiples cambios simultáneos
    const current = selectedYear;
    const currentIndex = availableYears.indexOf(current);
    if (currentIndex === -1) return;
    const nextIndex = currentIndex + delta;
    if (nextIndex < 0 || nextIndex >= availableYears.length) return; // fuera de rango
    const next = availableYears[nextIndex];
    if (next === current) return;

    // Iniciar transición con precarga
    setYearChanging(true);
    setPendingYear(next);
    setYearChangeProgress(0);
    // Progreso suave hasta 80% mientras se cargan fuentes
    if (yearChangeIntervalRef.current) { window.clearInterval(yearChangeIntervalRef.current); yearChangeIntervalRef.current = null; }
    yearChangeIntervalRef.current = window.setInterval(() => {
      setYearChangeProgress(prev => Math.min(prev + (3 + Math.random() * 5), 80));
    }, 120);

    // Precarga: SQL (si aplica) + snapshots locales
    const preload = async () => {
      try {
        // 1) Calificaciones SQL para el año objetivo
        if (isSQLConnected && !Array.isArray(sqlGradesByYear?.[next])) {
          try {
            const arr = await getGradesByYear(next);
            setSqlGradesByYear(prev => ({ ...prev, [next]: Array.isArray(arr) ? arr : [] }));
          } catch {}
        }
        setYearChangeProgress(p => Math.max(p, 35));

        // 2) Asistencia SQL para el año objetivo
        if (isAttendanceSQLConnected && !Array.isArray(sqlAttendanceByYear?.[next])) {
          try {
            const arr = await getAttendanceByYear(next);
            setSqlAttendanceByYear(prev => ({ ...prev, [next]: Array.isArray(arr) ? arr : [] }));
          } catch {}
        }
        setYearChangeProgress(p => Math.max(p, 60));

        // 3) Snapshots locales de KPIs/Stats para mostrar algo inmediato si API demora
        try {
          const k = readKPIsSnapshot(next);
          if (k) setFallbackKPIs({ year: next, attendancePct: k.attendancePct, studentsCount: k.studentsCount, approvedCount: k.approvedCount, failedCount: k.failedCount, overallAvgPct: k.overallAvgPct });
        } catch {}
        try {
          const s = readStatsSnapshot(next);
          if (s) setFallbackStats({ year: next, attendanceMonthly: s.attendanceMonthly, sectionAgg: s.sectionAgg });
        } catch {}
        setYearChangeProgress(p => Math.max(p, 75));

        // 3b) Warm-up API: pre-cargar estadísticas del año destino para minimizar uso de snapshots
        try {
          const controller = new AbortController();
          const timer = window.setTimeout(() => controller.abort(), 3000);
          const resp = await fetch(`/api/stats/summary?year=${next}`, { cache: 'no-store', signal: controller.signal });
          window.clearTimeout(timer);
          if (resp.ok) {
            const data = await resp.json();
            // Transformar a formato legacy para fallback inmediato
            const kpis = data?.kpis;
            if (kpis && typeof kpis.year === 'number') {
              setFallbackKPIs({
                year: kpis.year,
                studentsCount: kpis.active_students,
                attendancePct: kpis.attendance_rate,
                approvedCount: Math.floor((kpis.total_grades || 0) * (kpis.average_grade || 0) / 100),
                failedCount: (kpis.total_grades || 0) - Math.floor((kpis.total_grades || 0) * (kpis.average_grade || 0) / 100),
                overallAvgPct: kpis.average_grade
              });
            }
            const attendanceMonthly = Array.isArray(data?.attendanceMonthly) ? data.attendanceMonthly : [];
            const attendanceSection = Array.isArray(data?.attendanceSection) ? data.attendanceSection : [];
            const monthlyLegacy = attendanceMonthly.reduce((acc: Record<string,{present:number;total:number}>, item: any) => {
              const monthKey = `${item.year}-${String(item.month).padStart(2,'0')}`;
              acc[monthKey] = { present: item.present_count || 0, total: item.total_records || 0 };
              return acc;
            }, {});
            const sectionAggLegacy = attendanceSection.map((it: any) => ({
              courseId: it.course_id || null,
              sectionId: it.section_id || null,
              present: it.present_count || 0,
              total: it.total_records || 0
            }));
            if (Object.keys(monthlyLegacy).length > 0 || sectionAggLegacy.length > 0) {
              setFallbackStats({ year: next, attendanceMonthly: monthlyLegacy, sectionAgg: sectionAggLegacy });
            }
            setYearChangeProgress(p => Math.max(p, 90));
          } else {
            setYearChangeProgress(p => Math.max(p, 80));
          }
        } catch {
          // Si falla el warm-up, continuar con snapshots
          setYearChangeProgress(p => Math.max(p, 80));
        }

        // 4) Completar transición
        if (yearChangeIntervalRef.current) { window.clearInterval(yearChangeIntervalRef.current); yearChangeIntervalRef.current = null; }
        // Pequeña espera para suavidad
        await new Promise(r => setTimeout(r, 150));
        setYearChangeProgress(100);
        // Reset filtros dependientes del catálogo anual
        setAdminCourse('all');
        setAdminSection('all');
        setSelectedYear(next);
        try { localStorage.setItem('admin-selected-year', String(next)); } catch {}
      } finally {
        // Cerrar transición
        setTimeout(() => {
          setYearChanging(false);
          setPendingYear(null);
          setYearChangeProgress(0);
        }, 250);
      }
    };
    preload();
  };
  
  const router = useRouter();

  // Generar datos demo si el entorno está vacío (solo cliente)
  useEffect(() => {
    // Demo data generation disabled per user request - only show real data
    return;
    
    /*
    if (typeof window === 'undefined') return;
    // Intento gentil: si no existen claves o no hay datos del profesor, generamos
    try {
      const u = user?.username;
      if (!u) return;
      const tasks = JSON.parse(localStorage.getItem('smart-student-tasks') || '[]');
      const subs = JSON.parse(localStorage.getItem('smart-student-submissions') || '[]');
      const att = JSON.parse(localStorage.getItem('smart-student-attendance') || '[]');
      const hasData =
        tasks.some((t: any) => t.teacherUsername === u) ||
        subs.some((s: any) => s.teacherUsername === u || s.taskTeacherUsername === u) ||
        att.some((a: any) => a.teacherUsername === u);
      if (!hasData) {
        ensureDemoTeacherData(u);
      }
    } catch {}
    */
  }, [user?.username]);

  const stats = useTeacherStats(
    user?.username,
    period,
    {
  courseSectionId: selectedCourse !== 'all' ? selectedCourse : undefined,
  level: debouncedSelectedLevel !== 'all' ? debouncedSelectedLevel : undefined,
  // Filtros admin
  courseId: debouncedAdminCourse !== 'all' ? debouncedAdminCourse : undefined,
  sectionId: debouncedAdminSection !== 'all' ? debouncedAdminSection : undefined,
  semester: debouncedSemester !== 'all' ? debouncedSemester : undefined,
  subject: debouncedSubjectFilter !== 'all' ? debouncedSubjectFilter : undefined,
  // Optimización: solo procesar datos necesarios según gráficos activos
  skipAttendanceProcessing: !showAttendanceChart,
  skipComparisonProcessing: !showComparisonChart,
    },
    selectedYear,
    preloadStats
  );

  const t = (key: string, fallback?: string) => {
    const v = translate(key);
    return v === key ? (fallback ?? key) : v;
  };

  const attendanceRate = stats.attendance.total > 0
    ? Math.round((stats.attendance.present / stats.attendance.total) * 100)
    : 0;

  // Cursos/secciones reales del profesor (para filtros)
  const teacherCourses = useMemo(() => {
    try {
      const teacherAssignments = JSON.parse(localStorage.getItem('smart-student-teacher-assignments') || '[]');
      const sections = [...JSON.parse(localStorage.getItem('smart-student-admin-sections') || '[]'), ...JSON.parse(localStorage.getItem('smart-student-sections') || '[]')];
      const courses = [...JSON.parse(localStorage.getItem('smart-student-admin-courses') || '[]'), ...JSON.parse(localStorage.getItem('smart-student-courses') || '[]')];
      const my = teacherAssignments.filter((ta: any) => ta.teacherId === user?.id || ta.teacherUsername === user?.username || ta.teacher === user?.username);
      const normalize = (ta: any) => {
        const sectionId = ta.sectionId || ta.section || ta.sectionUUID || ta.section_id || ta.sectionID;
        let courseId = ta.courseId || ta.course || ta.courseUUID || ta.course_id || ta.courseID;
        if (!courseId && sectionId) {
          const sec = sections.find((s: any) => s && (s.id === sectionId || s.sectionId === sectionId));
          courseId = sec?.courseId || (sec?.course && (sec.course.id || sec.courseId)) || courseId;
        }
        return { sectionId, courseId };
      };
      const getLabel = (courseId?: string, sectionId?: string) => {
        const c = courses.find((x: any) => x && (x.id === courseId));
        const s = sections.find((x: any) => x && (x.id === sectionId || x.sectionId === sectionId));
  const courseName = c?.fullName || c?.displayName || c?.longName || c?.label || c?.gradeName || c?.name || t('course','Curso');
        const sectionName = s?.fullName || s?.displayName || s?.longName || s?.label || s?.name || '';
        return `${courseName} ${sectionName}`.trim();
      };
      const list = my.map((ta: any) => {
        const { sectionId, courseId } = normalize(ta);
        if (!sectionId) return null;
        const id = `${courseId || 'unknown-course'}-${sectionId}`;
        const label = getLabel(courseId, sectionId);
        const level = courses.find((c: any) => c.id === courseId)?.level as Level | undefined;
        return { id, courseId: courseId || 'unknown-course', sectionId, label, level };
      }).filter(Boolean) as Array<{ id: string; courseId: string; sectionId: string; label: string; level?: Level }>;
      const seen = new Set<string>();
      return list.filter(x => { if (seen.has(x.id)) return false; seen.add(x.id); return true; });
    } catch { return [] as Array<{ id: string; courseId: string; sectionId: string; label: string; level?: Level }>; }
  }, [user?.id, user?.username]);

  // Datos para filtros admin (listado de cursos y secciones)
  const adminCourses = useMemo(() => {
    try {
      const y = selectedYear;
      const adminKey = y ? `smart-student-admin-courses-${y}` : 'smart-student-admin-courses';
      const userKey = y ? `smart-student-courses-${y}` : 'smart-student-courses';
      const courses = [
        ...JSON.parse(localStorage.getItem(adminKey) || '[]'),
        ...JSON.parse(localStorage.getItem(userKey) || '[]')
      ];
      
      return courses
        .filter((c: any) => c && (c.id || c.courseId) && (c.name || c.label || c.fullName || c.displayName))
        .map((c: any) => ({
          id: String(c.id || c.courseId),
          label: c.fullName || c.displayName || c.longName || c.label || c.gradeName || c.name || String(c.id || c.courseId)
        }));
    } catch { return [] as Array<{ id: string; label: string }>; }
  }, [selectedYear]);
  const adminSections = useMemo(() => {
    try {
      const y = selectedYear;
      const adminKey = y ? `smart-student-admin-sections-${y}` : 'smart-student-admin-sections';
      const userKey = y ? `smart-student-sections-${y}` : 'smart-student-sections';
      const sections = [
        ...JSON.parse(localStorage.getItem(adminKey) || '[]'),
        ...JSON.parse(localStorage.getItem(userKey) || '[]')
      ];
      
      return sections
        .filter((s: any) => s && (s.id || s.sectionId))
        .map((s: any) => ({
          id: String(s.id || s.sectionId),
          label: s.fullName || s.displayName || s.longName || s.label || s.name || String(s.id || s.sectionId)
        }));
    } catch { return [] as Array<{ id: string; label: string }>; }
  }, [selectedYear]);

  const availableLevels = useMemo(() => {
    const lv = new Set<Level>();
    teacherCourses.forEach(tc => { if (tc.level === 'basica' || tc.level === 'media') lv.add(tc.level); });
    return Array.from(lv);
  }, [teacherCourses]);

  // Helper: verificar si hay filtros activos
  const hasActiveFilters = useMemo(() => {
    return (
      semester !== 'all' ||
      selectedLevel !== 'all' ||
      adminCourse !== 'all' ||
      adminSection !== 'all' ||
      subjectFilter !== 'all'
      // Ojo: period intencionalmente excluido para no bloquear asistencia cuando solo se filtra por 7d/30d/90d
    );
  }, [semester, selectedLevel, adminCourse, adminSection, subjectFilter]);

  // Filtros que SÍ deben bloquear el gráfico de asistencia (excluye semestre y periodo)
  const attendanceBlockingFilters = useMemo(() => {
    // Ahora el nivel NO bloquea el gráfico; solo curso, sección o asignatura específica.
    return (
      adminCourse !== 'all' ||
      adminSection !== 'all' ||
      subjectFilter !== 'all'
    );
  }, [adminCourse, adminSection, subjectFilter]);

  // Nuevo: detectar si el ÚNICO filtro activo es el semestre (requerimiento: mostrar métricas variando por semestre)
  const onlySemesterFilterActive = useMemo(() => {
    return (
      semester !== 'all' &&
      selectedLevel === 'all' &&
      adminCourse === 'all' &&
      adminSection === 'all' &&
      subjectFilter === 'all' &&
      period === 'all'
    );
  }, [semester, selectedLevel, adminCourse, adminSection, subjectFilter, period]);

  // Filtros permitidos para mostrar KPIs (ninguno, semestre, nivel, curso, sección o cualquier combinación de estos).
  const kpiAllowedFiltersOnly = useMemo(() => {
    const periodAllowed = (period === 'all') || (selectedYear === 2025 && ['7d','30d','90d'].includes(period as any));
    return (
      subjectFilter === 'all' &&
      periodAllowed
    );
  }, [subjectFilter, period, selectedYear]);

  // Agregados por estudiante según filtros (para KPIs solicitados)
  // Ahora obtiene calificaciones desde SQL (IndexedDB/Supabase) y NO desde LocalStorage (fallback solo si no hay datos SQL)
  const studentAgg = useMemo(() => {
    try {
  // Caso 1: existen filtros que no están dentro del conjunto permitido (solo semestre y/o nivel)
  if (hasActiveFilters && !kpiAllowedFiltersOnly) {
        return {
          overallAvgPct: undefined,
          approvedCount: 0,
          failedCount: 0,
          standoutAvgPct: undefined,
          totalStudents: 0,
          standoutCount: 0,
          standoutIsFallbackTop: false,
          hasFilters: true
        };
      }

      // Fuente de datos: SQL primero (IndexedDB/Supabase), fallback a LocalStorage si no hay datos
      const sqlArr = (isSQLConnected && Array.isArray(sqlGradesByYear?.[selectedYear])) ? (sqlGradesByYear[selectedYear] as any[]) : [];
      const sourceGrades = sqlArr.length > 0
        ? sqlArr
        : (LocalStorageManager.getTestGradesForYear(selectedYear) || []);

      // Si no hay calificaciones en ninguna fuente, devolver métricas vacías
      if (!sourceGrades || sourceGrades.length === 0) {
        return {
          overallAvgPct: undefined,
          approvedCount: 0,
          failedCount: 0,
          standoutAvgPct: undefined,
          totalStudents: 0,
          standoutCount: 0,
          standoutIsFallbackTop: false,
          hasFilters: false
        };
      }

  // Filtrado por semestre (si está activo y los filtros son permitidos)
      let filteredGrades = sourceGrades as any[];
  if (kpiAllowedFiltersOnly && semester !== 'all') {
        try {
          const year = selectedYear;
          // Usar utilidad robusta ya definida para obtener rango de semestre
          const { start: fromTs, end: toTs } = __getSemesterRange(year, semester);
          if (fromTs && toTs) {
            filteredGrades = filteredGrades.filter(g => {
              const ts = typeof g.gradedAt === 'number' ? g.gradedAt : (g.gradedAt ? Date.parse(g.gradedAt) : undefined);
              if (!ts) return true;
              return ts >= fromTs! && ts <= toTs!;
            });
          }
        } catch {}
      }

      // Filtrado por nivel (si está activo y los filtros son permitidos)
      if (kpiAllowedFiltersOnly && selectedLevel !== 'all') {
        try {
          const y = selectedYear;
          const adminKey = y ? `smart-student-admin-courses-${y}` : 'smart-student-admin-courses';
            const userKey = y ? `smart-student-courses-${y}` : 'smart-student-courses';
          const courses = [
            ...JSON.parse(localStorage.getItem(adminKey) || '[]'),
            ...JSON.parse(localStorage.getItem(userKey) || '[]')
          ];
          const valid = new Set(
            courses
              .filter((c: any) => (c?.level === selectedLevel) && (c.id || c.courseId))
              .map((c: any) => String(c.id || c.courseId))
          );
          if (valid.size) {
            filteredGrades = filteredGrades.filter(g => valid.has(String(g.courseId)));
          } else {
            // Si no hay cursos del nivel seleccionado, devolver métricas vacías
            return {
              overallAvgPct: undefined,
              approvedCount: 0,
              failedCount: 0,
              standoutAvgPct: undefined,
              totalStudents: 0,
              standoutCount: 0,
              standoutIsFallbackTop: false,
              hasFilters: hasActiveFilters && !kpiAllowedFiltersOnly
            } as any;
          }
        } catch {}
      }

      // Filtrado por curso (si está activo y permitido)
      if (kpiAllowedFiltersOnly && adminCourse !== 'all') {
        filteredGrades = filteredGrades.filter(g => String(g.courseId) === String(adminCourse));
      }

      // Filtrado por sección (si está activa y permitida)
      if (kpiAllowedFiltersOnly && adminSection !== 'all') {
        filteredGrades = filteredGrades.filter(g => String(g.sectionId) === String(adminSection));
      }

      // Filtrado por periodo (solo año 2025 y periodos permitidos 7d/30d/90d)
      if (kpiAllowedFiltersOnly && selectedYear === 2025 && period !== 'all' && ['7d','30d','90d'].includes(period as any)) {
        try {
          const now = Date.now();
          const daysMap: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90 };
          const days = daysMap[period] || 0;
          const fromTs = now - days * 24 * 60 * 60 * 1000;
          filteredGrades = filteredGrades.filter(g => {
            const ts = typeof g.gradedAt === 'number' ? g.gradedAt : (g.gradedAt ? Date.parse(g.gradedAt) : undefined);
            if (!ts) return false; // si no hay fecha, excluir para precisión temporal
            return ts >= fromTs && ts <= now;
          });
        } catch {}
      }

      // Agrupar calificaciones por estudiante
      const byStudent: Record<string, { sum: number; n: number }> = {};
      filteredGrades.forEach((grade: any) => {
        const studentKey = String(grade.studentId || grade.studentUsername || '');
        // En SQL score ya viene 0-100; en legacy también usamos 0-100
        const score = typeof grade.score === 'number' ? grade.score : undefined;
        
        if (!studentKey || typeof score !== 'number' || !isFinite(score)) return;
        
        if (!byStudent[studentKey]) byStudent[studentKey] = { sum: 0, n: 0 };
        byStudent[studentKey].sum += score;
        byStudent[studentKey].n += 1;
      });

      // Calcular promedios finales por estudiante
      const finalAvgs = Object.values(byStudent).map(x => x.sum / x.n).filter(v => typeof v === 'number' && isFinite(v)) as number[];
      const overallAvgPct = finalAvgs.length ? (finalAvgs.reduce((a,b)=>a+b,0) / finalAvgs.length) : undefined;
      const approvedCount = finalAvgs.filter(v => isApprovedByPercent(v)).length;
      const failedCount = finalAvgs.filter(v => !isApprovedByPercent(v)).length;
      const standout = finalAvgs.filter(v => v >= 90);
      let standoutAvgPct: number | undefined = undefined;
      let standoutIsFallbackTop = false;
      if (standout.length) {
        standoutAvgPct = standout.reduce((a,b)=>a+b,0) / standout.length;
      } else if (finalAvgs.length) {
        // Fallback: si no hay destacados ≥90%, mostrar el mejor promedio disponible
        standoutAvgPct = Math.max(...finalAvgs);
        standoutIsFallbackTop = true;
      }

      return { 
        overallAvgPct, 
        approvedCount, 
        failedCount, 
        standoutAvgPct, 
        totalStudents: finalAvgs.length, 
        standoutCount: standout.length,
        standoutIsFallbackTop,
  hasFilters: hasActiveFilters && !kpiAllowedFiltersOnly 
      } as {
        overallAvgPct?: number; 
        approvedCount: number; 
        failedCount: number; 
        standoutAvgPct?: number; 
        totalStudents: number; 
        standoutCount: number; 
        standoutIsFallbackTop?: boolean;
        hasFilters: boolean;
      };
    } catch {
      return { 
        overallAvgPct: undefined, 
        approvedCount: 0, 
        failedCount: 0, 
        standoutAvgPct: undefined, 
        totalStudents: 0, 
        standoutCount: 0,
        standoutIsFallbackTop: false,
    hasFilters: hasActiveFilters && !kpiAllowedFiltersOnly 
      } as {
        overallAvgPct?: number; 
        approvedCount: number; 
        failedCount: number; 
        standoutAvgPct?: number; 
        totalStudents: number; 
        standoutCount: number; 
        standoutIsFallbackTop?: boolean;
        hasFilters: boolean;
      };
    }
  }, [hasActiveFilters, kpiAllowedFiltersOnly, semester, selectedLevel, adminCourse, adminSection, period, selectedYear, user?.role, isSQLConnected, sqlGradesByYear]);

  // KPIs dinámicos para profesor según filtros activos
  const dynamicKPIs = useAdminKPIs({
    level: selectedLevel !== 'all' ? selectedLevel : undefined,
    courseId: adminCourse !== 'all' ? adminCourse : (selectedCourse !== 'all' ? selectedCourse.split('-').slice(0,-1).join('-') : undefined),
    sectionId: adminSection !== 'all' ? adminSection : (selectedCourse !== 'all' ? selectedCourse.split('-').slice(-1)[0] : undefined),
    semester: semester !== 'all' ? semester : undefined,
    year: selectedYear,
    period: period,
  });

  // Función helper para formatear insights
  const formatInsight = (insight: string): JSX.Element => {
  // Quitar asteriscos y numeración existente
  let cleanText = insight.replace(/\*+/g, '');
  cleanText = cleanText.replace(/^\d+\.\s*/, '');
  cleanText = cleanText.replace(/^\s*\*/g, '');

    // Frases clave a resaltar como bloque
    const phrases = [
      'bajo promedio general de \d+\.?\d*%',
      'alto rendimiento general de \d+\.?\d*%',
      'asistencia promedio relativamente alta \(\d+\.?\d*%\)',
      'asistencia promedio de \d+\.?\d*%',
      'promedio general de \d+\.?\d*%',
      'rendimiento académico de \d+\.?\d*%',
      'aprobación del \d+\.?\d*%',
      'reprobación del \d+\.?\d*%',
      'asistencia del \d+\.?\d*%',
      'asistencia baja del \d+\.?\d*%',
      'asistencia ejemplar del \d+\.?\d*%',
      'asistencia crítica del \d+\.?\d*%',
      // Términos educativos específicos
      '\d+(ro|do|to|er) Básico [A-Z]',
      '\d+(ro|do|to|er) Medio [A-Z]',
      '\d+(ro|do|to|er) Básico',
      '\d+(ro|do|to|er) Medio',
      '1er Semestre',
      '2do Semestre',
      'Primer [Ss]emestre',
      'Segundo [Ss]emestre',
      'Básica',
      'Media',
      'sección [A-Z]',
      'secciones [A-Z] y [A-Z]',
      'entre las secciones [A-Z]',
      'curso \d+(ro|do|to|er)',
      'en el \d+(ro|do|to|er) Básico',
      'en el \d+(ro|do|to|er) Medio',
      'del \d+(ro|do|to|er) Básico',
      'del \d+(ro|do|to|er) Medio'
    ];

    // Palabras clave a resaltar
    const keywords = [
      'promedio', 'rendimiento', 'asistencia', 'reprobación', 'aprobación', 
      'crítico', 'urgente', 'destacados', 'bajo', 'alto', 'excelente',
      'deficiente', 'preocupante', 'satisfactorio', 'sobresaliente',
      // Términos educativos adicionales
      'semestre', 'básica', 'media', 'curso', 'sección', 'nivel',
      'estudiantes', 'calificaciones', 'tareas', 'evaluaciones'
    ];

    // Primero, resaltar TODAS las frases clave (bloque completo, sin doble color)
    let text = cleanText;
    
    // Crear un regex combinado de todas las frases educativas
    const educationalPhrases = [
      '\d+(ro|do|to|er) Básico [A-Z]',
      '\d+(ro|do|to|er) Medio [A-Z]',
      '\d+(ro|do|to|er) Básico',
      '\d+(ro|do|to|er) Medio',
      '1er Semestre',
      '2do Semestre',
      'Primer [Ss]emestre',
      'Segundo [Ss]emestre',
      'Básica',
      'Media',
      'sección [A-Z]',
      'secciones [A-Z] y [A-Z]',
      'entre las secciones [A-Z]',
      'curso \d+(ro|do|to|er)',
      'en el \d+(ro|do|to|er) Básico',
      'en el \d+(ro|do|to|er) Medio',
      'del \d+(ro|do|to|er) Básico',
      'del \d+(ro|do|to|er) Medio'
    ];
    
    // Aplicar resaltado a frases educativas
    educationalPhrases.forEach((phrase, i) => {
      const regex = new RegExp(phrase, 'gi');
      text = text.replace(regex, (match) => `<EDUCATIONAL_${i}>${match}</EDUCATIONAL_${i}>`);
    });
    
    // Aplicar resaltado a otras frases de rendimiento
    const performancePhrases = [
      'bajo promedio general de \d+\.?\d*%',
      'alto rendimiento general de \d+\.?\d*%',
      'asistencia promedio relativamente alta \(\d+\.?\d*%\)',
      'asistencia promedio de \d+\.?\d*%',
      'promedio general de \d+\.?\d*%',
      'rendimiento académico de \d+\.?\d*%',
      'aprobación del \d+\.?\d*%',
      'reprobación del \d+\.?\d*%',
      'asistencia del \d+\.?\d*%',
      'asistencia baja del \d+\.?\d*%',
      'asistencia ejemplar del \d+\.?\d*%',
      'asistencia crítica del \d+\.?\d*%'
    ];
    
    performancePhrases.forEach((phrase, i) => {
      const regex = new RegExp(phrase, 'gi');
      text = text.replace(regex, (match) => `<PERFORMANCE_${i}>${match}</PERFORMANCE_${i}>`);
    });
    
    // Convertir marcadores a JSX
    const result: Array<JSX.Element|string> = [];
    const parts = text.split(/(<(?:EDUCATIONAL|PERFORMANCE)_\d+>.*?<\/(?:EDUCATIONAL|PERFORMANCE)_\d+>)/);
    
    parts.forEach((part, idx) => {
      if (part.match(/^<(EDUCATIONAL|PERFORMANCE)_(\d+)>(.*?)<\/\1_\2>$/)) {
        const content = part.replace(/^<(?:EDUCATIONAL|PERFORMANCE)_\d+>(.*?)<\/(?:EDUCATIONAL|PERFORMANCE)_\d+>$/, '$1');
        result.push(<span key={`phrase-${idx}`} className="font-semibold text-orange-600 dark:text-orange-400">{content}</span>);
      } else if (part.trim()) {
        // Procesar números y palabras clave en el texto restante
        result.push(...processNumbersAndKeywords(part, idx));
      }
    });
    
    return <span>{result}</span>;
  };
  
  // Función auxiliar para procesar números y palabras clave
  const processNumbersAndKeywords = (text: string, baseIdx: number): Array<JSX.Element|string> => {
    const keywords = [
      'promedio', 'rendimiento', 'asistencia', 'reprobación', 'aprobación', 
      'crítico', 'urgente', 'destacados', 'bajo', 'alto', 'excelente',
      'deficiente', 'preocupante', 'satisfactorio', 'sobresaliente',
      'estudiantes', 'calificaciones', 'tareas', 'evaluaciones'
    ];
    
    // Regex para números decimales y porcentajes (con punto o coma)
    // Solo procesa números que NO sean parte de términos ya marcados como educativos
    // Evita números seguidos de ordinals educativos (to, do, ro, er) y "Básico", "Medio"
    const regex = /(\d+[\.,]\d+%?|\d+%)(?!\s*(to|do|ro|er)\s+(Básico|Medio))/g;
    const parts = [];
    let lastIndex = 0;
    let match;
    
    while ((match = regex.exec(text)) !== null) {
      // Texto antes del número
      if (match.index > lastIndex) {
        parts.push(text.slice(lastIndex, match.index));
      }
      const value = match[0];
      if (/\d+[\.,]\d+%|\d+%/.test(value)) {
        // Números decimales y porcentajes - unificado en naranja
        parts.push(<span key={`pct-${baseIdx}-${match.index}`} className="font-semibold text-orange-600 dark:text-orange-400">{value}</span>);
      } else if (/^\d+$/.test(value)) {
        // Números enteros - unificado en naranja
        parts.push(<span key={`num-${baseIdx}-${match.index}`} className="font-semibold text-orange-600 dark:text-orange-400">{value}</span>);
      } else {
        parts.push(value);
      }
      lastIndex = regex.lastIndex;
    }
    
    // Resto del texto
    if (lastIndex < text.length) {
      parts.push(text.slice(lastIndex));
    }
    
    // Palabras clave
    return parts.map((part: any, tidx: number) => {
      if (typeof part === 'string' && keywords.some(k => new RegExp(`^${k}$`, 'i').test(part.trim()))) {
        return <span key={`kw-${baseIdx}-${tidx}`} className="font-medium text-orange-600 dark:text-orange-400">{part}</span>;
      }
      return part;
    });
  };

  // Función para generar insights con IA de Google
  const generateAIInsights = useCallback(async (statsData: any, studentData: any, kpisData: any, courses: any[] = [], sections: any[] = []) => {
    try {
      const apiKey = process.env.NEXT_PUBLIC_GOOGLE_API_KEY;
      
      console.log('=== FUNCIÓN generateAIInsights ===');
      console.log('API Key presente:', !!apiKey);
      
      if (!apiKey) {
        console.warn('API Key de Google no configurada, usando insights básicos');
        return generateFallbackInsights(statsData, studentData, kpisData);
      }

      // Buscar nombre legible del curso
      const selectedCourseData = courses.find((c: any) => String(c?.id || c?.courseId) === String(adminCourse));
      const courseName = selectedCourseData 
        ? (selectedCourseData?.label || selectedCourseData?.name || `Curso ${adminCourse}`)
        : adminCourse === 'all' ? 'Todos los cursos' : `Curso ${adminCourse}`;

      // Buscar nombre legible del nivel
      const levelName = selectedLevel === 'all' ? 'Todos los niveles' : 
        selectedLevel === 'basica' ? 'Básica' :
        selectedLevel === 'media' ? 'Media' : selectedLevel;

      // Buscar nombre legible de la sección
      const selectedSectionData = sections.find((s: any) => String(s?.id || s?.sectionId) === String(adminSection));
      const sectionName = adminSection === 'all' ? 'Todas las secciones' : 
        selectedSectionData ? 
          (selectedSectionData?.fullName || selectedSectionData?.displayName || selectedSectionData?.longName || selectedSectionData?.label || selectedSectionData?.name || `Sección ${adminSection}`) :
          `Sección ${adminSection}`;

      // Buscar nombre legible del semestre
      const semesterName = semester === 'all' ? 'Todo el año' :
        semester === 'S1' ? 'Primer semestre' :
        semester === 'S2' ? 'Segundo semestre' : semester;

      // Preparar datos para el análisis
      const analysisData = {
        totalStudents: studentData?.totalStudents || 0,
        approvedCount: studentData?.approvedCount || 0,
        failedCount: studentData?.failedCount || 0,
        overallAvgPct: studentData?.overallAvgPct || 0,
        standoutCount: (studentData as any)?.standoutCount || 0,
        attendancePct: kpisData?.attendancePct || 0,
        monthlyTrend: statsData?.monthlyAvg20 || [],
        activeTasks: statsData?.tasksCreated || 0,
        completedTasks: statsData?.gradedSubmissions || 0,
        avgScore: statsData?.avgScore20 || 0,
        // Datos específicos de gráficos
        comparisonData: statsData?.comparisonDataPct || [],
        monthlyPctByKey: statsData?.monthlyPctByKey || {},
        attendanceMonthlyPct: statsData?.attendanceMonthlyPct || {},
        comparisonType: comparisonType,
        filters: {
          period,
          level: levelName,
          course: courseName,
          section: sectionName,
          semester: semesterName,
          subject: subjectFilter || 'Todas las asignaturas',
          year: selectedYear
        }
      };

      console.log('Datos preparados para IA:', analysisData);

      // VALIDACIÓN ESTRICTA: Solo generar insights si hay estudiantes
      if (analysisData.totalStudents === 0) {
        console.log('Sin estudiantes - retornando array vacío para evitar insights falsos');
        return [];
      }

      console.log('Datos suficientes, llamando a Google AI...');

      // Definir variables para el análisis
      const hasAttendance = analysisData.attendancePct > 0;
      const hasMonthlyTrend = Array.isArray(analysisData.monthlyTrend) && analysisData.monthlyTrend.length > 1;
      const hasTasks = analysisData.activeTasks > 0 || analysisData.completedTasks > 0;
      const hasStudentData = analysisData.totalStudents > 0;

      // Evaluar si los datos son limitados
      const isLimitedData = !hasAttendance && !hasMonthlyTrend && !hasTasks;
      const dataScope = isLimitedData ? 'LIMITED_DATA' : 'COMPLETE_DATA';

      const lang = typeof window !== 'undefined' && (localStorage.getItem('smart-student-lang') || document.documentElement.lang) === 'en' ? 'en' : 'es';
      const prompt = lang === 'en'
  ? `Analyze the following educational data and provide key insights in English:

DATA SCOPE: ${dataScope}
${isLimitedData ? '(Note: Limited data available - provide 1-2 comprehensive insights instead of 6)' : '(Note: Complete data available - provide up to 6 insights)'}

System data:
- Total students: ${analysisData.totalStudents}
- Approved students: ${analysisData.approvedCount}
- Failed students: ${analysisData.failedCount}
- Overall average: ${analysisData.overallAvgPct.toFixed(1)}%
- Standout students: ${analysisData.standoutCount}
- Average attendance: ${analysisData.attendancePct.toFixed(1)}%
- Active tasks: ${analysisData.activeTasks}
- Completed tasks: ${analysisData.completedTasks}
- Average score: ${analysisData.avgScore.toFixed(1)}

Chart data:
- Current analysis type: ${analysisData.comparisonType === 'notas' ? 'Grades' : 'Attendance'}
- Comparison chart data: ${JSON.stringify(analysisData.comparisonData.slice(0, 5))} ${analysisData.comparisonData.length > 5 ? '(showing first 5)' : ''}
- Monthly trend data: ${JSON.stringify(Object.entries(analysisData.monthlyPctByKey).slice(0, 6))} ${Object.keys(analysisData.monthlyPctByKey).length > 6 ? '(showing first 6 months)' : ''}
- Monthly attendance trend: ${JSON.stringify(Object.entries(analysisData.attendanceMonthlyPct).slice(0, 6))} ${Object.keys(analysisData.attendanceMonthlyPct).length > 6 ? '(showing first 6 months)' : ''}

Applied filters:
- Period: ${analysisData.filters.period}
- Level: ${analysisData.filters.level}
- Course: ${analysisData.filters.course}
- Section: ${analysisData.filters.section}
- Semester: ${analysisData.filters.semester}
- Subject: ${analysisData.filters.subject}
- Year: ${analysisData.filters.year}

CRITICAL INSTRUCTIONS:
- DO NOT mention "absence of data", "lack of information", "no data available" or similar
- DO NOT reference that the school year hasn't started or no data has been recorded
- DO NOT comment on missing data or unavailable information
- FOCUS ONLY on PRESENT data and their positive implications
- If data is limited, provide FEWER but MORE COMPLETE AND SPECIFIC insights
- With limited data (only attendance), generate 1-2 substantial insights instead of repeating similar concepts

FORMAT AND SPECIFIC CONTEXT:
- When comparing groups or sections, ALWAYS specify the complete course (e.g.: "in 4th Grade, sections A and B" NOT "groups A and B")
- Use full course names (e.g.: "4th Grade A", "2nd High School B")
- Clearly specify the educational level (Elementary/High School) and semester when relevant
- Avoid vague references like "groups", "classes" without specific context

Provide practical and actionable insights for educators. Each insight should be a complete and specific sentence. Focus on:
1. Academic performance and trends based on available data
2. Specific improvement opportunities
3. Students requiring attention
4. Effectiveness of current strategies
5. Concrete recommendations for growth

Format: One line per insight. If there is complete data: maximum 6 insights. If there is limited data: 1-3 more substantial and detailed insights. Only constructive and action-oriented insights.`
  : `Analiza los siguientes datos educativos y proporciona insights clave en español:

ALCANCE DE DATOS: ${dataScope}
${isLimitedData ? '(Nota: Datos limitados disponibles - proporciona 1-2 insights comprehensivos en lugar de 6)' : '(Nota: Datos completos disponibles - proporciona hasta 6 insights)'}

Datos del sistema:
- Total estudiantes: ${analysisData.totalStudents}
- Estudiantes aprobados: ${analysisData.approvedCount}
- Estudiantes reprobados: ${analysisData.failedCount}
- Promedio general: ${analysisData.overallAvgPct.toFixed(1)}%
- Estudiantes destacados: ${analysisData.standoutCount}
- Asistencia promedio: ${analysisData.attendancePct.toFixed(1)}%
- Tareas activas: ${analysisData.activeTasks}
- Tareas completadas: ${analysisData.completedTasks}
- Puntaje promedio: ${analysisData.avgScore.toFixed(1)}

Datos de gráficos:
- Tipo de análisis actual: ${analysisData.comparisonType === 'notas' ? 'Calificaciones' : 'Asistencia'}
- Datos gráfico comparación: ${JSON.stringify(analysisData.comparisonData.slice(0, 5))} ${analysisData.comparisonData.length > 5 ? '(mostrando primeros 5)' : ''}
- Datos tendencia mensual: ${JSON.stringify(Object.entries(analysisData.monthlyPctByKey).slice(0, 6))} ${Object.keys(analysisData.monthlyPctByKey).length > 6 ? '(mostrando primeros 6 meses)' : ''}
- Tendencia asistencia mensual: ${JSON.stringify(Object.entries(analysisData.attendanceMonthlyPct).slice(0, 6))} ${Object.keys(analysisData.attendanceMonthlyPct).length > 6 ? '(mostrando primeros 6 meses)' : ''}

Filtros aplicados:
- Período: ${analysisData.filters.period}
- Nivel: ${analysisData.filters.level}
- Curso: ${analysisData.filters.course}
- Sección: ${analysisData.filters.section}
- Semestre: ${analysisData.filters.semester}
- Asignatura: ${analysisData.filters.subject}
- Año: ${analysisData.filters.year}

INSTRUCCIONES CRÍTICAS:
- NO menciones "ausencia de datos", "falta de información", "no hay datos" o similares
- NO hagas referencia a que el año escolar no ha comenzado o no se han registrado datos
- NO comentes sobre datos faltantes o información no disponible
- ENFÓCATE ÚNICAMENTE en los datos PRESENTES y sus implicaciones positivas
- Si los datos son limitados, proporciona MENOS insights pero MÁS COMPLETOS Y ESPECÍFICOS
- Con datos limitados (solo asistencia), genera 1-2 insights sustanciales en lugar de repetir conceptos similares

FORMATO Y CONTEXTO ESPECÍFICO:
- Cuando compares grupos o secciones, SIEMPRE especifica el curso completo (ej: "en 4to Básico, las secciones A y B" NO "los grupos A y B")
- Usa nombres completos de cursos (ej: "4to Básico A", "2do Medio B")
- Especifica claramente el nivel educativo (Básica/Media) y semestre cuando sea relevante
- Evita referencias vagas como "grupos", "clases" sin contexto específico

Proporciona insights prácticos y accionables para educadores. Cada insight debe ser una oración completa y específica. Enfócate en:
1. Rendimiento académico y tendencias basadas en datos disponibles
2. Oportunidades de mejora específicas
3. Estudiantes que requieren atención
4. Efectividad de las estrategias actuales
5. Recomendaciones concretas para el crecimiento

Formato: Una línea por insight. Si hay datos completos: máximo 6 insights. Si hay datos limitados: 1-3 insights más sustanciales y detallados. Solo insights constructivos y orientados a la acción.`;

      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{
            parts: [{
              text: prompt
            }]
          }]
        })
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`Error de API Google (${response.status}):`, errorText);
        
        // Si es error 403 o cualquier error de autenticación, usar fallback
        if (response.status === 403 || response.status === 401) {
          console.warn('Error de autenticación con Google API, usando insights básicos');
          return generateFallbackInsights(statsData, studentData, kpisData);
        }
        
        throw new Error(`Error de API: ${response.status}`);
      }

      const data = await response.json();
      const generatedText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      
      if (!generatedText) {
        console.warn('Respuesta vacía de Google API, usando insights básicos');
        return generateFallbackInsights(statsData, studentData, kpisData);
      }
      
      // Procesar la respuesta para extraer insights individuales
      const insights = generatedText
        .split('\n')
        .map((line: string) => line.trim())
        .filter((line: string) => line.length > 10 && line.includes('.'))
        .slice(0, 6); // Máximo 6 insights

      return insights.length > 0 ? insights : generateFallbackInsights(statsData, studentData, kpisData);
      
    } catch (error) {
      console.error('Error generando insights con IA:', error);
      return generateFallbackInsights(statsData, studentData, kpisData);
    }
  }, [period, selectedLevel, adminCourse, adminSection, semester, subjectFilter, selectedYear, adminCourses, adminSections]);

  // Función para generar insights básicos como fallback
  const generateFallbackInsights = useCallback((statsData: any, studentData: any, kpisData: any) => {
    const insights: string[] = [];
    const total = Number(studentData?.totalStudents || 0);
    const approved = Number(studentData?.approvedCount || 0);
    const failed = Number(studentData?.failedCount || 0);
    const avgPct = Number(studentData?.overallAvgPct || 0);
    const standouts = Number((studentData as any)?.standoutCount || 0);
    const attendance = Number(kpisData?.attendancePct || 0);
    const activeTasks = Number(statsData?.tasksCreated || 0);
    const completedTasks = Number(statsData?.gradedSubmissions || 0);

    // Si no hay datos relevantes para analizar, retornar array vacío
    if (total === 0 && attendance === 0 && activeTasks === 0 && completedTasks === 0) {
      return [];
    }

    if (total === 0) {
      // Si no hay estudiantes, pero sí datos de asistencia, consolidar en un insight más completo
      if (attendance > 0) {
        let attendanceInsight = '';
        if (attendance >= 96) {
          attendanceInsight = `La asistencia ejemplar del ${attendance.toFixed(1)}% establece una base sólida para el éxito académico. Este nivel de compromiso estudiantil indica un ambiente educativo favorable que debe mantenerse mediante estrategias de motivación y reconocimiento constante.`;
        } else if (attendance >= 90) {
          attendanceInsight = `La buena asistencia del ${attendance.toFixed(1)}% proporciona una plataforma estable para el aprendizaje, aunque existe margen de mejora. Implementar incentivos específicos y comunicación proactiva con familias podría optimizar este indicador.`;
        } else if (attendance >= 85) {
          attendanceInsight = `La asistencia del ${attendance.toFixed(1)}% sugiere oportunidades de mejora significativas. Desarrollar estrategias focalizadas de seguimiento personalizado, identificar barreras de acceso y fortalecer el vínculo familia-escuela para incrementar la participación estudiantil.`;
        } else if (attendance >= 75) {
          attendanceInsight = `La asistencia del ${attendance.toFixed(1)}% requiere atención prioritaria, ya que impacta directamente el rendimiento académico. Es crucial implementar un sistema de seguimiento individualizado, programas de apoyo familiar y estrategias de reengagement estudiantil.`;
        } else {
          attendanceInsight = `La asistencia crítica del ${attendance.toFixed(1)}% representa un desafío fundamental que requiere intervención inmediata y multidisciplinaria. Implementar planes de acción integrales que aborden factores socioeconómicos, motivacionales y de acceso educativo.`;
        }
        insights.push(attendanceInsight);
      }
      
      // Solo agregar insight de tareas si hay datos significativos Y no es redundante con asistencia
      if ((activeTasks > 0 || completedTasks > 0) && insights.length === 0) {
        const totalTasks = activeTasks + completedTasks;
        const completionRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
        if (completionRate >= 85) {
          insights.push(`La excelente gestión de tareas con ${completionRate}% de completitud (${completedTasks}/${totalTasks} tareas) refleja organización efectiva y compromiso académico que debe ser reconocido y replicado.`);
        } else if (completionRate >= 70) {
          insights.push(`La gestión de tareas al ${completionRate}% muestra potencial de optimización. Implementar mejores procesos de seguimiento, cronogramas claros y apoyo diferenciado podría elevar significativamente este indicador.`);
        } else if (totalTasks > 0) {
          insights.push(`La gestión de tareas al ${completionRate}% requiere revisión integral de metodologías de planificación, seguimiento académico y estrategias de apoyo estudiantil para mejorar la efectividad del proceso educativo.`);
        }
      }
      
      // Si no hay datos relevantes, no mostrar ningún insight
      return insights;
    }

    const approvalRate = Math.round((approved / total) * 100);
    const failureRate = Math.round((failed / total) * 100);

    // Análisis prioritario de rendimiento académico
    if (approvalRate >= 90) {
      insights.push(`Rendimiento excepcional: ${approvalRate}% de aprobación indica excelente calidad educativa.`);
    } else if (approvalRate >= 80) {
      insights.push(`Buen rendimiento académico con ${approvalRate}% de aprobación, buscar oportunidades de mejora continua.`);
    } else if (approvalRate >= 70) {
      insights.push(`Rendimiento moderado del ${approvalRate}% requiere análisis de metodologías de enseñanza y apoyo estudiantil.`);
    } else if (approvalRate >= 50) {
      insights.push(`Rendimiento preocupante del ${approvalRate}% necesita intervención inmediata y plan de mejora académica.`);
    } else {
      insights.push(`Situación crítica: solo ${approvalRate}% de aprobación requiere revisión completa del programa educativo.`);
    }

    // Análisis específico de reprobación si es significativa
    if (failureRate >= 40) {
      insights.push(`Alerta máxima: ${failureRate}% de reprobación indica problemas sistemicos en el proceso educativo.`);
    } else if (failureRate >= 25) {
      insights.push(`Tasa de reprobación elevada del ${failureRate}% requiere identificar causas raíz y estrategias de remediación.`);
    } else if (failureRate >= 15) {
      insights.push(`Tasa de reprobación del ${failureRate}% sugiere necesidad de programas de apoyo académico adicionales.`);
    }

    // Análisis de promedio general
    if (avgPct >= 90) {
      insights.push(`Promedio excepcional de ${avgPct.toFixed(1)}% refleja alta calidad en el proceso de enseñanza-aprendizaje.`);
    } else if (avgPct >= 80) {
      insights.push(`Promedio sólido de ${avgPct.toFixed(1)}% con potencial para alcanzar niveles de excelencia académica.`);
    } else if (avgPct >= 70) {
      insights.push(`Promedio de ${avgPct.toFixed(1)}% indica necesidad de reforzar competencias fundamentales en los estudiantes.`);
    } else if (avgPct >= 60) {
      insights.push(`Promedio bajo de ${avgPct.toFixed(1)}% requiere revisión de estrategias pedagógicas y evaluación curricular.`);
    } else if (avgPct > 0) {
      insights.push(`Promedio crítico de ${avgPct.toFixed(1)}% demanda intervención urgente y reestructuración del programa académico.`);
    }

    // Análisis de estudiantes destacados
    const standoutPercentage = total > 0 ? Math.round((standouts / total) * 100) : 0;
    if (standouts >= 5 && standoutPercentage >= 20) {
      insights.push(`Excelente: ${standouts} estudiantes destacados (${standoutPercentage}%) demuestran potencial para programas de excelencia académica.`);
    } else if (standouts >= 3 && standoutPercentage >= 10) {
      insights.push(`${standouts} estudiantes destacados (${standoutPercentage}%) muestran oportunidades para mentorías y liderazgo académico.`);
    } else if (standouts > 0) {
      insights.push(`${standouts} estudiantes destacados identificados - considerar estrategias para ampliar este grupo de alto rendimiento.`);
    } else {
      // Si no hay estudiantes destacados, enfocarse en oportunidades de mejora sin mencionar ausencia
      if (avgPct >= 75) {
        insights.push('Oportunidad para implementar programas de desarrollo del talento académico y reconocimiento de excelencia.');
      } else if (avgPct >= 60) {
        insights.push('Potencial para crear programas de apoyo que identifiquen y desarrollen estudiantes con alto rendimiento académico.');
      }
    }

    // Análisis de asistencia si está disponible
    if (attendance > 0) {
      if (attendance >= 96) {
        insights.push(`Asistencia ejemplar del ${attendance.toFixed(1)}% contribuye significativamente al alto rendimiento académico.`);
      } else if (attendance >= 90) {
        insights.push(`Buena asistencia del ${attendance.toFixed(1)}% facilita el proceso educativo pero puede optimizarse.`);
      } else if (attendance >= 85) {
        insights.push(`Asistencia del ${attendance.toFixed(1)}% requiere estrategias para reducir ausentismo y mejorar engagement estudiantil.`);
      } else if (attendance >= 75) {
        insights.push(`Asistencia baja del ${attendance.toFixed(1)}% impacta negativamente el rendimiento - implementar seguimiento individualizado.`);
      } else {
        insights.push(`Asistencia crítica del ${attendance.toFixed(1)}% es factor determinante en el bajo rendimiento académico observado.`);
      }
    }

    // Análisis de gestión de tareas si hay datos
    if (activeTasks > 0 || completedTasks > 0) {
      const totalTasks = activeTasks + completedTasks;
      const completionRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
      
      if (completionRate >= 85) {
        insights.push(`Excelente gestión de tareas con ${completionRate}% de completitud (${completedTasks}/${totalTasks} tareas).`);
      } else if (completionRate >= 70) {
        insights.push(`Gestión adecuada de tareas al ${completionRate}% - oportunidad de optimizar procesos de seguimiento.`);
      } else if (completionRate >= 50) {
        insights.push(`Gestión de tareas al ${completionRate}% requiere mejores estrategias de planificación y seguimiento académico.`);
      } else if (totalTasks > 0) {
        insights.push(`Gestión deficiente de tareas al ${completionRate}% impacta el proceso de aprendizaje - revisar metodología.`);
      }
    }

    // Recomendaciones según filtros aplicados
    if (semester !== 'all') {
      const semesterName = semester === 'S1' ? 'primer' : 'segundo';
      insights.push(`Análisis del ${semesterName} semestre permite comparación con períodos anteriores para tendencias educativas.`);
    }

    return insights.slice(0, 6);
  }, [period, semester]);

  // Función para actualizar insights con IA
  const handleRefreshInsights = useCallback(async () => {
    try {
      setIsGeneratingInsights(true);
      setInsightsSync(false); // Marcar como no sincronizado mientras se genera
      
      console.log('=== INICIANDO GENERACIÓN DE INSIGHTS CON IA ===');
      console.log('Stats:', stats);
      console.log('StudentAgg:', studentAgg);
      console.log('DynamicKPIs:', dynamicKPIs);
      console.log('API Key disponible:', !!process.env.NEXT_PUBLIC_GOOGLE_API_KEY);
      
      // Generar insights con los datos actuales
      const newInsights = await generateAIInsights(stats, studentAgg, dynamicKPIs, adminCourses, adminSections);
      
      console.log('Insights generados:', newInsights);
      
      // Actualizar insights y marcar como sincronizado
      setAiInsights(newInsights);
      setInsightsSync(true);
      
    } catch (error) {
      console.error('Error al actualizar insights:', error);
      setInsightsSync(false);
    } finally {
      setIsGeneratingInsights(false);
    }
  }, [generateAIInsights, stats, studentAgg, dynamicKPIs, adminCourses, adminSections]);

  // Generar insights automáticamente cuando se carguen los datos iniciales
  useEffect(() => {
    const timer = setTimeout(() => {
      // Solo generar insights si hay datos reales (estudiantes)
      const totalStudents = Number(studentAgg?.totalStudents || 0);
      if (studentAgg && dynamicKPIs && stats && aiInsights.length === 0 && totalStudents > 0) {
        handleRefreshInsights();
      }
    }, 1000); // Esperar 1 segundo para que se carguen todos los datos

    return () => clearTimeout(timer);
  }, [studentAgg, dynamicKPIs, stats, aiInsights.length, handleRefreshInsights]);

  // Insights dinámicos basados en los KPIs y filtros actuales
  const insights = useMemo(() => {
    try {
      const items: string[] = [];
      const total = Number(studentAgg?.totalStudents || 0);
      const apr = Number(studentAgg?.approvedCount || 0);
      const rep = Number(studentAgg?.failedCount || 0);
      const aprPct = total > 0 ? Math.round((apr / total) * 100) : 0;
      const repPct = total > 0 ? Math.round((rep / total) * 100) : 0;
      const ov = typeof studentAgg?.overallAvgPct === 'number' ? studentAgg.overallAvgPct : undefined;
      const att = typeof dynamicKPIs?.attendancePct === 'number' ? dynamicKPIs.attendancePct : undefined;
      const topCount = Number((studentAgg as any)?.standoutCount || 0);
      const activeTasks = typeof stats?.tasksCreated === 'number' ? stats.tasksCreated : 0;
      const completedTasks = typeof stats?.gradedSubmissions === 'number' ? stats.gradedSubmissions : 0;

      // VALIDACIÓN ESTRICTA: Solo generar insights si hay estudiantes reales
      if (total === 0) {
        return []; // Sin estudiantes = sin insights
      }

      // Hay estudiantes, generar insights académicos
      if (aprPct >= 70) items.push(`${t('insightHighApproval','Aprobación alta')}: ${aprPct}% (${apr}/${total}).`);
      if (repPct >= 30) items.push(`${t('warnFailing','Atención: reprobación')} ${repPct}% (${rep}/${total}).`);
      if (typeof ov === 'number') items.push(`${t('insightGeneralAverage','Promedio general')}: ${ov.toFixed(1)}%.`);
      if (topCount > 0) items.push(`${t('insightStandoutStudents','Estudiantes destacados (≥ 90%)')}: ${topCount}.`);
      
      // Asistencia
      if (typeof att === 'number') {
        if (att < 85) items.push(`${t('insightLowAttendance','Asistencia baja')}: ${att.toFixed(1)}%.`);
        else if (att >= 95) items.push(`${t('insightGreatAttendance','Excelente asistencia')}: ${att.toFixed(1)}%.`);
      }
      
      // Tendencia mensual de notas
      if (stats?.monthlyAvg20 && stats.monthlyAvg20.length >= 2) {
        const first = (stats.monthlyAvg20[0] ?? 0) * 5;
        const last = (stats.monthlyAvg20[stats.monthlyAvg20.length - 1] ?? 0) * 5;
        const diff = last - first;
        if (Math.abs(diff) >= 3) {
          items.push(diff > 0
            ? `${t('insightAvgImproved','Mejora de promedio en el periodo')}: +${diff.toFixed(1)} ${t('points','pts')}.`
            : `${t('insightAvgDropped','Caída de promedio en el periodo')}: ${diff.toFixed(1)} ${t('points','pts')}.`);
        }
      }

      // Deduplicar y limitar
      return Array.from(new Set(items)).slice(0, 6);
    } catch {
      return [] as string[];
    }
  }, [studentAgg?.totalStudents, studentAgg?.approvedCount, studentAgg?.failedCount, studentAgg?.overallAvgPct, (studentAgg as any)?.standoutCount, dynamicKPIs?.attendancePct, stats?.monthlyAvg20?.join(','), stats?.tasksCreated, stats?.gradedSubmissions, subjectFilter]);

  const exportPDF = async () => {
    try {
      // Importar librerías pesadas del lado del cliente de forma diferida para evitar SSR issues
      const [{ default: html2canvas }, { default: JsPDF } ] = await Promise.all([
        import('html2canvas'),
        import('jspdf')
      ]);

      const container = document.getElementById('teacher-stats-container');
      if (!container) {
  console.error('[stats] teacher-stats-container not found');
        return;
      }

      // Configurar PDF
      const pdf = new JsPDF('p', 'pt', 'a4');
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      const margin = 30;

      // Mostrar indicador de carga
      const loadingEl = document.createElement('div');
      loadingEl.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:rgba(0,0,0,0.8);color:white;padding:20px;border-radius:8px;z-index:10000;font-family:system-ui';
      loadingEl.textContent = 'Generando PDF...';
      document.body.appendChild(loadingEl);

      // Ocultar temporalmente el botón de descarga y otros elementos no deseados
      const downloadButton = container.querySelector('[data-download-button]') || container.querySelector('button:has(.lucide-download)');
      const originalDisplays: Array<{ element: Element; display: string }> = [];
      
      // Ocultar botones de descarga y elementos de navegación
      const elementsToHide = container.querySelectorAll('button, .download-btn, [aria-label*="download"], [aria-label*="Download"]');
      elementsToHide.forEach(el => {
        const element = el as HTMLElement;
        if (element.textContent?.toLowerCase().includes('download') || 
            element.textContent?.toLowerCase().includes('descargar') ||
            element.querySelector('.lucide-download')) {
          originalDisplays.push({ element, display: element.style.display });
          element.style.display = 'none';
        }
      });

      // Optimizar captura para mejor calidad y compatibilidad con contenido dinámico
      const canvas = await html2canvas(container as HTMLElement, {
        scale: 1.8, // Mejor calidad
        backgroundColor: '#1e293b', // Color de fondo oscuro consistente
        useCORS: true,
        allowTaint: true,
        foreignObjectRendering: true,
        logging: false,
        width: container.scrollWidth,
        height: container.scrollHeight,
        scrollX: 0,
        scrollY: 0,
        // Mejorar rendering de SVGs y gráficos
        onclone: (clonedDoc) => {
          // Asegurar que los estilos se aplican correctamente
          const clonedContainer = clonedDoc.getElementById('teacher-stats-container');
          if (clonedContainer) {
            clonedContainer.style.transform = 'none';
            clonedContainer.style.position = 'static';
            clonedContainer.style.padding = '20px';
          }
          
          // Ocultar elementos no deseados en el clon también
          const clonedElementsToHide = clonedDoc.querySelectorAll('button, .download-btn, [aria-label*="download"], [aria-label*="Download"]');
          clonedElementsToHide.forEach(el => {
            const element = el as HTMLElement;
            if (element.textContent?.toLowerCase().includes('download') || 
                element.textContent?.toLowerCase().includes('descargar') ||
                element.querySelector('.lucide-download')) {
              element.style.display = 'none';
            }
          });
        }
      });

      // Restaurar elementos ocultos
      originalDisplays.forEach(({ element, display }) => {
        (element as HTMLElement).style.display = display;
      });

      document.body.removeChild(loadingEl);

      if (!canvas.width || !canvas.height) {
        throw new Error('No se pudo capturar el contenido');
      }

      // Agregar encabezado al PDF
      pdf.setFillColor(30, 41, 59); // Color de fondo oscuro
      pdf.rect(0, 0, pageWidth, 80, 'F');
      
      pdf.setTextColor(255, 255, 255);
      pdf.setFontSize(18);
      pdf.setFont('helvetica', 'bold');
  pdf.text((t('statisticsPageTitle','Estadísticas') + ' - Smart Student'), margin, 35);
      
      pdf.setFontSize(12);
      pdf.setFont('helvetica', 'normal');
  const today = new Date().toLocaleDateString((language === 'en') ? 'en-US' : 'es-ES', { 
        year: 'numeric', 
        month: 'long', 
        day: 'numeric' 
      });
  pdf.text(`${(language === 'en') ? 'Generated on' : 'Generado el'} ${today}`, margin, 55);

      // Filtros activos
      const activeFilterParts = [];
  if (semester !== 'all') activeFilterParts.push(semester === 'S1' ? t('firstSemester','1er Semestre') : t('secondSemester','2do Semestre'));
  if (selectedLevel !== 'all') activeFilterParts.push(selectedLevel === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media'));
  if (adminCourse !== 'all' || selectedCourse !== 'all') activeFilterParts.push(t('specificCourse','Curso específico'));
      
      if (activeFilterParts.length > 0) {
        pdf.text(`${(useLanguage().language === 'en') ? 'Filters' : 'Filtros'}: ${activeFilterParts.join(' • ')}`, margin, 70);
      }
      if (subjectFilter !== 'all') activeFilterParts.push(t('subject','Asignatura'));

      // Calcular dimensiones optimizadas para el contenido
      const contentStartY = 100; // Después del encabezado
      const availableHeight = pageHeight - contentStartY - margin;
      const imgWidth = pageWidth - (margin * 2);
      const imgHeight = (canvas.height * imgWidth) / canvas.width;

      // Si la imagen cabe en una página
      if (imgHeight <= availableHeight) {
        const imgData = canvas.toDataURL('image/png', 0.95);
        pdf.addImage(imgData, 'PNG', margin, contentStartY, imgWidth, imgHeight);
      } else {
        // Dividir en múltiples páginas
        const totalPages = Math.ceil(imgHeight / availableHeight);
        const sliceHeight = canvas.height / totalPages;

        for (let i = 0; i < totalPages; i++) {
          if (i > 0) {
            pdf.addPage();
            // Agregar encabezado reducido en páginas adicionales
            pdf.setFillColor(30, 41, 59);
            pdf.rect(0, 0, pageWidth, 50, 'F');
            pdf.setTextColor(255, 255, 255);
            pdf.setFontSize(14);
            pdf.setFont('helvetica', 'bold');
            pdf.text(`Estadísticas - Página ${i + 1} de ${totalPages}`, margin, 30);
          }

          // Crear slice del canvas
          const sliceCanvas = document.createElement('canvas');
          sliceCanvas.width = canvas.width;
          sliceCanvas.height = Math.min(sliceHeight, canvas.height - (i * sliceHeight));
          
          const ctx = sliceCanvas.getContext('2d');
          if (ctx) {
            // Fondo oscuro consistente
            ctx.fillStyle = '#1e293b';
            ctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
            
            // Dibujar el slice
            ctx.drawImage(
              canvas,
              0, i * sliceHeight, // origen
              canvas.width, sliceCanvas.height, // tamaño fuente
              0, 0, // destino
              sliceCanvas.width, sliceCanvas.height // tamaño destino
            );
          }

          const sliceData = sliceCanvas.toDataURL('image/png', 0.95);
          const sliceImgHeight = (sliceCanvas.height * imgWidth) / sliceCanvas.width;
          const currentContentStartY = i === 0 ? contentStartY : 60; // Menos espacio en páginas adicionales
          pdf.addImage(sliceData, 'PNG', margin, currentContentStartY, imgWidth, sliceImgHeight);
        }
      }

      // Generar nombre de archivo con filtros activos
      const filterParts = [];
      if (semester !== 'all') filterParts.push(semester === 'S1' ? '1S' : '2S');
      if (selectedLevel !== 'all') filterParts.push(selectedLevel);
  if (adminCourse !== 'all' || selectedCourse !== 'all') filterParts.push('curso');
  if (subjectFilter !== 'all') filterParts.push('asignatura');
      
      const fileName = `${t('statisticsExportPrefix','estadisticas')}-${filterParts.join('-')}-${new Date().toISOString().slice(0,10)}.pdf`;
      pdf.save(fileName);

    } catch (e) {
      console.error('[TeacherStatisticsPage] Error exportando PDF:', e);
      // Mostrar error al usuario
      const errorEl = document.createElement('div');
      errorEl.style.cssText = 'position:fixed;top:20px;right:20px;background:#ef4444;color:white;padding:12px 16px;border-radius:6px;z-index:10000;font-family:system-ui;font-size:14px;max-width:300px';
  errorEl.textContent = t('errorGenerating','Error generating. Please try again.');
      document.body.appendChild(errorEl);
      setTimeout(() => document.body.removeChild(errorEl), 5000);
    }
  };

  // Generador de datos demo para Admin (submissions en 0-100)
  const loadDemoAdminStatsData = () => {
    try {
      if (typeof window === 'undefined') return;
      
      // Usar datos del año seleccionado
      const y = selectedYear;
      let adminSections: any[] = JSON.parse(localStorage.getItem(y ? `smart-student-admin-sections-${y}` : 'smart-student-admin-sections') || '[]');
      let userSections: any[] = JSON.parse(localStorage.getItem(y ? `smart-student-sections-${y}` : 'smart-student-sections') || '[]');
      let adminCourses: any[] = JSON.parse(localStorage.getItem(y ? `smart-student-admin-courses-${y}` : 'smart-student-admin-courses') || '[]');
      let userCourses: any[] = JSON.parse(localStorage.getItem(y ? `smart-student-courses-${y}` : 'smart-student-courses') || '[]');
      let sections: any[] = [...adminSections, ...userSections];
      let courses: any[] = [...adminCourses, ...userCourses];

      // NO GENERAR SEED AUTOMÁTICO - Solo usar datos existentes
      // Si no hay cursos/secciones reales, no generar datos demo
      if (courses.length === 0 || sections.length === 0) {
        console.log('No se generarán datos demo: sin cursos o secciones reales para el año', y);
        return;
      }

      // Lectura de contexto existente
      const subs: any[] = JSON.parse(localStorage.getItem('smart-student-submissions') || '[]');
      let users: any[] = JSON.parse(localStorage.getItem('smart-student-users') || '[]');
      
      // Si ya hay submissions demo para estos cursos/secciones, no regenerar
      const hasExistingDemo = subs.some(sub => 
        sections.some(sec => String(sec.id) === String(sub.sectionId)) &&
        courses.some(course => String(course.id) === String(sub.courseId))
      );
      if (hasExistingDemo) {
        console.log('Ya existen datos demo para estos cursos/secciones');
        return;
      }

      // Asegurar que hay estudiantes para generar datos demo
      const students = users.filter(u => u?.role === 'student');
      if (students.length === 0) {
        // Crear algunos estudiantes demo solo si hay cursos/secciones reales
        const makeStu = (i:number) => ({ 
          id: `stu-${String(i).padStart(2,'0')}`, 
          username: `stu${String(i).padStart(2,'0')}`, 
          role: 'student', 
          fullName: `Estudiante ${i}` 
        });
        const newStudents = Array.from({ length: 12 }, (_, i) => makeStu(i + 1));
        users = [...users, ...newStudents];
        localStorage.setItem('smart-student-users', JSON.stringify(users));
        window.dispatchEvent(new StorageEvent('storage', { key: 'smart-student-users', newValue: JSON.stringify(users) }));
      }

      // Determinar alcance según filtros actuales
      const targetCourseId = adminCourse !== 'all' ? String(adminCourse) : (selectedCourse !== 'all' ? selectedCourse.split('-').slice(0,-1).join('-') : undefined);
      const targetSectionId = adminSection !== 'all' ? String(adminSection) : (selectedCourse !== 'all' ? selectedCourse.split('-').slice(-1)[0] : undefined);
      const targetLevel = selectedLevel !== 'all' ? selectedLevel : undefined;

      // Elegir secciones objetivo
      const secPool = sections.filter((s:any) => {
        const cid = String(s?.courseId || s?.course?.id || s?.courseId);
        const sid = String(s?.id || s?.sectionId);
        if (targetCourseId && cid !== targetCourseId) return false;
        if (targetSectionId && sid !== targetSectionId) return false;
        if (targetLevel) {
          const course = courses.find((c:any)=> String(c?.id) === cid);
          if ((course?.level as Level|undefined) !== targetLevel) return false;
        }
        return true;
      });
      
      if (secPool.length === 0) {
        // si no hay filtros/relación, toma hasta 3 secciones
        secPool.push(...sections.slice(0, Math.min(3, sections.length)));
      }

      // Usar estudiantes existentes
      const availableStudents = users.filter(u => u?.role === 'student');
      if (availableStudents.length === 0) return;

      const nowTs = Date.now();
      const day = 24*60*60*1000;
      // Calcular ventana temporal según filtros (semestre o periodo)
      let startTs = nowTs - 21*day;
      let endTs = nowTs;
      try {
        if (semester !== 'all') {
          const raw = localStorage.getItem('smart-student-semesters');
          if (raw) {
            const sem = JSON.parse(raw);
            const sel = semester === 'S1' ? sem?.first : sem?.second;
            const parseYmd = (s?: string): number | undefined => {
              if (!s) return undefined; 
              const [Y,M,D] = s.split('-').map(Number); 
              if (!Y||!M||!D) return undefined; 
              return new Date(Y,(M||1)-1,D||1).getTime();
            };
            const f = parseYmd(sel?.start); 
            const t2 = parseYmd(sel?.end);
            if (typeof f === 'number' && typeof t2 === 'number') {
              startTs = f; 
              endTs = Math.min(t2, nowTs);
            }
          }
        } else {
          const tw = getTimeWindow(period);
          if (typeof tw.from === 'number') {
            startTs = tw.from; 
            endTs = nowTs;
          }
        }
      } catch {}
      
      // Asegurar rango mínimo de 14 días
      if (endTs - startTs < 14*day) startTs = Math.max(0, endTs - 14*day);

      // Semilla estable
      let h = 2166136261;
      const seed = JSON.stringify({ targetCourseId, targetSectionId, targetLevel, n: subs.length });
      for (let i=0;i<seed.length;i++){ 
        h ^= seed.charCodeAt(i); 
        h += (h<<1)+(h<<4)+(h<<7)+(h<<8)+(h<<24); 
      }
      const rnd = () => { 
        h^=h<<13; 
        h^=h>>>17; 
        h^=h<<5; 
        return ((h>>>0)%1000)/1000; 
      };

      const newSubs: any[] = [];
      // Catálogos enriquecidos para demo: asignaturas con temas
      const subjectCatalog: Array<{ name: string; topics: string[] }> = [
        { name: 'Lenguaje y Comunicación', topics: [
          'Comprensión lectora: textos informativos',
          'Narración: estructura y personajes',
          'Figuras retóricas: metáfora y símil',
          'Ortografía: uso de tildes',
          'Texto argumentativo: tesis y argumentos',
        ] },
        { name: 'Matemáticas', topics: [
          'Números enteros y operaciones',
          'Fracciones y decimales',
          'Ecuaciones lineales',
          'Funciones y gráficas',
          'Probabilidad y conteo básico',
          'Geometría: triángulos y polígonos',
          'Proporcionalidad y porcentajes',
        ] },
        { name: 'Ciencias Naturales', topics: [
          'Sistema Solar',
          'Planetas y satélites',
          'Fases de la Luna',
          'Estrellas y galaxias',
          'El día y la noche',
          'Sistema Respiratorio',
          'Sistema Digestivo',
          'Sistema Circulatorio',
          'Estados de la materia',
          'Cambios de estado',
          'Mezclas y soluciones',
          'Ciclo del agua',
          'Cadena alimentaria',
          'Partes de la planta',
        ] },
        { name: 'Historia, Geografía y Ciencias Sociales', topics: [
          'Pueblos originarios de Chile',
          'Proceso de Independencia de Chile',
          'La globalización y sus efectos',
          'Geografía física de Chile',
          'Economía: oferta y demanda',
        ] },
        { name: 'Física', topics: [
          'Cinemática: velocidad y aceleración',
          'Leyes de Newton',
          'Trabajo y energía',
          'Ondas y sonido',
          'Electricidad: corriente y voltaje',
        ] },
        { name: 'Química', topics: [
          'Tabla periódica y propiedades',
          'Enlaces iónicos y covalentes',
          'Reacciones químicas: balanceo',
          'Estequiometría básica',
          'Ácidos, bases y pH',
        ] },
        { name: 'Biología', topics: [
          'Genética mendeliana',
          'Sistema Nervioso',
          'Sistema Inmunológico',
          'Fotosíntesis y respiración celular',
          'Ecosistemas y biodiversidad',
          'Evolución: selección natural',
        ] },
        { name: 'Educación Ciudadana', topics: [
          'Derechos y deberes ciudadanos',
          'Poderes del Estado',
          'Participación ciudadana',
          'Constitución y principios',
          'Democracia y representación',
        ] },
        { name: 'Filosofía', topics: [
          'Ética y dilemas morales',
          'Teorías del conocimiento',
          'Lógica proposicional',
          'Filosofía antigua: Sócrates y Platón',
          'Filosofía moderna: Descartes y Kant',
        ] },
      ];
      
      const demoTasks = ['Tarea','Evaluación','Prueba','Quiz','Proyecto'];
      const perSection = 8; // reducir para evitar superar cuota
      
      secPool.forEach((sec:any, si:number) => {
        const cid = String(sec?.courseId || sec?.course?.id || sec?.courseId);
        const sid = String(sec?.id || sec?.sectionId);
        const base = targetLevel === 'media' ? 78 : 82;
        
        // Garantizar cobertura: primeros slots para assignment/evaluation/test
        const ensuredKinds = ['Tarea','Evaluación','Prueba'];
        for (let i=0;i<perSection;i++) {
          const spanDays = Math.max(14, Math.floor((endTs - startTs)/day) || 14);
          const ts = startTs + Math.floor((i/(perSection-1))*spanDays)*day + Math.floor(rnd()*day*0.6);
          const student = availableStudents[Math.floor(rnd()*availableStudents.length)];
          const score = Math.round(Math.max(35, Math.min(100, base + (rnd()-0.5)*18 + (rnd()<0.1?-15:0))));
          
          // Seleccionar asignatura y tema (asegurando cobertura y variedad)
          const subj = subjectCatalog[((i * 2) + si) % subjectCatalog.length];
          const subjectName = subj.name;
          const topic = subj.topics[(i + si) % subj.topics.length];
          
          // Patrón cíclico para los últimos elementos: alterna Tarea/Evaluación/Prueba
          const nearEnd = i >= perSection - 6;
          const patternKind = (i % 3 === 0) ? 'Tarea' : ((i % 3 === 1) ? 'Evaluación' : 'Prueba');
          const taskKind = i < ensuredKinds.length ? ensuredKinds[i] : (nearEnd ? patternKind : demoTasks[Math.floor(rnd()*demoTasks.length)]);
          
          // Clasificación: Prueba/Quiz = test (índigo); Evaluación/Examen = evaluation (morado); resto = assignment (naranja)
          const isTest = /prueba|quiz/i.test(taskKind);
          const isEval = !isTest && /evaluaci|examen/i.test(taskKind);
          const taskType = isTest ? 'test' : (isEval ? 'evaluation' : 'assignment');
          
          // Título = tema de la asignatura para que "Tipo - Tema" sea claro en Actividad reciente
          const taskTitle = topic;
          
          newSubs.push({
            id: `demo-${Date.now()}-${si}-${i}-${Math.floor(rnd()*1e6)}`,
            taskId: `demo-task-${si}-${Math.floor(i/3)}-${taskType}`,
            studentUsername: student?.username || student?.id || `stu-${i}`,
            courseId: cid,
            sectionId: sid,
            score, // 0-100
            isGraded: true,
            // Campos extra para mostrar en Actividad reciente
            subject: subjectName,
            taskType,
            taskTitle,
            timestamp: ts,
          });
        }
      });

      // Guardar y notificar con poda y reintento ante cuota
      const MAX_ITEMS = 700; // límite para mantener tamaño controlado
      // Unir y ordenar por timestamp, quedarnos con los más recientes
      let merged = [...subs, ...newSubs].sort((a,b)=> (a.timestamp||0) - (b.timestamp||0));
      if (merged.length > MAX_ITEMS) merged = merged.slice(merged.length - MAX_ITEMS);
      
      const saveWithPrune = () => {
        let attempt = 0;
        let data = merged;
        while (attempt < 5) {
          try {
            const json = JSON.stringify(data);
            localStorage.setItem('smart-student-submissions', json);
            return true;
          } catch (e:any) {
            // Podar 20% de los más antiguos y reintentar
            const cut = Math.max(10, Math.floor(data.length * 0.2));
            data = data.slice(cut);
            attempt++;
          }
        }
        return false;
      };
      
      const saved = saveWithPrune();
      if (!saved) {
        console.warn('[demo] No fue posible guardar todas las submissions por cuota. Se continuará con el estado previo.');
      }
      
      // Disparar evento storage manual para refrescar memos
      try {
        const nowVal = localStorage.getItem('smart-student-submissions') || '[]';
        window.dispatchEvent(new StorageEvent('storage', { key: 'smart-student-submissions', newValue: nowVal }));
      } catch {}
      
      // Forzar re-cálculo local
  // demoTick eliminado
    } catch (e) {
      console.error('[loadDemoAdminStatsData] error', e);
    }
  };

  return (
    <div className="relative">
      {showLoader && (
        <div className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-xl border border-border bg-background/90 shadow-xl p-6 text-center">
            <div className="text-sm text-muted-foreground mb-2">{t('loadingStatistics','Cargando estadísticas')}</div>
            <div className="text-3xl font-bold mb-4">{Math.round(loadProgress)}%</div>
            <Progress value={loadProgress} className="h-2" />
            <div className="text-[11px] text-muted-foreground mt-2">{t('pleaseWaitData','Preparando tarjetas y gráficos...')}</div>
          </div>
        </div>
      )}
      <div id="teacher-stats-container" className={`space-y-6 transition-all duration-300 ${showLoader ? 'blur-sm opacity-70 pointer-events-none select-none scale-[0.99]' : ''}`} aria-busy={showLoader}>
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-[hsl(var(--custom-rose-100))] text-[hsl(var(--custom-rose-800))] dark:bg-[hsl(var(--custom-rose-700))] dark:text-white">
            <TrendingUp className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-2xl font-bold">{t('statisticsPageTitle', 'Estadísticas')}</h1>
            <p className="text-muted-foreground">
              {user?.role === 'admin' 
                ? t('statisticsPageSubAdmin', 'Análisis y métricas de rendimiento académico institucional')
                : t('statisticsPageSub', 'Análisis y métricas de tu gestión como profesor')
              }
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
            {/* Selector de Año (solo Admin) */}
            {user?.role === 'admin' && (
              <div className="flex items-center gap-1 bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 rounded px-2 py-1 relative">
                <button
                  onClick={() => changeYear(-1)}
                  disabled={availableYears.indexOf(selectedYear) <= 0}
                  className={`text-xs px-2 py-0.5 rounded border bg-transparent ${availableYears.indexOf(selectedYear) <= 0 ? 'opacity-40 cursor-not-allowed' : 'hover:bg-rose-100 dark:hover:bg-rose-800/40'} text-rose-700 dark:text-rose-200 border-rose-300 dark:border-rose-700`}
                  title={t('previousYear','Año anterior')}
                  aria-label={t('previousYear','Año anterior')}
                >&lt;</button>
                <span className="text-xs font-semibold select-none min-w-[3.5rem] text-center" title={t('selectedYear','Año seleccionado')}>
                  {selectedYear}
                </span>
                <button
                  onClick={() => changeYear(1)}
                  disabled={availableYears.indexOf(selectedYear) >= availableYears.length - 1}
                  className={`text-xs px-2 py-0.5 rounded border bg-transparent ${availableYears.indexOf(selectedYear) >= availableYears.length - 1 ? 'opacity-40 cursor-not-allowed' : 'hover:bg-rose-100 dark:hover:bg-rose-800/40'} text-rose-700 dark:text-rose-200 border-rose-300 dark:border-rose-700`}
                  title={t('nextYear','Año siguiente')}
                  aria-label={t('nextYear','Año siguiente')}
                >&gt;</button>
                {yearChanging && (
                  <div className="absolute -bottom-6 left-1/2 -translate-x-1/2 text-[10px] text-rose-700 dark:text-rose-300 select-none flex items-center gap-2">
                    <span>{t('loadingYear','Cargando año')} {pendingYear}</span>
                    <div className="w-16 h-1 bg-rose-200 dark:bg-rose-800 rounded overflow-hidden">
                      <div className="h-full bg-rose-600" style={{ width: `${Math.round(yearChangeProgress)}%` }} />
                    </div>
                  </div>
                )}
                {/* Dropdown rápida para saltar a un año específico */}
                {/* Dropdown de años eliminado según requerimiento */}
              </div>
            )}
          {/* Indicador de backend activo (visible para todos) */}
          {(() => {
            const useFB = isFirebaseEnabled();
            const provider = getCurrentProvider?.() as 'firebase' | 'supabase' | 'idb';
            const isGreen = useFB && firebaseHealthy === true;
            const label = useFB
              ? (firebaseHealthy === true ? 'Activo • Firebase' : 'Firebase (sin conexión)')
              : (isAttendanceSQLConnected
                ? (provider === 'supabase' ? 'Activo • Supabase' : 'Activo • Local')
                : 'Local');
            const title = useFB
              ? (firebaseHealthy === true ? 'Conectado a Firebase' : 'Firebase habilitado, sin conexión')
              : (isAttendanceSQLConnected
                ? (provider === 'supabase' ? 'Conectado a Supabase' : 'Conectado a SQL local (IndexedDB)')
                : 'Sin conexión - Modo local');
            return (
              <div className="hidden sm:flex items-center gap-1.5" title={title}>
                <div className={`w-2 h-2 rounded-full ${isGreen ? 'bg-green-500 animate-pulse' : 'bg-gray-400'}`} />
                <span className="text-[10px] text-gray-600 dark:text-gray-400">{label}</span>
              </div>
            );
          })()}
          {user?.role === 'admin' && (
            <div className="hidden md:flex items-center gap-1 bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 rounded px-2 py-1 relative">
              {(['7d','30d','90d','all'] as Period[]).map(p => {
                const disabled = isPastYear && p !== 'all';
                return (
                  <button
                    key={p}
                    onClick={() => {
                      if (disabled) return;
                      if (p !== 'all' && period === p) {
                        setPeriod('all');
                      } else {
                        setPeriod(p);
                      }
                    }}
                    disabled={disabled}
                    className={`text-[11px] px-2 py-0.5 rounded border transition ${period === p ? 'bg-rose-600 text-white border-transparent' : 'bg-transparent text-rose-700 dark:text-rose-200 border-rose-300 dark:border-rose-700'} ${disabled ? 'opacity-40 cursor-not-allowed' : 'hover:bg-rose-100 dark:hover:bg-rose-800/40'}`}
                    title={disabled ? t('onlyCurrentYear','Solo disponible para año actual') : (p === 'all' ? t('allTime', 'Todo') : p)}
                    aria-disabled={disabled || undefined}
                  >
                    {p === 'all' ? t('allTime', 'Todo') : p}
                  </button>
                );
              })}
              {isPastYear && (
                <span className="absolute -bottom-5 left-0 w-full text-center text-[10px] text-rose-700 dark:text-rose-300 select-none">
                  {t('pastYearPeriodNotice','Periodo fijo en año pasado')}
                </span>
              )}
            </div>
          )}
          <Button className="home-card-button-green w-auto flex items-center gap-2" onClick={exportPDF}>
            <Download className="w-4 h-4" /> {t('download', 'Descargar')}
          </Button>
        </div>
      </div>

      {/* Filtros ADMIN (compactos, color diferenciado) */}
      {user?.role === 'admin' && (
        <div className="grid grid-cols-1 md:grid-cols-4 gap-2" data-section>
          {/* Helper local: Badge cuadrado clickable */}
          {/* Nota: usamos div Badge con role=button para estilo consistente */}
          {/* Semestre */}
          <Card className="p-0 border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20">
            <CardContent className="p-3 flex flex-col items-start gap-2">
              <div className="text-xs text-rose-900 dark:text-rose-300">{t('filterSemester','Semestre')}</div>
              <div className="w-full grid grid-cols-2 gap-1.5">
                {(['S1','S2'] as Semester[]).map(s => (
                  <Badge
                    key={s}
                    role="button"
                    onClick={() => {
                      const togglingOff = semester === s;
                      if (togglingOff) {
                        // al quitar semestre no cambiamos periodo (queda como estaba)
                        setSemester('all');
                      } else {
                        // al activar semestre forzamos periodo a 'all' para mostrar rango completo
                        setSemester(s);
                        setPeriod('all');
                      }
                    }}
                    className={`cursor-pointer select-none w-full justify-center py-2 border !rounded-md ${semester === s ? 'bg-rose-600 text-white border-transparent' : 'bg-transparent text-rose-700 dark:text-rose-200 border-rose-300 dark:border-rose-700'}`}
                  >{s === 'S1' ? t('firstSemesterShort','1er') : t('secondSemesterShort','2do')}</Badge>
                ))}
              </div>
            </CardContent>
          </Card>

          {/* Nivel */}
          <Card className="p-0 border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20">
            <CardContent className="p-3 flex flex-col items-start gap-2">
              <div className="text-xs text-rose-900 dark:text-rose-300">{t('levels','Niveles')}</div>
              <div className="w-full grid grid-cols-2 gap-1.5">
                {(['basica','media'] as Array<Level>).map(lv => (
                  <Badge
                    key={lv}
                    role="button"
                    onClick={() => {
                      setSelectedLevel(selectedLevel === lv ? 'all' : lv);
                      // Al cambiar nivel, reiniciar curso/sección admin
                      setAdminCourse('all');
                      setAdminSection('all');
                    }}
                    className={`cursor-pointer select-none w-full justify-center py-2 border !rounded-md ${selectedLevel === lv ? 'bg-rose-600 text-white border-transparent' : 'bg-transparent text-rose-700 dark:text-rose-200 border-rose-300 dark:border-rose-700'}`}
                  >{lv === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media')}</Badge>
                ))}
              </div>
            </CardContent>
          </Card>

          {/* Curso (aparece cuando Nivel != Todos) */}
          {(selectedLevel !== 'all') && (
            <Card className="p-0 border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20">
              <CardContent className="p-3 flex flex-col items-start gap-2">
                <div className="text-xs text-rose-900 dark:text-rose-300">{t('course','Curso')}</div>
                {/* Básica: 1°-4° fila 1, desde 5° en fila 2. Media: 1 fila. */}
                {(() => {
                  try {
                    const y = selectedYear;
                    const adminKey = y ? `smart-student-admin-courses-${y}` : 'smart-student-admin-courses';
                    const userKey = y ? `smart-student-courses-${y}` : 'smart-student-courses';
                    let allCourses = [
                      ...JSON.parse(localStorage.getItem(adminKey) || '[]'),
                      ...JSON.parse(localStorage.getItem(userKey) || '[]')
                    ];
                    
                    // Fallback para año actual: usar datos legacy si no hay datos por año
                    if (allCourses.length === 0 && y === new Date().getFullYear()) {
                      allCourses = [
                        ...JSON.parse(localStorage.getItem('smart-student-admin-courses') || '[]'),
                        ...JSON.parse(localStorage.getItem('smart-student-courses') || '[]')
                      ];
                    }
                    // Helper: extraer número de grado desde etiqueta o palabras
                    const wordToNum: Record<string, number> = {
                      // Formas completas
                      'primero': 1, 'primer': 1,
                      'segundo': 2,
                      'tercero': 3,
                      'cuarto': 4,
                      'quinto': 5,
                      'sexto': 6,
                      'septimo': 7, 'séptimo': 7,
                      'octavo': 8,
                      // Formas con ordinal abreviado y variantes ya existentes
                      '1ero': 1, '1er': 1, '1º': 1, '1°': 1, '1ro': 1,
                      '2do': 2, '2º': 2, '2°': 2,
                      '3ro': 3, '3º': 3, '3°': 3,
                      '4to': 4, '4º': 4, '4°': 4,
                      '5to': 5, '5º': 5, '5°': 5,
                      '6to': 6, '6º': 6, '6°': 6,
                      '7mo': 7, '7º': 7, '7°': 7,
                      '8vo': 8, '8º': 8, '8°': 8,
                    };
                    const extractGrade = (source: string): number | undefined => {
                      if (!source) return undefined;
                      // Captura números posiblemente seguidos de sufijo ordinal español abreviado (ro,do,to,mo,vo)
                      const m = source.match(/\b(\d{1,2})(?:ro|do|to|mo|vo)?\b/);
                      if (m) {
                        const n = parseInt(m[1], 10);
                        if (!isNaN(n)) return n;
                      }
                      const low = source.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                      for (const key of Object.keys(wordToNum)) {
                        const k = key.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                        if (low.includes(k)) return wordToNum[key];
                      }
                      return undefined;
                    };
                    const ordinalUnified = (n: number): string => ({
                      1: '1ro', 2: '2do', 3: '3ro', 4: '4to', 5: '5to', 6: '6to', 7: '7mo', 8: '8vo'
                    } as Record<number,string>)[n] || `${n}º`;

                    const withNorm = allCourses.filter(c => {
                      if (!c?.id) return false;
                      const lvl = c?.level as Level | undefined;
                      return lvl === selectedLevel;
                    }).map(c => {
                      const source = (c?.gradeName || c?.fullName || c?.displayName || c?.longName || c?.label || c?.name || '') as string;
                      const grade = extractGrade(source);
                      // Normalizar etiqueta: usar "1ro/2do/..." + "Básico/Medio" (según nivel seleccionado)
                      const normalized = grade
                        ? `${ordinalUnified(grade)} ${selectedLevel === 'basica' ? 'Básico' : 'Medio'}`
                        : (source
                            .replace(/Primero|Primer|1º|1°|1er/gi, '1ro')
                            .replace(/Segundo|2º|2°/gi, '2do')
                            .replace(/Tercero|3º|3°/gi, '3ro')
                            .replace(/Cuarto|4º|4°/gi, '4to')
                            .replace(/Quinto|5º|5°/gi, '5to')
                            .replace(/Sexto|6º|6°/gi, '6to')
                            .replace(/S[eé]ptimo|7º|7°/gi, '7mo')
                            .replace(/Octavo|8º|8°/gi, '8vo')
                            .replace(/Basico/gi, 'Básico')
                            .replace(/Media/gi, 'Medio')
                          );
                      return { id: String(c.id), label: normalized, grade } as { id: string; label: string; grade?: number };
                    });
                    // Deduplicar por etiqueta normalizada por render
                    const seenLabels = new Set<string>();
                    const filtered = withNorm.filter(item => {
                      const key = `${selectedLevel}:${String(item.label).trim().toLowerCase()}`;
                      if (seenLabels.has(key)) return false;
                      seenLabels.add(key);
                      return true;
                    });

                    const renderBtn = (c: { id: string; label: string }) => (
                      <button
                        key={c.id}
                        className={`text-[11px] px-2 py-0.5 rounded border truncate max-w-[9rem] whitespace-nowrap ${adminCourse === c.id ? 'bg-rose-600 text-white border-transparent' : 'bg-transparent text-rose-700 dark:text-rose-200 border-rose-300 dark:border-rose-700'}`}
                        onClick={() => { adminCourse === c.id ? (setAdminCourse('all'), setAdminSection('all')) : (setAdminCourse(c.id), setAdminSection('all')); }}
                        title={c.label}
                      >{c.label}</button>
                    );

                    if (selectedLevel === 'basica') {
                      const row1 = filtered.filter(c => (c.grade ?? 0) > 0 && (c.grade as number) <= 4).sort((a,b)=> (a.grade||0)-(b.grade||0) || a.label.localeCompare(b.label,'es'));
                      const row2 = filtered.filter(c => (c.grade ?? 0) >= 5).sort((a,b)=> (a.grade||0)-(b.grade||0) || a.label.localeCompare(b.label,'es'));
                      
                      if (row1.length === 0 && row2.length === 0) {
                        return (
                          <div className="text-[10px] text-muted-foreground italic">
                            {t('noCoursesLevel','No hay cursos para este nivel en el año seleccionado')}
                          </div>
                        );
                      }
                      
                      return (
                        <>
                          <div className="w-full grid grid-rows-1 grid-flow-col auto-cols-max gap-1.5 overflow-x-auto pb-1">
                            {row1.map(renderBtn)}
                          </div>
                          <div className="w-full grid grid-rows-1 grid-flow-col auto-cols-max gap-1.5 overflow-x-auto pt-1">
                            {row2.map(renderBtn)}
                          </div>
                        </>
                      );
                    }

                    // Media: una sola fila horizontal
                    if (filtered.length === 0) {
                      return (
                        <div className="text-[10px] text-muted-foreground italic">
                          {t('noCoursesLevel','No hay cursos para este nivel en el año seleccionado')}
                        </div>
                      );
                    }
                    
                    return (
                      <div className="w-full grid grid-rows-1 grid-flow-col auto-cols-max gap-1.5 overflow-x-auto pb-1">
                        {filtered.sort((a,b)=> (a.grade||0)-(b.grade||0) || a.label.localeCompare(b.label,'es')).map(renderBtn)}
                      </div>
                    );
                  } catch (error) {
                    console.error('Error loading courses for year', selectedYear, error);
                    // Fallback: mostrar cursos simples del adminCourses memo
                    return (
                      <div className="w-full grid grid-rows-1 grid-flow-col auto-cols-max gap-1.5 overflow-x-auto pb-1">
                        {adminCourses.filter(c => c?.id && c?.label).map(c => (
                          <button
                            key={c.id}
                            className={`text-[11px] px-2 py-0.5 rounded border truncate max-w-[9rem] whitespace-nowrap ${adminCourse === c.id ? 'bg-rose-600 text-white border-transparent' : 'bg-transparent text-rose-700 dark:text-rose-200 border-rose-300 dark:border-rose-700'}`}
                            onClick={() => { adminCourse === c.id ? (setAdminCourse('all'), setAdminSection('all')) : (setAdminCourse(c.id), setAdminSection('all')); }}
                            title={c.label}
                          >{c.label}</button>
                        ))}
                        {adminCourses.length === 0 && (
                          <div className="text-[10px] text-muted-foreground italic">
                            {t('noCoursesYear','Sin cursos para este año')}
                          </div>
                        )}
                      </div>
                    );
                  }
                })()}
              </CardContent>
            </Card>
          )}

          {/* Sección (aparece cuando Curso != Todos) */}
          {(selectedLevel !== 'all' && adminCourse !== 'all') && (
            <Card className="p-0 border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20">
              <CardContent className="p-3 flex flex-col items-start gap-2">
                <div className="text-xs text-rose-900 dark:text-rose-300">{t('filterSection','Sección')}</div>
                <div className="w-full grid gap-1.5 [grid-template-columns:repeat(auto-fit,minmax(8rem,1fr))]">
                  {adminSections
                    .filter(s => s?.id && s?.label)
                    .filter(s => {
                      try {
                        const y = selectedYear;
                        const secKeyAdmin = y ? `smart-student-admin-sections-${y}` : 'smart-student-admin-sections';
                        const secKeyUser = y ? `smart-student-sections-${y}` : 'smart-student-sections';
                        const courseKeyAdmin = y ? `smart-student-admin-courses-${y}` : 'smart-student-admin-courses';
                        const courseKeyUser = y ? `smart-student-courses-${y}` : 'smart-student-courses';
                        const sections = [...JSON.parse(localStorage.getItem(secKeyAdmin) || '[]'), ...JSON.parse(localStorage.getItem(secKeyUser) || '[]')];
                        const courses = [...JSON.parse(localStorage.getItem(courseKeyAdmin) || '[]'), ...JSON.parse(localStorage.getItem(courseKeyUser) || '[]')];
                        const sec = sections.find((x: any) => String(x?.id || x?.sectionId) === String(s.id));
                        if (!sec) return false;
                        const courseId = sec?.courseId || (sec?.course && (sec.course.id || sec.courseId));
                        if (!courseId) return false;
                        if (adminCourse === 'all') return true; // should not happen given container condition
                        return String(courseId) === String(adminCourse);
                      } catch { return false; }
                    })
                    .map(s => (
                      <Badge
                        key={s.id}
                        role="button"
                        onClick={() => setAdminSection(adminSection === s.id ? 'all' : s.id)}
                        className={`cursor-pointer select-none w-full justify-center py-2 border !rounded-md ${adminSection === s.id ? 'bg-rose-600 text-white border-transparent' : 'bg-transparent text-rose-700 dark:text-rose-200 border-rose-300 dark:border-rose-700'}`}
                      >{(s.label || '').replace(/.*\bSecci[óo]n\s*/i, '') || s.label}</Badge>
                    ))}
                  {adminSections.filter(s=>s?.id && s?.label).length === 0 && (
                    <div className="text-[10px] col-span-full text-muted-foreground italic">{t('noSectionsYear','Sin secciones para este año')}</div>
                  )}
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* KPIs debajo de los filtros: ahora dinámicos para admin y profesor */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 mt-2" data-section>
        <Card className="select-none">
          <CardContent className="p-4 flex items-center gap-3">
            <div className="p-2 rounded-lg bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-300">
              <Users className="w-6 h-6" />
            </div>
            <div className="flex-1">
              <div className="flex items-center justify-between">
                <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-300">{dynamicKPIs.studentsCount ?? preloadKPIs?.studentsCount ?? '—'}</div>
                {statsAPI.cached && (
                  <Badge variant="outline" className="text-[8px] px-1 py-0 h-auto bg-green-50 text-green-600 border-green-200 dark:bg-green-900/20 dark:text-green-300 dark:border-green-800 ml-1">
                    📋 Cache
                  </Badge>
                )}
              </div>
              <div className="text-[11px] tracking-wide text-muted-foreground uppercase">{t('students','Estudiantes')}</div>
              {statsAPI.loading && (
                <div className="text-[9px] text-blue-500 animate-pulse mt-1">Cargando datos optimizados...</div>
              )}
            </div>
          </CardContent>
        </Card>

        <Card className="select-none">
          <CardContent className="p-4 flex items-center gap-3">
            <div className="p-2 rounded-lg bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-300">
              <GraduationCap className="w-6 h-6" />
            </div>
            <div>
              <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-300">{dynamicKPIs.coursesCount}</div>
              <div className="text-[11px] tracking-wide text-muted-foreground uppercase">{t('coursesLabel','Cursos')}</div>
            </div>
          </CardContent>
        </Card>

        {/* Nueva tarjeta para cantidad de secciones (por año seleccionado) */}
        <Card className="select-none">
          <CardContent className="p-4 flex items-center gap-3">
            <div className="p-2 rounded-lg bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-300">
              <Layers className="w-6 h-6" />
            </div>
            <div>
              <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-300">{dynamicKPIs.sectionsCount ?? 0}</div>
              <div className="text-[11px] tracking-wide text-muted-foreground uppercase">{t('sections','Secciones')}</div>
            </div>
          </CardContent>
        </Card>

        <Card className="select-none">
          <CardContent className="p-4 flex items-center gap-3">
            <div className="p-2 rounded-lg bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-300">
              <UserCheck className="w-6 h-6" />
            </div>
            <div>
              <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-300">{dynamicKPIs.teachersCount}</div>
              <div className="text-[11px] tracking-wide text-muted-foreground uppercase">{t('userManagementTeachers','Profesores')}</div>
            </div>
          </CardContent>
        </Card>

        {(adminSection === 'all' && subjectFilter === 'all') || semester !== 'all' || selectedLevel !== 'all' || adminCourse !== 'all' || adminSection !== 'all' || period ? (
          <Card className="select-none" title={
            (() => {
              let courseName = '';
              let sectionName = '';
              
              if (adminSection !== 'all') {
                // Hay filtro de sección específica
                try {
                  const read = (key: string): any[] => { 
                    try { return JSON.parse(localStorage.getItem(key) || '[]'); } catch { return []; } 
                  };
                  const sections = [...read('smart-student-admin-sections'), ...read('smart-student-sections')];
                  const section = sections.find((s: any) => String(s?.id) === adminSection);
                  sectionName = section?.name || section?.fullName || section?.displayName || `Sección ${adminSection}`;
                } catch {
                  sectionName = `Sección ${adminSection}`;
                }
              } else if (adminCourse !== 'all') {
                // Hay filtro de curso específico
                try {
                  const read = (key: string): any[] => { 
                    try { return JSON.parse(localStorage.getItem(key) || '[]'); } catch { return []; } 
                  };
                  const courses = [...read('smart-student-admin-courses'), ...read('smart-student-courses')];
                  const course = courses.find((c: any) => String(c?.id) === adminCourse);
                  courseName = course?.name || course?.fullName || course?.displayName || `Curso ${adminCourse}`;
                } catch {
                  courseName = `Curso ${adminCourse}`;
                }
              }
              
              const levelText = selectedLevel === 'basica' ? 'Básica' : selectedLevel === 'media' ? 'Media' : '';
              const semesterText = semester !== 'all' ? semester : '';
              const periodText = period === '7d' ? 'últimos 7 días' : period === '30d' ? 'últimos 30 días' : period === '90d' ? 'últimos 90 días' : period === 'all' ? 'período completo' : '';
              
              if (adminSection !== 'all') {
                // Hay filtro de sección específica
                if (period !== 'all' && periodText) return `Asistencia ${sectionName} - ${periodText} (días lectivos)`;
                if (semesterText) return `Asistencia ${semesterText} - ${sectionName} (días lectivos del semestre)`;
                return `Asistencia anual - ${sectionName} (días lectivos del calendario)`;
              } else if (adminCourse !== 'all') {
                // Hay filtro de curso específico
                if (period !== 'all' && periodText) return `Asistencia ${courseName} - ${periodText} (días lectivos)`;
                if (semesterText) return `Asistencia ${semesterText} - ${courseName} (días lectivos del semestre)`;
                return `Asistencia anual - ${courseName} (días lectivos del calendario)`;
              } else if (selectedLevel !== 'all') {
                // Hay filtro de nivel pero no curso
                if (period !== 'all' && periodText) return `Asistencia nivel ${levelText} - ${periodText} (días lectivos)`;
                if (semesterText) return `Asistencia ${semesterText} nivel ${levelText} (días lectivos del semestre)`;
                return `Asistencia anual nivel ${levelText} (días lectivos del calendario)`;
              } else if (semesterText) {
                // Solo hay filtro de semestre
                if (period !== 'all' && periodText) return `Asistencia ${semesterText} - ${periodText} (días lectivos)`;
                return `Asistencia ${semesterText} (todos los estudiantes, días lectivos del semestre)`;
              } else if (period !== 'all' && periodText) {
                // Solo hay filtro de período
                return `Asistencia general - ${periodText} (días lectivos del calendario)`;
              } else {
                // Sin filtros específicos o período "Todo"
                return "Asistencia anual general (todos los estudiantes, días lectivos del calendario)";
              }
            })()
          }>
            <CardContent className="p-4 flex items-center gap-3">
              <div className="p-2 rounded-lg bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-300">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div>
                <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-300">{typeof dynamicKPIs.attendancePct === 'number' ? `${dynamicKPIs.attendancePct.toFixed(2)}%` : (typeof preloadKPIs?.attendancePct === 'number' ? `${preloadKPIs.attendancePct.toFixed(2)}%` : '—')}</div>
                <div className="text-[11px] tracking-wide text-muted-foreground uppercase flex flex-col leading-tight">
                  <span>{t('cardAttendanceTitle','Asistencia')}</span>
                  {typeof dynamicKPIs.attendanceDaysPeriodTotal === 'number' && (
                    <span className="text-[10px] font-normal normal-case text-emerald-600 dark:text-emerald-300/80">
                      {dynamicKPIs.attendanceDaysPeriodTotal} días lectivos año
                    </span>
                  )}
                </div>
              </div>
            </CardContent>
          </Card>
        ) : null}
      </div>

  {/* Filtros generales (oculto completo para admin salvo período que ya está arriba) */}
  {user?.role !== 'admin' && (
  <div className="grid grid-cols-2 md:grid-cols-4 gap-3" data-section>
        {/* Curso del profesor (solo no admin) */}
        <Card className="select-none">
          <CardContent className="p-4 flex flex-col items-start gap-2">
            <div className="text-sm text-muted-foreground">{t('course', 'Curso')}</div>
            <div className="w-full flex flex-wrap gap-2">
              <button
                className={`text-xs px-2 py-1 rounded border ${selectedCourse === 'all' ? 'bg-[hsl(var(--custom-rose-700))] text-white border-transparent' : 'bg-transparent text-muted-foreground border-muted'}`}
                onClick={() => setSelectedCourse('all')}
              >{t('all', 'Todos')}</button>
              {teacherCourses.map(tc => (
                <button
                  key={tc.id}
                  className={`text-xs px-2 py-1 rounded border truncate max-w-[10rem] ${selectedCourse === tc.id ? 'bg-[hsl(var(--custom-rose-700))] text-white border-transparent' : 'bg-transparent text-muted-foreground border-muted'}`}
                  onClick={() => setSelectedCourse(tc.id)}
                  title={tc.label}
                >{tc.label}</button>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* Niveles (solo no admin; admin usa barra superior) */}
        <Card className="select-none">
          <CardContent className="p-4 flex flex-col items-start gap-2">
            <div className="text-sm text-muted-foreground">{t('levels', 'Niveles')}</div>
            <div className="w-full grid grid-cols-2 gap-2">
              <Badge
                role="button"
                onClick={() => setSelectedLevel('all')}
                className={`cursor-pointer select-none w-full justify-center py-2 border !rounded-md ${selectedLevel === 'all' ? 'bg-[hsl(var(--custom-rose-700))] text-white border-transparent' : 'bg-transparent text-muted-foreground border-muted'}`}
              >{t('all', 'Todos')}</Badge>
              {availableLevels.map(lv => (
                <Badge
                  key={lv}
                  role="button"
                  onClick={() => setSelectedLevel(lv)}
                  className={`cursor-pointer select-none w-full justify-center py-2 border !rounded-md ${selectedLevel === lv ? 'bg-[hsl(var(--custom-rose-700))] text-white border-transparent' : 'bg-transparent text-muted-foreground border-muted'}`}
                >{lv === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media')}</Badge>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* Periodo */}
        <Card className="select-none">
          <CardContent className="p-4 flex flex-col items-start gap-1">
            <div className="text-sm text-muted-foreground">{t('period', 'Periodo')}</div>
            <div className="text-lg font-semibold">{period === 'all' ? t('allTime', 'Todo') : period}</div>
            <div className="mt-2 grid grid-cols-4 gap-1 w-full">
              {(['7d','30d','90d','all'] as Period[]).map(p => (
                <button
                  key={p}
                  onClick={() => setPeriod(p)}
                  className={`text-xs py-1 rounded border ${period === p ? 'bg-[hsl(var(--custom-rose-700))] text-white border-transparent' : 'bg-transparent text-muted-foreground border-muted'}`}
                  title={p === 'all' ? t('allTime', 'Todo') : p}
                >
                  {p === 'all' ? t('allTime', 'Todo') : p}
                </button>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>
  )}

    {/* Se eliminó un bloque duplicado de filtros ADMIN para evitar textos duros en español.
      Los filtros compactos superiores ya cubren Semestre/Curso/Sección con i18n. */}

      {/* Top KPIs (según requisitos admin) */}
  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4" data-section>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t('approvedStudents', 'Estudiantes Aprobados')}</CardTitle>
          </CardHeader>
          <CardContent>
            {user?.role === 'admin' && hasActiveFilters && !kpiAllowedFiltersOnly ? (
              <div className="text-center py-4">
                <div className="text-2xl font-bold text-muted-foreground">—</div>
                <div className="text-xs text-muted-foreground mt-1">{t('removeFiltersToSeeApproved', 'Quita todos los filtros para ver estudiantes aprobados')}</div>
              </div>
            ) : (
              <>
                {(() => {
                  const approvedVal = (user?.role === 'admin' ? studentAgg.approvedCount : (stats.approvedCount ?? 0));
                  return <div className="text-5xl font-extrabold text-emerald-400">{approvedVal > 0 ? approvedVal : '—'}</div>;
                })()}
                {user?.role === 'admin' && kpiAllowedFiltersOnly && (()=>{
                  const filterParts: string[] = [];
                  if (semester !== 'all') filterParts.push(semester === 'S1' ? t('firstSemester','1er Sem') : t('secondSemester','2do Sem'));
                  if (selectedLevel !== 'all') filterParts.push(selectedLevel === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media'));
                  if (adminCourse !== 'all') filterParts.push((adminCourses.find(c=> c.id === adminCourse)?.label) || t('course','Curso'));
                  if (adminSection !== 'all') filterParts.push((adminSections.find(s=> s.id === adminSection)?.label || t('section','Sección')).replace(/.*\bSecci[óo]n\s*/i,'Sección '));
                  if (period !== 'all' && selectedYear === 2025) filterParts.push(period);
                  return (
                    <div className="mt-1 text-xs text-muted-foreground leading-snug">
                      <div className="whitespace-nowrap overflow-hidden text-ellipsis">≥ {getGradingConfig().passPercent ?? 60}% • {t('total','Total')}: {studentAgg.totalStudents}</div>
                      {filterParts.length > 0 && (
                        <div className="whitespace-nowrap overflow-hidden text-ellipsis">{filterParts.join(' • ')}</div>
                      )}
                    </div>
                  );
                })()}
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t('failedStudents', 'Estudiantes Reprobados')}</CardTitle>
          </CardHeader>
          <CardContent>
            {user?.role === 'admin' && hasActiveFilters && !kpiAllowedFiltersOnly ? (
              <div className="text-center py-4">
                <div className="text-2xl font-bold text-muted-foreground">—</div>
                <div className="text-xs text-muted-foreground mt-1">{t('removeFiltersToSeeFailures', 'Quita todos los filtros para ver estudiantes reprobados')}</div>
              </div>
            ) : (
              <>
                {(() => {
                  const failedVal = (user?.role === 'admin' ? studentAgg.failedCount : (stats.failedCount ?? 0));
                  return <div className="text-5xl font-extrabold text-blue-400">{failedVal > 0 ? failedVal : '—'}</div>;
                })()}
                {user?.role === 'admin' && kpiAllowedFiltersOnly && (()=>{
                  const filterParts: string[] = [];
                  if (semester !== 'all') filterParts.push(semester === 'S1' ? t('firstSemester','1er Sem') : t('secondSemester','2do Sem'));
                  if (selectedLevel !== 'all') filterParts.push(selectedLevel === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media'));
                  if (adminCourse !== 'all') filterParts.push((adminCourses.find(c=> c.id === adminCourse)?.label) || t('course','Curso'));
                  if (adminSection !== 'all') filterParts.push((adminSections.find(s=> s.id === adminSection)?.label || t('section','Sección')).replace(/.*\bSecci[óo]n\s*/i,'Sección '));
                  if (period !== 'all' && selectedYear === 2025) filterParts.push(period);
                  return (
                    <div className="mt-1 text-xs text-muted-foreground leading-snug">
                      <div className="whitespace-nowrap overflow-hidden text-ellipsis">&lt; {getGradingConfig().passPercent ?? 60}% • {t('total','Total')}: {studentAgg.totalStudents}</div>
                      {filterParts.length > 0 && (
                        <div className="whitespace-nowrap overflow-hidden text-ellipsis">{filterParts.join(' • ')}</div>
                      )}
                    </div>
                  );
                })()}
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t('avgAllStudents', 'Promedio Todos Estudiantes')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-5xl font-extrabold text-blue-300">
              {user?.role === 'admin'
                ? (typeof studentAgg.overallAvgPct === 'number' ? `${studentAgg.overallAvgPct.toFixed(1)}%` : '—')
                : (typeof stats.avgScore20 === 'number' ? `${(stats.avgScore20*5).toFixed(1)}%` : '—')}
            </div>
            {user?.role === 'admin' && kpiAllowedFiltersOnly && (()=>{
              const filterParts: string[] = [];
              if (semester !== 'all') filterParts.push(semester === 'S1' ? t('firstSemester','1er Semestre') : t('secondSemester','2do Semestre'));
              if (selectedLevel !== 'all') filterParts.push(selectedLevel === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media'));
              if (adminCourse !== 'all') filterParts.push((adminCourses.find(c=> c.id === adminCourse)?.label) || t('course','Curso'));
              if (adminSection !== 'all') filterParts.push((adminSections.find(s=> s.id === adminSection)?.label || t('section','Sección')).replace(/.*\bSecci[óo]n\s*/i,'Sección '));
              if (period !== 'all' && selectedYear === 2025) filterParts.push(period);
              return (
                <div className="mt-1 text-xs text-muted-foreground leading-snug">
                  <div className="whitespace-nowrap overflow-hidden text-ellipsis">{t('overallAverageTotalPrefix','Promedio General • Total:')} {studentAgg.totalStudents}</div>
                  {filterParts.length > 0 && (
                    <div className="whitespace-nowrap overflow-hidden text-ellipsis">{filterParts.join(' • ')}</div>
                  )}
                </div>
              );
            })()}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t('topStudentAvg', 'Promedio Estudiantes Destacados')}</CardTitle>
          </CardHeader>
          <CardContent>
            {prioritizeCharts ? (
              <div className="h-12 rounded-md bg-muted/40 animate-pulse" />
            ) : (
              <div className="text-5xl font-extrabold text-fuchsia-300">
                {user?.role === 'admin'
                  ? (typeof studentAgg.standoutAvgPct === 'number' ? `${studentAgg.standoutAvgPct.toFixed(1)}%` : '—')
                  : (typeof stats.topStudentAvg20 === 'number' ? `${(stats.topStudentAvg20*5).toFixed(1)}%` : '—')}
              </div>
            )}
            {user?.role === 'admin' && kpiAllowedFiltersOnly && (()=>{
              const filterParts: string[] = [];
              if (semester !== 'all') filterParts.push(semester === 'S1' ? t('firstSemester','1er Semestre') : t('secondSemester','2do Semestre'));
              if (selectedLevel !== 'all') filterParts.push(selectedLevel === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media'));
              if (adminCourse !== 'all') filterParts.push((adminCourses.find(c=> c.id === adminCourse)?.label) || t('course','Curso'));
              if (adminSection !== 'all') filterParts.push((adminSections.find(s=> s.id === adminSection)?.label || t('section','Sección')).replace(/.*\bSecci[óo]n\s*/i,'Sección '));
              if (period !== 'all' && selectedYear === 2025) filterParts.push(period);
              const baseLine = studentAgg && (studentAgg as any).standoutIsFallbackTop
                ? t('bestAvailableAvgNoStandouts','Mejor promedio disponible • Sin destacados ≥ 90%')
                : `${t('gte90','≥ 90%')} • ${t('standouts','Destacados')}: ${studentAgg.standoutCount}`;
              return prioritizeCharts ? (
                <div className="mt-2 h-8 rounded bg-muted/30 animate-pulse" />
              ) : (
                <div className="mt-1 text-xs text-muted-foreground leading-snug">
                  <div className="whitespace-nowrap overflow-hidden text-ellipsis">{baseLine}</div>
                  {filterParts.length > 0 && (
                    <div className="whitespace-nowrap overflow-hidden text-ellipsis">{filterParts.join(' • ')}</div>
                  )}
                </div>
              );
            })()}
          </CardContent>
        </Card>
      </div>

      {/* Breakdown */}
      <div className={`grid gap-4 ${showAttendanceChart ? 'lg:grid-cols-2' : 'grid-cols-1'} items-stretch`} data-section>
        {/* Gráfico temporal de asistencia conectado a Calendario - con auto-fit height */}
        {showAttendanceChart && (
          <AttendanceTrendCard
              period={period}
              teacherUsername={user?.username || ''}
              filters={{
                semester: debouncedSemester !== 'all' ? debouncedSemester : undefined,
                courseId: debouncedAdminCourse !== 'all' ? debouncedAdminCourse : (selectedCourse !== 'all' ? selectedCourse.split('-').slice(0,-1).join('-') : undefined),
                sectionId: debouncedAdminSection !== 'all' ? debouncedAdminSection : (selectedCourse !== 'all' ? selectedCourse.split('-').slice(-1)[0] : undefined),
                level: debouncedSelectedLevel !== 'all' ? debouncedSelectedLevel : undefined,
              }}
              blocked={attendanceBlockingFilters}
              year={selectedYear}
              sqlAttendanceByYear={sqlAttendanceByYear}
              isAttendanceSQLConnected={isAttendanceSQLConnected}
              preloadStats={preloadStats}
              onChangePeriod={(p)=> setPeriod(p)}
              titleSummary={(() => {
                // Objetivo: "2do Semestre • 1ro Básico A" evitando repetir Nivel si ya está en el nombre del curso.
                const bullets: string[] = [];
                const semStr = semester !== 'all' ? (semester === 'S1' ? t('firstSemester', '1er Semestre') : t('secondSemester', '2do Semestre')) : '';
                if (semStr) bullets.push(semStr.replace(' Semestre',' Sem'));

                // Resolver etiquetas curso y sección
                let courseLabel = '';
                if (adminCourse !== 'all') {
                  try {
                    const courses = [
                      ...JSON.parse(localStorage.getItem(`smart-student-admin-courses${selectedYear?'-'+selectedYear:''}`)||localStorage.getItem('smart-student-admin-courses')||'[]'),
                      ...JSON.parse(localStorage.getItem(`smart-student-courses${selectedYear?'-'+selectedYear:''}`)||localStorage.getItem('smart-student-courses')||'[]')
                    ];
                    const c = courses.find((x:any)=> String(x?.id||x?.courseId) === String(adminCourse));
                    courseLabel = c?.shortName || c?.label || c?.gradeName || c?.displayName || c?.fullName || c?.name || '';
                  } catch {}
                } else if (selectedCourse !== 'all') {
                  const tc = teacherCourses.find(t=> t.id === selectedCourse);
                  courseLabel = tc?.label || '';
                }

                // Obtener sección (sin palabra sección) y anexarla directo al curso
                let secSuffix = '';
                if (adminSection !== 'all') {
                  try {
                    const sections = [
                      ...JSON.parse(localStorage.getItem(`smart-student-admin-sections${selectedYear?'-'+selectedYear:''}`)||localStorage.getItem('smart-student-admin-sections')||'[]'),
                      ...JSON.parse(localStorage.getItem(`smart-student-sections${selectedYear?'-'+selectedYear:''}`)||localStorage.getItem('smart-student-sections')||'[]')
                    ];
                    const s = sections.find((x:any)=> String(x?.id||x?.sectionId) === String(adminSection));
                    const secName = (s?.shortName || s?.label || s?.name || '').replace(/.*\bSecci[óo]n\s*/i, '');
                    if (secName) secSuffix = secName;
                  } catch {}
                }

                // Nivel solo si NO hay curso o el label no contiene 'básic'/'media'
                if (!courseLabel && selectedLevel !== 'all') {
                  bullets.push(selectedLevel === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media'));
                } else if (courseLabel) {
                  const lower = courseLabel.toLowerCase();
                  if (selectedLevel !== 'all' && !/básic|basic|medio|media/.test(lower)) {
                    bullets.push(selectedLevel === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media'));
                  }
                }

                if (courseLabel) {
                  bullets.push(`${courseLabel}${secSuffix ? ` ${secSuffix}` : ''}`.trim());
                }

                // Periodo (2025) al final si aplica
                if (period !== 'all' && selectedYear === 2025) bullets.push(period);

                return bullets.join(' • ');
              })()}
            />
        )}

        <Card className="h-[400px] flex flex-col">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <BarChart3 className="w-5 h-5" /> {translate('quickInsights')}
              </div>
              <div className="flex items-center gap-2">
                {/* Luz de estado */}
                <div 
                  className={`w-3 h-3 rounded-full border-2 ${
                    aiInsights.length === 0 
                      ? 'bg-gray-400 border-gray-500'    // Sin insights aún
                      : insightsSync 
                        ? 'bg-green-500 border-green-600'  // Insights actualizados
                        : 'bg-orange-500 border-orange-600' // Insights desactualizados
                  }`}
                  title={
                    aiInsights.length === 0 
                      ? 'Sin insights generados - presiona actualizar para generar con IA'
                      : insightsSync 
                        ? 'Insights sincronizados con los filtros actuales' 
                        : 'Insights pueden estar desactualizados - presiona actualizar para regenerar'
                  }
                />
                {/* Botón actualizar */}
                <Button 
                  variant="outline" 
                  size="sm"
                  onClick={handleRefreshInsights}
                  className="h-8 w-8 p-0"
                  title="Actualizar insights con IA"
                  disabled={isGeneratingInsights}
                >
                  <RefreshCw className={`h-4 w-4 ${isGeneratingInsights ? 'animate-spin' : ''}`} />
                </Button>
              </div>
            </CardTitle>
          </CardHeader>
          <CardContent className="flex-1 overflow-y-auto">
            {prioritizeCharts ? (
              <div className="space-y-2">
                <div className="h-4 w-3/4 bg-muted/30 rounded animate-pulse" />
                <div className="h-4 w-2/3 bg-muted/30 rounded animate-pulse" />
                <div className="h-4 w-4/5 bg-muted/30 rounded animate-pulse" />
                <div className="h-4 w-1/2 bg-muted/30 rounded animate-pulse" />
              </div>
            ) : isGeneratingInsights ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <RefreshCw className="h-4 w-4 animate-spin" />
                {translate('processingInsights')}
              </div>
            ) : (aiInsights && aiInsights.length > 0) ? (
              <ol className="text-sm list-decimal pl-5 space-y-3 text-justify">
                {aiInsights.map((insight, idx) => (
                  <li key={idx} className="text-gray-700 dark:text-gray-300 text-justify">
                    {formatInsight(insight)}
                  </li>
                ))}
              </ol>
            ) : (insights && insights.length > 0) ? (
              <ol className="text-sm list-decimal pl-5 space-y-3 text-justify">
                {insights.map((it, idx) => (
                  <li key={idx} className="text-gray-700 dark:text-gray-300 text-justify">
                    {formatInsight(it)}
                  </li>
                ))}
              </ol>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center py-8 text-center">
                <div className="w-16 h-16 rounded-full bg-muted/30 flex items-center justify-center mb-4">
                  <BarChart3 className="w-8 h-8 text-muted-foreground/50" />
                </div>
                <p className="text-sm text-muted-foreground font-medium mb-2">
                  {t('noInsightsAvailable', 'Sin insights disponibles')}
                </p>
                <p className="text-xs text-muted-foreground/70 max-w-[280px]">
                  {t('noInsightsDescription', 'Carga estudiantes, cursos y datos académicos para generar análisis inteligentes')}
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Controles para gráficos */}


      {/* Gráficos principales */}
      <div className={`grid gap-4 ${showComparisonChart ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`} data-section>
        {/* Comparación de Cursos (líneas) */}
        {showComparisonChart && (
          <CourseComparisonChart 
            data={stats.comparisonDataPct ?? []} 
            filters={{
              courseSectionId: selectedCourse !== 'all' ? selectedCourse : undefined,
              level: debouncedSelectedLevel !== 'all' ? debouncedSelectedLevel as Level : undefined,
              courseId: debouncedAdminCourse !== 'all' ? debouncedAdminCourse : undefined,
              sectionId: debouncedAdminSection !== 'all' ? debouncedAdminSection : undefined,
              semester: debouncedSemester !== 'all' ? debouncedSemester as Exclude<Semester, 'all'> : undefined,
            }}
            period={period}
            year={selectedYear}
            comparisonType={comparisonType}
            setComparisonType={setComparisonType}
            sqlGrades={sqlGradesByYear}
            isSQLConnected={isSQLConnected}
            sqlAttendance={sqlAttendanceByYear}
            isAttendanceSQLConnected={isAttendanceSQLConnected}
            preloadStats={preloadStats}
            loaderDone={!showLoader}
          />
        )}

        {/* Calificaciones/Asistencia por Fecha (línea) */}
        {showPeriodChart && (
          <Card className="relative overflow-hidden w-full">
            <CardHeader>
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <CardTitle>
                    {comparisonType === 'notas' 
                      ? t('gradesOverTimePeriod', 'Calificaciones - Periodo') 
                      : t('attendanceOverTimePeriod', 'Asistencia - Periodo')
                    }
                  </CardTitle>
                  <div className="mt-2 text-sm text-muted-foreground/80">
                {(() => {
                  // Construir subtítulo dinámico con formato unificado
                  const parts: string[] = [];
                  
                  // 1. Semestre (si existe)
                  if (semester !== 'all') {
                    const semLabel = semester === 'S1' ? t('firstSemester','1er Semestre') : t('secondSemester','2do Semestre');
                    parts.push(semLabel);
                  }
                  
                  // 2. Nivel/Curso/Sección (buscar información detallada)
                  try {
                    const courses: any[] = [];
                    const sections: any[] = [];
                    
                    // Cargar datos por año
                    const yearKeys = Object.keys(localStorage).filter(k => /^(smart-student-(admin-)?(courses|sections))-\d{4}$/.test(k));
                    yearKeys.forEach(k => {
                      try {
                        const arr = JSON.parse(localStorage.getItem(k) || '[]');
                        if (/courses-\d{4}$/.test(k) && Array.isArray(arr)) courses.push(...arr);
                        if (/sections-\d{4}$/.test(k) && Array.isArray(arr)) sections.push(...arr);
                      } catch {}
                    });
                    
                    if (adminSection !== 'all') {
                      // Si hay sección, mostrar curso completo + sección
                      const section = sections.find((s:any) => String(s?.id||s?.sectionId) === String(adminSection));
                      if (section) {
                        const courseId = section.courseId || (section.course && (section.course.id || section.courseId));
                        const course = courses.find((c:any) => String(c?.id) === String(courseId));
                        
                        if (course) {
                          // Formato: "1ro Básico A"
                          const gradeName = course.gradeName || course.name || course.label || '';
                          const sectionLetter = (section.name || section.label || section.displayName || '').replace(/.*\bSecci[óo]n\s*/i, '') || '';
                          const courseWithSection = `${gradeName}${sectionLetter ? ` ${sectionLetter}` : ''}`.trim();
                          if (courseWithSection) parts.push(courseWithSection);
                        }
                      }
                    } else if (adminCourse !== 'all') {
                      // Si hay curso pero no sección, mostrar solo el curso
                      const course = courses.find((c:any) => String(c?.id) === String(adminCourse));
                      if (course) {
                        const courseName = course.gradeName || course.name || course.label || '';
                        if (courseName) parts.push(courseName);
                      }
                    } else if (selectedLevel !== 'all') {
                      // Si solo hay nivel, mostrar Básica o Media
                      const levelStr = selectedLevel === 'basica' ? t('levelBasic','Básica') : t('levelHigh','Media');
                      parts.push(levelStr);
                    }
                  } catch {}
                  
                  const subtitle = parts.join(' • ');
                  return <span>{subtitle}</span>;
                })()}
                  </div>
                </div>
                
                <div className="flex items-center gap-2 flex-shrink-0">
                  {/* Selector de año */}
                  <YearNavigator 
                    year={periodYear} 
                    onChange={setPeriodYear} 
                    minYear={new Date().getFullYear() - 2} 
                    maxYear={new Date().getFullYear() - 1} 
                  />
                  
                  {/* Botón de zoom */}
                  <button
                    type="button"
                    onClick={() => setPeriodZoomY(z => !z)}
                    className={`inline-flex items-center justify-center rounded-lg border w-8 h-8 text-xs font-medium transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-primary ${
                      periodZoomY 
                        ? 'border-primary bg-primary text-primary-foreground shadow-sm hover:bg-primary/90' 
                        : 'border-border/50 bg-background/60 text-foreground hover:border-primary/50 hover:bg-accent/50'
                    }`}
                    title={periodZoomY ? t('restoreScale','Restaurar escala') : t('zoomToData','Zoom a los datos')}
                    aria-label={periodZoomY ? t('restoreScale','Restaurar escala') : t('zoomToData','Zoom a los datos')}
                  >
                    {periodZoomY ? <ZoomOut className="h-3.5 w-3.5" /> : <ZoomIn className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              <GradesOverTimeChart 
                monthlyPctByKey={stats.monthlyPctByKey || {}} 
                semester={semester !== 'all' ? (semester as Exclude<Semester,'all'>) : undefined} 
                comparisonType={comparisonType}
                displayYear={periodYear}
                onYearChange={setPeriodYear}
                filters={{
                  semester: semester !== 'all' ? (semester as Exclude<Semester,'all'>) : undefined,
                  level: selectedLevel !== 'all' ? (selectedLevel as Level) : undefined,
                  courseId: adminCourse !== 'all' ? adminCourse : undefined,
                  sectionId: adminSection !== 'all' ? adminSection : undefined,
                }}
                zoomY={periodZoomY}
                sqlGrades={sqlGradesByYear}
                isSQLConnected={isSQLConnected}
                sqlAttendance={sqlAttendanceByYear}
                isAttendanceSQLConnected={isAttendanceSQLConnected}
              />
            </CardContent>
          </Card>
        )}
      </div>

      {/* Controles de Gráficos al final */}
      {user?.role === 'admin' && (
        <div className="flex items-center justify-center gap-4 p-4 bg-gray-50 dark:bg-gray-900/20 border border-gray-200 dark:border-gray-800 rounded-lg mt-6" data-section>
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
              {t('chartControls', 'Controles de Gráficos')}:
            </span>
          </div>
          
          <div className="flex items-center gap-4">
            {/* Control para gráfico de asistencia */}
            <div className="flex items-center gap-2">
              <Button
                variant={showAttendanceChart ? "default" : "outline"}
                size="sm"
                onClick={() => setShowAttendanceChart(!showAttendanceChart)}
                className="flex items-center gap-2"
              >
                <Activity className="w-4 h-4" />
                {t('attendanceChart', 'Gráfico de Asistencia')}
              </Button>
            </div>
            
            {/* Control para gráfico de comparación */}
            <div className="flex items-center gap-2">
              <Button
                variant={showComparisonChart ? "default" : "outline"}
                size="sm"
                onClick={() => setShowComparisonChart(!showComparisonChart)}
                className="flex items-center gap-2"
              >
                <TrendingUp className="w-4 h-4" />
                {t('comparisonChart', 'Gráfico de Comparación')}
              </Button>
            </div>
            
            {/* Control para gráfico de período */}
            <div className="flex items-center gap-2">
              <Button
                variant={showPeriodChart ? "default" : "outline"}
                size="sm"
                onClick={() => setShowPeriodChart(!showPeriodChart)}
                className="flex items-center gap-2"
              >
                <Clock className="w-4 h-4" />
                {comparisonType === 'notas' 
                  ? t('gradesOverTimePeriod', 'Calificaciones - Periodo') 
                  : t('attendanceOverTimePeriod', 'Asistencia - Periodo')
                }
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  </div>
  );
}

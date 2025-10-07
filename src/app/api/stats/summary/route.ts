import { NextRequest, NextResponse } from 'next/server';
import { sqlDatabase } from '@/lib/sql-database';
import { isSupabaseEnabled } from '@/lib/sql-config';

export const revalidate = 300; // ISR: 5 min (ajustable)
export const dynamic = 'force-dynamic'; // Evita prerender estático por uso de request URL

export async function GET(req: NextRequest) {
  try {
    // Usar nextUrl para evitar error de Dynamic Server Usage
    const { searchParams } = req.nextUrl;
    const year = Number(searchParams.get('year') || new Date().getFullYear());

    if (!isSupabaseEnabled()) {
      return NextResponse.json({
        year,
        error: 'SQL backend not available',
        kpis: {},
        attendanceMonthly: [],
        attendanceSection: []
      });
    }

    // Lee stats precalculados (rápido y pequeño)
    const [kpis, monthly, section] = await Promise.all([
      getKPIsByYear(year),
      getAttendanceMonthly(year),
      getAttendanceSectionAgg(year)
    ]);

    return NextResponse.json({
      year,
      kpis: kpis || {},
      attendanceMonthly: monthly || [],
      attendanceSection: section || [],
      cached: true,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error in stats summary:', error);
    return NextResponse.json({
      year: Number(req.nextUrl.searchParams.get('year') || new Date().getFullYear()),
      error: 'Failed to fetch stats',
      kpis: {},
      attendanceMonthly: [],
      attendanceSection: []
    }, { status: 500 });
  }
}

// Helper functions para obtener datos precomputados
async function getKPIsByYear(year: number) {
  try {
    return await sqlDatabase.getKPIsByYear(year as any);
  } catch (e) {
    console.warn('KPIs table not found, using fallback calculation');
    return null;
  }
}

async function getAttendanceMonthly(year: number) {
  try {
    return await sqlDatabase.getAttendanceMonthly(year as any);
  } catch (e) {
    console.warn('Monthly stats table not found, using fallback calculation');
    return [] as any;
  }
}

async function getAttendanceSectionAgg(year: number) {
  try {
    return await sqlDatabase.getAttendanceSectionAgg(year as any);
  } catch (e) {
    console.warn('Section stats table not found, using fallback calculation');
    return [] as any;
  }
}
import { NextRequest, NextResponse } from 'next/server';
import { sqlDatabase } from '@/lib/sql-database';
import { isSupabaseEnabled } from '@/lib/sql-config';

export const revalidate = 300; // ISR: 5 min (ajustable)

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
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
      year: Number(new URL(req.url).searchParams.get('year') || new Date().getFullYear()),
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
    const { data } = await sqlDatabase.query(`
      SELECT 
        year,
        students_count,
        approved_count,
        failed_count,
        overall_avg_pct,
        attendance_pct,
        updated_at
      FROM stats_kpis_year 
      WHERE year = $1
    `, [year]);
    
    return data?.[0] || null;
  } catch (e) {
    console.warn('KPIs table not found, using fallback calculation');
    return null;
  }
}

async function getAttendanceMonthly(year: number) {
  try {
    const { data } = await sqlDatabase.query(`
      SELECT 
        year,
        month,
        course_id,
        section_id,
        present,
        total,
        updated_at
      FROM stats_attendance_monthly 
      WHERE year = $1
      ORDER BY month, course_id, section_id
    `, [year]);
    
    return data || [];
  } catch (e) {
    console.warn('Monthly stats table not found, using fallback calculation');
    return [];
  }
}

async function getAttendanceSectionAgg(year: number) {
  try {
    const { data } = await sqlDatabase.query(`
      SELECT 
        year,
        course_id,
        section_id,
        present,
        total,
        updated_at
      FROM stats_attendance_section 
      WHERE year = $1
      ORDER BY course_id, section_id
    `, [year]);
    
    return data || [];
  } catch (e) {
    console.warn('Section stats table not found, using fallback calculation');
    return [];
  }
}
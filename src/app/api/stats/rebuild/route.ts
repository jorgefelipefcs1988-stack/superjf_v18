import { NextRequest, NextResponse } from 'next/server';
import { isSupabaseEnabled } from '@/lib/sql-config';

export async function POST(req: NextRequest) {
  try {
    const { year, what } = await req.json().catch(() => ({}));
    
    if (!year || !Array.isArray(what)) {
      return NextResponse.json({ error: 'Invalid parameters' }, { status: 400 });
    }

    // Si tienes un wrapper, llama RPC/SQL directo aquí.
    // O usa variables de entorno para llamar a una Edge Function / RPC.
    const url = process.env.STATS_REBUILD_URL;   // opcional: URL de edge function
    const key = process.env.SUPABASE_ANON_KEY || process.env.STATS_REBUILD_KEY;   // opcional

    if (url && isSupabaseEnabled()) {
      // Llamar a edge function o RPC externo
      await fetch(url, {
        method: 'POST',
        headers: { 
          'content-type': 'application/json',
          'apikey': key || '',
          'authorization': `Bearer ${key || ''}`
        },
        body: JSON.stringify({ year, what })
      }).catch((e) => {
        console.warn('Stats rebuild failed:', e);
      });
    } else {
      // Fallback: log para desarrollo local
      console.log(`[DEV] Stats rebuild requested for year ${year}, components: ${what.join(', ')}`);
      
      // En desarrollo, podrías llamar directamente a las funciones SQL si tienes acceso:
      // await refreshAttendanceStatsForYear(year);
      // await refreshGradesKPIsForYear(year);
    }

    return NextResponse.json({ 
      ok: true, 
      year, 
      what, 
      message: 'Stats rebuild requested',
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('Error in stats rebuild:', error);
    return NextResponse.json({ 
      error: 'Failed to rebuild stats',
      message: (error as Error)?.message || 'Unknown error'
    }, { status: 500 });
  }
}
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';

// Sencilla ruta para solicitar un rebuild de estadísticas.
// En producción, opcionalmente reenvía a una Edge Function si STATS_REBUILD_URL está configurada.
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const year = Number(body?.year || body?.targetYear || new Date().getFullYear());
    const what: string[] = Array.isArray(body?.what) ? body.what : ['attendance', 'grades'];

    const url = process.env.STATS_REBUILD_URL;
    const key = process.env.SUPABASE_ANON_KEY || process.env.STATS_REBUILD_KEY;

    if (url) {
      try {
        await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'apikey': key || '',
            'authorization': key ? `Bearer ${key}` : ''
          },
          body: JSON.stringify({ year, what })
        });
      } catch (e) {
        console.warn('Stats rebuild proxy failed:', e);
      }
    } else {
      console.log(`[stats/rebuild] requested for year=${year} parts=${what.join(',')}`);
    }

    return NextResponse.json({ success: true, year, what, proxied: Boolean(url) });
  } catch (e: any) {
    return NextResponse.json({ success: false, error: e?.message || 'unknown error' }, { status: 500 });
  }
}
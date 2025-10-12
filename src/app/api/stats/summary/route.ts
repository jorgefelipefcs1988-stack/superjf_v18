import { NextRequest, NextResponse } from 'next/server';
import { firestoreDB } from '@/lib/firestore-database';

export const revalidate = 300; // ISR: 5 min (ajustable)
export const dynamic = 'force-dynamic'; // Evita prerender estático por uso de request URL

export async function GET(req: NextRequest) {
  return NextResponse.json({
    message: 'Firestore activo. Implementa aquí tus queries de KPIs y agregados.'
  });
}
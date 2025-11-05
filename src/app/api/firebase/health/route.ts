import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function json(data: any, status = 200) {
  return new NextResponse(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

async function initAdmin() {
  const admin = (await import('firebase-admin')).default;
  const fs = await import('fs/promises');
  const path = await import('path');
  if (admin.apps.length === 0) {
    let credential: any | null = null;
    let projectId: string | undefined;

    // 1) JSON inline
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      try {
        const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
        credential = admin.credential.cert(sa);
        projectId = sa.project_id;
      } catch {}
    }

    // 1.5) Ruta de archivo
    if (!credential && process.env.FIREBASE_SERVICE_ACCOUNT_FILE) {
      try {
        const filePath = process.env.FIREBASE_SERVICE_ACCOUNT_FILE;
        const txt = await fs.readFile(filePath!, 'utf-8');
        const sa = JSON.parse(txt);
        credential = admin.credential.cert(sa);
        projectId = sa.project_id;
      } catch {}
    }

    // 2) Fallback archivo conocido (solo local/dev)
    if (!credential) {
      try {
        const p = path.join(process.cwd(), 'superjf1234-e9cbc-firebase-adminsdk-fbsvc-bb61d6f53d.json');
        const txt = await fs.readFile(p, 'utf-8');
        const sa = JSON.parse(txt);
        credential = admin.credential.cert(sa);
        projectId = sa.project_id;
      } catch {}
    }

    // 3) Application Default Credentials
    if (!credential) {
      credential = admin.credential.applicationDefault();
      projectId = process.env.FIREBASE_PROJECT_ID || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
    }

    if (!credential) throw new Error('No se pudieron cargar credenciales para Firebase Admin');

    const appOptions: any = { credential };
    if (projectId) {
      appOptions.projectId = projectId;
      process.env.GOOGLE_CLOUD_PROJECT = projectId;
      process.env.GCLOUD_PROJECT = projectId;
      process.env.FIREBASE_CONFIG = JSON.stringify({ projectId });
    }

    admin.initializeApp(appOptions);
  }
  return (await import('firebase-admin')).default;
}

export async function GET() {
  try {
    const admin = await initAdmin();
    const app = admin.app();
    const db = admin.firestore();

    // Operación de lectura mínima para validar acceso
    let canRead = false;
    try {
      await db.collection('imports').limit(1).get();
      canRead = true;
    } catch {
      canRead = false;
    }

    const projectId = process.env.FIREBASE_PROJECT_ID || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || (app?.options as any)?.projectId || null;

    return json({ ok: true, projectId, appName: app?.name || null, canRead });
  } catch (e: any) {
    return json({ ok: false, error: e?.message || String(e) }, 500);
  }
}

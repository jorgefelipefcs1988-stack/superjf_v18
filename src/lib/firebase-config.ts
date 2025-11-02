// Firebase Configuration and Initialization
import { initializeApp, getApps, FirebaseApp } from 'firebase/app';
import { getFirestore, Firestore, enableIndexedDbPersistence } from 'firebase/firestore';
import { getAuth, setPersistence, signInAnonymously, onAuthStateChanged, browserLocalPersistence, Auth } from 'firebase/auth';
import { isFirebaseEnabled, getDatabaseConfig } from './database-config';

// Flag para habilitar/deshabilitar Firebase
export const USE_FIREBASE = isFirebaseEnabled();

const cfg = getDatabaseConfig();
const firebaseConfig = {
  apiKey: cfg.firebaseApiKey || process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: cfg.firebaseAuthDomain || process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: cfg.firebaseProjectId || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: cfg.firebaseStorageBucket || process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: cfg.firebaseMessagingSenderId || process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: cfg.firebaseAppId || process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

let app: FirebaseApp | null = null;
let db: Firestore | null = null;
let auth: Auth | null = null;

/**
 * Inicializa Firebase si está habilitado y configurado
 */
export function initializeFirebase(): { app: FirebaseApp | null; db: Firestore | null } {
  if (!USE_FIREBASE) {
    const currentProvider = getDatabaseConfig().provider;
    console.log(`🔵 Firebase deshabilitado, usando ${currentProvider === 'supabase' ? 'Supabase' : 'IndexedDB'}`);
    return { app: null, db: null };
  }

  // Verificar que todas las variables estén configuradas
  const requiredVars = [
    'apiKey',
    'projectId',
  ];

  const missing = requiredVars.filter(varName => !firebaseConfig[varName as keyof typeof firebaseConfig]);
  
  if (missing.length > 0) {
    console.warn('⚠️ Firebase configuración incompleta, falta:', missing.join(', '));
    return { app: null, db: null };
  }

  try {
    // Inicializar solo si no existe
    if (getApps().length === 0) {
      app = initializeApp(firebaseConfig);
      db = getFirestore(app);
      // Inicializar Auth solo en navegador
      if (typeof window !== 'undefined') {
        try {
          auth = getAuth(app);
          // Persistencia local para mantener sesión anónima
          setPersistence(auth, browserLocalPersistence).catch(() => {});
          // ✅ Iniciar sesión anónima si no hay usuario autenticado (con manejo de errores de permisos)
          onAuthStateChanged(auth, (user) => {
            if (!user) {
              signInAnonymously(auth!)
                .then(() => console.info('🔐 Firebase Auth: sesión anónima iniciada'))
                .catch((e) => {
                  // ✅ Ignorar errores de permisos en auth
                  if (e?.code === 'auth/operation-not-allowed' || 
                      e?.message?.includes('permission') || 
                      e?.message?.includes('insufficient')) {
                    console.warn('⚠️ Firebase Auth: sin permisos para sesión anónima (continuando sin auth)');
                  } else {
                    console.warn('⚠️ No se pudo iniciar sesión anónima:', e?.message || e);
                  }
                });
            }
          });
        } catch (e: any) {
          // ✅ Si falla la inicialización de Auth, continuar sin ella
          if (e?.message?.includes('permission') || e?.code === 'permission-denied') {
            console.warn('⚠️ Firebase Auth: sin permisos (continuando sin auth)');
          } else {
            console.warn('⚠️ Error inicializando Firebase Auth:', e);
          }
        }
      }
      
      // Habilitar persistencia de caché local para reducir lecturas
      if (typeof window !== 'undefined') {
        enableIndexedDbPersistence(db, {
          forceOwnership: false // Permite múltiples pestañas
        }).catch((err) => {
          if (err.code === 'failed-precondition') {
            console.warn('⚠️ Persistencia: múltiples pestañas abiertas, usando una sola instancia');
          } else if (err.code === 'unimplemented') {
            console.warn('⚠️ Persistencia no soportada en este navegador');
          } else {
            console.warn('⚠️ Error al habilitar persistencia:', err);
          }
        });
      }
      
      console.log('✅ Firebase Firestore inicializado correctamente');
    } else {
      app = getApps()[0];
      db = getFirestore(app);
      // Asegurar Auth también en rama app ya inicializada
      if (typeof window !== 'undefined') {
        try {
          auth = getAuth(app);
          if (!auth.currentUser) {
            signInAnonymously(auth!).catch((e: any) => {
              // ✅ Ignorar errores de permisos
              if (e?.code === 'auth/operation-not-allowed' || 
                  e?.message?.includes('permission') || 
                  e?.message?.includes('insufficient')) {
                console.warn('⚠️ Firebase Auth: sin permisos (continuando sin auth)');
              }
            });
          }
        } catch {}
      }
      console.log('✅ Firebase Firestore ya estaba inicializado');
    }

    return { app, db };
  } catch (error) {
    console.error('❌ Error al inicializar Firebase:', error);
    return { app: null, db: null };
  }
}

/**
 * Obtiene la instancia de Firestore
 */
export function getFirestoreInstance(): Firestore | null {
  if (!db && USE_FIREBASE) {
    const { db: newDb } = initializeFirebase();
    return newDb;
  }
  return db;
}

/**
 * Verifica si Firebase está habilitado y configurado (re-export)
 */
export { isFirebaseEnabled } from './database-config';

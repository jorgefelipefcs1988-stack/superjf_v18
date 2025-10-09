// Utilidades de configuración para Supabase/SQL

export type SQLProvider = 'supabase' | 'idb';

export type SQLConfig = {
  provider: SQLProvider;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
};

// Permite forzar un fallback a IndexedDB en tiempo de ejecución cuando Supabase está
// configurado pero no disponible (p.ej., tablas inexistentes o RLS sin políticas)
let __FORCE_IDB = false;
export function setForceIDB(flag: boolean) {
  __FORCE_IDB = Boolean(flag);
}
export function isForceIDBEnabled() {
  return __FORCE_IDB;
}

export function getSQLConfig(): SQLConfig {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
  if (url && key) {
    return { provider: 'supabase', supabaseUrl: url, supabaseAnonKey: key };
  }
  return { provider: 'idb' };
}

export function isSupabaseEnabled() {
  const cfg = getSQLConfig();
  // Si está activado el override de IDB, no habilitar Supabase
  if (__FORCE_IDB) return false;
  return cfg.provider === 'supabase' && !!cfg.supabaseUrl && !!cfg.supabaseAnonKey;
}

// Utilidades de configuración para Supabase/SQL

export type SQLProvider = 'supabase' | 'idb';

export type SQLConfig = {
  provider: SQLProvider;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
};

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
  return cfg.provider === 'supabase' && !!cfg.supabaseUrl && !!cfg.supabaseAnonKey;
}

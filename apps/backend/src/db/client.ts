import { createClient } from '@supabase/supabase-js';

import { httpFetch } from '../http.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/**
 * A client scoped to one user's JWT. RLS applies because the request carries
 * the user's token, never the service-role key.
 */
export function createUserClient(accessToken: string) {
  return createClient(required('SUPABASE_URL'), required('SUPABASE_ANON_KEY'), {
    global: {
      fetch: httpFetch,
      headers: { Authorization: `Bearer ${accessToken}` },
    },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/**
 * Server-only client for trusted server operations: the background worker and
 * the validated capture intake RPC. It uses the service-role key, so the client
 * must never be handed to a route or an injected runner, and the key must never
 * be logged. Constructed lazily so importing this module needs no env.
 */
export function createServiceClient() {
  return createClient(required('SUPABASE_URL'), required('SUPABASE_SERVICE_ROLE_KEY'), {
    global: { fetch: httpFetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

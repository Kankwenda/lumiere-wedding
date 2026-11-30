/**
 * Accès Supabase côté serveur pour les outils MCP.
 *
 * Utilise le client admin (service role) : les outils MCP parlent
 * directement à la base, sans passer par l'authentification des invités.
 *
 * Le projet Supabase « lumiere-wedding » n'existe pas encore :
 * tant que SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY sont absents,
 * getSupabaseAdmin() lève une erreur claire — les outils la
 * transforment en message lisible au lieu de planter.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/integrations/supabase/types";

export function supabaseIsConfigured(): boolean {
  return Boolean(process.env["SUPABASE_URL"] && process.env["SUPABASE_SERVICE_ROLE_KEY"]);
}

export function supabaseMissingMessage(): string {
  const missing = [
    ...(!process.env["SUPABASE_URL"] ? ["SUPABASE_URL"] : []),
    ...(!process.env["SUPABASE_SERVICE_ROLE_KEY"] ? ["SUPABASE_SERVICE_ROLE_KEY"] : []),
  ];
  return (
    `Supabase n'est pas configuré sur ce serveur : variable(s) manquante(s) : ${missing.join(", ")}. ` +
    `Créez le projet Supabase « lumiere-wedding », exécutez les 7 migrations, ` +
    `puis définissez ces variables dans le tableau de bord Vercel et redéployez.`
  );
}

export async function getSupabaseAdmin(): Promise<SupabaseClient<Database>> {
  if (!supabaseIsConfigured()) throw new Error(supabaseMissingMessage());
  // Chargement différé, comme les autres routes serveur : ce module
  // ne doit jamais entrer dans le paquet envoyé au navigateur.
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as unknown as SupabaseClient<Database>;
}

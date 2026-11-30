/**
 * Point d'entrée HTTP du serveur MCP Lumière Wedding.
 *
 * Vérifie le jeton bearer (variable MCP_AUTH_TOKEN), puis délègue
 * au gestionnaire MCP (Streamable HTTP sans état, une instance de
 * serveur neuve par requête).
 *
 * Accès refusé si MCP_AUTH_TOKEN n'est pas défini : le serveur MCP
 * ne doit jamais être ouvert sans jeton.
 */
import { createMcpHandler } from "@modelcontextprotocol/server";

import { createServer } from "./server";

const handler = createMcpHandler(createServer);

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Comparaison en temps constant, sans dépendance Node (portable). */
function bearerMatches(header: string | null, token: string): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const presented = header.slice("Bearer ".length);
  if (presented.length !== token.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i += 1) {
    diff |= presented.charCodeAt(i) ^ token.charCodeAt(i);
  }
  return diff === 0;
}

export async function handleMcpRequest(request: Request): Promise<Response> {
  const token = process.env["MCP_AUTH_TOKEN"];
  if (!token) {
    return jsonError(
      503,
      "Le serveur MCP n'est pas configuré : la variable MCP_AUTH_TOKEN est absente. " +
        "Définissez-la dans le tableau de bord Vercel, puis redéployez.",
    );
  }
  if (!bearerMatches(request.headers.get("authorization"), token)) {
    return jsonError(
      401,
      "Non autorisé : envoyez l'en-tête Authorization: Bearer <MCP_AUTH_TOKEN>.",
    );
  }
  return handler.fetch(request);
}

import { createFileRoute } from "@tanstack/react-router";

/**
 * Serveur MCP standard (Anthropic) de Lumière Wedding.
 * Transport Streamable HTTP sans état, sur POST /api/mcp.
 * Authentification par jeton bearer (variable MCP_AUTH_TOKEN).
 *
 * La logique vit dans src/lib/mcp/ et n'est chargée que côté serveur :
 * le chargement différé évite qu'elle entre dans le paquet du navigateur.
 */
export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleMcpRequest } = await import("@/lib/mcp/http");
        return handleMcpRequest(request);
      },
      GET: async () =>
        new Response(
          JSON.stringify({
            error:
              "Method not allowed. This is an MCP endpoint: send a POST request with a JSON-RPC payload and an Authorization: Bearer <MCP_AUTH_TOKEN> header.",
          }),
          { status: 405, headers: { "content-type": "application/json" } },
        ),
    },
  },
});

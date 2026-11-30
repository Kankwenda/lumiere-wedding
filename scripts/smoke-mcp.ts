/**
 * Auto-vérification du serveur MCP Lumière Wedding (transport HTTP).
 *
 * Démarre un petit serveur HTTP local qui utilise exactement le même
 * point d'entrée que la route /api/mcp, puis l'interroge comme un
 * client MCP le ferait.
 *
 * Usage : MCP_AUTH_TOKEN=<jeton> npm run smoke:mcp
 *
 * Sans Supabase configuré, les outils répondent une erreur claire
 * (« Supabase n'est pas configuré ») : c'est le comportement attendu,
 * et il est vérifié ici. Avec Supabase configuré, le script vérifie
 * en plus la forme des résultats.
 */
import { strict as assert } from "node:assert";
import { createServer as createHttpServer } from "node:http";

import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { handleMcpRequest } from "../src/lib/mcp/http";

const TOKEN = process.env.MCP_AUTH_TOKEN;
if (!TOKEN) {
  console.error("MCP_AUTH_TOKEN est requis pour le test (jeton bearer attendu par le serveur).");
  process.exit(1);
}

const SUPABASE_CONFIGURED = Boolean(
  process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY,
);

const EXPECTED_TOOLS = [
  "lumiere_check_in_guest",
  "lumiere_get_guest",
  "lumiere_list_guestbook_messages",
  "lumiere_list_guests",
  "lumiere_list_invitations",
  "lumiere_list_program_events",
].sort();

function toolText(result: { content?: unknown }): string {
  const content = result.content as { type?: string; text?: string }[] | undefined;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

const httpServer = createHttpServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
    }
    const webRequest = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
      method: req.method,
      headers,
      body: body.length > 0 ? body : undefined,
      duplex: "half",
    });
    const webResponse = await handleMcpRequest(webRequest);
    res.writeHead(webResponse.status, Object.fromEntries(webResponse.headers.entries()));
    res.end(Buffer.from(await webResponse.arrayBuffer()));
  } catch (error) {
    console.error(error);
    res.writeHead(500);
    res.end("smoke server error");
  }
});

await new Promise<void>((resolve) => {
  httpServer.listen(0, "127.0.0.1", () => resolve());
});
const address = httpServer.address();
if (!address || typeof address === "string")
  throw new Error("Impossible de démarrer le serveur de test");
const baseUrl = `http://127.0.0.1:${address.port}/mcp`;

try {
  // 1. Sans jeton -> 401 ; avec un mauvais jeton -> 401 ; GET -> 405.
  const noAuth = await fetch(baseUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(noAuth.status, 401, "sans jeton, le serveur doit répondre 401");

  const badAuth = await fetch(baseUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer jeton-faux",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(badAuth.status, 401, "avec un mauvais jeton, le serveur doit répondre 401");

  const getResponse = await fetch(baseUrl, {
    method: "GET",
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(getResponse.status, 405, "GET doit répondre 405");

  // 2. Client MCP authentifié : liste des outils.
  const client = new Client({ name: "smoke-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(baseUrl), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    }),
  );

  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    EXPECTED_TOOLS,
    "les 6 outils lumiere_* doivent être annoncés",
  );

  // 3. Appel d'un outil de lecture.
  const list = await client.callTool({
    name: "lumiere_list_guests",
    arguments: { limit: 5, response_format: "json" },
  });
  if (SUPABASE_CONFIGURED) {
    assert.ok(!list.isError, `list_guests a échoué : ${toolText(list)}`);
    const page = list.structuredContent as { items?: unknown[]; total?: number };
    assert.ok(
      Array.isArray(page.items),
      "list_guests doit renvoyer une page avec un tableau items",
    );
  } else {
    assert.equal(list.isError, true, "sans Supabase, list_guests doit répondre une erreur");
    assert.ok(
      toolText(list).includes("Supabase n'est pas configuré"),
      "l'erreur doit dire clairement que Supabase n'est pas configuré",
    );
  }

  // 4. Arguments invalides -> erreur lisible, pas de plantage.
  const invalid = await client.callTool({
    name: "lumiere_list_guests",
    arguments: { limit: 0 },
  });
  assert.equal(invalid.isError, true, "limit=0 doit être rejeté");

  const noIdentity = await client.callTool({ name: "lumiere_get_guest", arguments: {} });
  assert.equal(noIdentity.isError, true, "get_guest sans guest_id ni token doit être rejeté");

  await client.close();
  console.error("Smoke test MCP passé");
} finally {
  await new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });
}

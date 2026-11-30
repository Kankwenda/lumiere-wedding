/**
 * Serveur MCP standard (Anthropic) de Lumière Wedding.
 *
 * Transport : Streamable HTTP sans état, monté sur POST /api/mcp
 * (voir src/lib/mcp/http.ts et src/routes/api/mcp.ts).
 * SDK : @modelcontextprotocol/server v2, schémas Zod v4.
 *
 * Outils (préfixe lumiere_) :
 *  - lumiere_list_guests : liste les invités (filtres + pagination)
 *  - lumiere_get_guest : un invité, par ID ou par token
 *  - lumiere_list_invitations : liste les invitations de mariage
 *  - lumiere_list_guestbook_messages : liste les messages du livre d'or
 *  - lumiere_list_program_events : liste les moments du programme
 *  - lumiere_check_in_guest : enregistre l'arrivée d'un invité
 *    (écriture, idempotente : un invité déjà enregistré est renvoyé
 *    tel quel, sans deuxième écriture)
 *
 * Données : Supabase, via le client admin côté serveur
 * (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY). Tant que le projet
 * Supabase « lumiere-wedding » n'existe pas, chaque outil répond
 * une erreur claire au lieu de planter.
 */
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { getSupabaseAdmin } from "./supabase";

const CHARACTER_LIMIT = 25_000;

const GUEST_COLUMNS =
  "id, invitation_id, token, full_name, email, phone, category, party_size, rsvp_status, rsvp_at, checked_in_at, created_at";

const INVITATION_COLUMNS =
  "id, family_name, groom_first_name, bride_first_name, wedding_date, wedding_time, location, welcome_message, share_message, default_country_code, template, drink_limit, couple_photo_url, created_at";

enum ResponseFormat {
  MARKDOWN = "markdown",
  JSON = "json",
}

const RSVP_STATUSES = ["pending", "attending", "declined"] as const;

const RSVP_LABELS: Record<string, string> = {
  pending: "En attente",
  attending: "Présent(e)",
  declined: "Absent(e)",
};

// ---- Schémas de sortie (validés à chaque lecture de la base) ----

const GuestSchema = z.object({
  id: z.string(),
  invitation_id: z.string(),
  token: z.string(),
  full_name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  category: z.string(),
  party_size: z.number(),
  rsvp_status: z.string(),
  rsvp_at: z.string().nullable(),
  checked_in_at: z.string().nullable(),
  created_at: z.string(),
});

type Guest = z.infer<typeof GuestSchema>;

const InvitationSchema = z.object({
  id: z.string(),
  family_name: z.string(),
  groom_first_name: z.string(),
  bride_first_name: z.string(),
  wedding_date: z.string(),
  wedding_time: z.string(),
  location: z.string(),
  welcome_message: z.string(),
  share_message: z.string(),
  default_country_code: z.string(),
  template: z.string(),
  drink_limit: z.number(),
  couple_photo_url: z.string().nullable(),
  created_at: z.string(),
});

type Invitation = z.infer<typeof InvitationSchema>;

const GuestbookMessageSchema = z.object({
  id: z.string(),
  invitation_id: z.string(),
  guest_id: z.string(),
  message: z.string(),
  created_at: z.string(),
});

type GuestbookMessage = z.infer<typeof GuestbookMessageSchema>;

const ProgramEventSchema = z.object({
  id: z.string(),
  invitation_id: z.string(),
  title: z.string(),
  details: z.string(),
  event_date: z.string().nullable(),
  event_time: z.string(),
  venue: z.string().nullable(),
  address: z.string().nullable(),
  sort_order: z.number(),
});

type ProgramEvent = z.infer<typeof ProgramEventSchema>;

const CheckInResultSchema = z.object({
  guest: GuestSchema,
  already_checked_in: z.boolean(),
  warning: z.string().nullable(),
});

// ---- Entrées communes ----

const PaginationInput = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Nombre maximum de résultats à renvoyer (1 à 100)"),
  offset: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe("Nombre de résultats à sauter, pour la pagination"),
  response_format: z
    .enum(ResponseFormat)
    .default(ResponseFormat.MARKDOWN)
    .describe("'markdown' pour un texte lisible, 'json' pour des données structurées"),
};

/** Identification d'un invité : guest_id ou token, au moins l'un des deux. */
const GuestIdentityInput = z
  .strictObject({
    guest_id: z
      .string()
      .uuid()
      .optional()
      .describe("ID de l'invité (UUID), par exemple celui rendu par lumiere_list_guests"),
    token: z
      .string()
      .min(4)
      .max(64)
      .optional()
      .describe("Token personnel de l'invité (celui de son lien d'invitation)"),
  })
  .refine((v) => v.guest_id !== undefined || v.token !== undefined, {
    message: "Indiquez guest_id ou token (au moins l'un des deux).",
  });

// ---- Mise en forme des listes ----

type ListPage<T> = {
  total: number;
  count: number;
  offset: number;
  items: T[];
  has_more: boolean;
  next_offset?: number;
};

function buildPage<T>(items: T[], total: number, offset: number): ListPage<T> {
  const nextOffset = offset + items.length;
  const hasMore = total > nextOffset;
  return {
    total,
    count: items.length,
    offset,
    items,
    has_more: hasMore,
    ...(hasMore ? { next_offset: nextOffset } : {}),
  };
}

/** Réduit le nombre d'éléments jusqu'à tenir sous CHARACTER_LIMIT. */
function fitToLimit<T>(
  items: T[],
  render: (items: T[]) => { page: ListPage<T>; text: string },
): { page: ListPage<T>; text: string } {
  let current = items;
  let result = render(current);
  while (current.length > 1 && result.text.length > CHARACTER_LIMIT) {
    current = current.slice(0, Math.ceil(current.length / 2));
    result = render(current);
  }
  return result;
}

function formatGuest(guest: Guest): string {
  const lines = [`## ${guest.full_name} (${guest.id})`];
  lines.push(`- RSVP : ${RSVP_LABELS[guest.rsvp_status] ?? guest.rsvp_status}`);
  lines.push(`- Catégorie : ${guest.category} · Nombre de personnes : ${guest.party_size}`);
  if (guest.email) lines.push(`- E-mail : ${guest.email}`);
  if (guest.phone) lines.push(`- Téléphone : ${guest.phone}`);
  lines.push(
    guest.checked_in_at
      ? `- Enregistré(e) à l'arrivée : ${guest.checked_in_at}`
      : "- Pas encore enregistré(e) à l'arrivée",
  );
  return lines.join("\n");
}

function formatInvitation(invitation: Invitation): string {
  const lines = [
    `## ${invitation.family_name} — ${invitation.groom_first_name} & ${invitation.bride_first_name} (${invitation.id})`,
  ];
  lines.push(`- Date : ${invitation.wedding_date} à ${invitation.wedding_time}`);
  lines.push(`- Lieu : ${invitation.location}`);
  lines.push(`- Modèle : ${invitation.template}`);
  if (invitation.welcome_message) lines.push(`- Message d'accueil : ${invitation.welcome_message}`);
  return lines.join("\n");
}

function formatProgramEvent(event: ProgramEvent): string {
  const lines = [
    `## ${event.title} (${[event.event_date, event.event_time].filter(Boolean).join(" ")})`,
  ];
  if (event.venue) lines.push(`- Lieu : ${event.venue}`);
  if (event.address) lines.push(`- Adresse : ${event.address}`);
  if (event.details) lines.push(`- Détails : ${event.details}`);
  return lines.join("\n");
}

/** Transforme une erreur Supabase en message qui dit comment se dépanner. */
function toToolError(error: unknown, action: string): Error {
  if (error instanceof Error && error.message.includes("Supabase n'est pas configuré")) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `${action} a échoué : ${detail} Vérifiez que le projet Supabase « lumiere-wedding » existe ` +
      `et que les 7 migrations ont été exécutées.`,
  );
}

// ---- Fabrique du serveur : une instance neuve à chaque appel ----

export function createServer(): McpServer {
  const server = new McpServer({ name: "lumiere-wedding-mcp-server", version: "1.0.0" });

  server.registerTool(
    "lumiere_list_guests",
    {
      title: "Lister les invités",
      description: `Liste les invités du mariage, avec filtres et pagination.
Renvoie une page de résultats. Quand il y a plus de résultats, le texte indique next_offset : rappelez l'outil avec cet offset pour la page suivante.
Exemples :
  - "Qui a confirmé sa présence ?" -> rsvp_status="attending"
  - "Chercher Marie" -> search="Marie"
  - "Qui n'est pas encore arrivé ?" -> listez puis regardez checked_in_at (null = pas encore arrivé)`,
      inputSchema: z.strictObject({
        invitation_id: z
          .string()
          .uuid()
          .optional()
          .describe("Ne garder que les invités de cette invitation (UUID)"),
        rsvp_status: z
          .enum(RSVP_STATUSES)
          .optional()
          .describe(
            "Filtrer par réponse : pending (en attente), attending (présent), declined (absent)",
          ),
        search: z
          .string()
          .min(2)
          .max(100)
          .optional()
          .describe("Texte à chercher dans le nom de l'invité"),
        ...PaginationInput,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ invitation_id, rsvp_status, search, limit, offset, response_format }) => {
      try {
        const supabase = await getSupabaseAdmin();
        let query = supabase
          .from("guests")
          .select(GUEST_COLUMNS, { count: "exact" })
          .order("created_at", { ascending: false });
        if (invitation_id) query = query.eq("invitation_id", invitation_id);
        if (rsvp_status) query = query.eq("rsvp_status", rsvp_status);
        if (search) query = query.ilike("full_name", `%${search}%`);
        const { data, error, count } = await query.range(offset, offset + limit - 1);
        if (error) throw error;
        const guests = (data ?? []).map((row) => GuestSchema.parse(row));
        const total = count ?? guests.length;

        const result = fitToLimit(guests, (items) => {
          const page = buildPage(items, total, offset);
          if (response_format === ResponseFormat.JSON) {
            return { page, text: JSON.stringify(page, null, 2) };
          }
          if (items.length === 0) {
            return { page, text: "Aucun invité trouvé avec ces critères." };
          }
          const lines = [`# Invités`, `Affichage de ${items.length} sur ${total}.`, ""];
          lines.push(items.map(formatGuest).join("\n\n"));
          if (page.has_more && page.next_offset !== undefined) {
            lines.push("", `Plus de résultats : rappelez avec offset=${page.next_offset}.`);
          }
          return { page, text: lines.join("\n") };
        });

        if (response_format === ResponseFormat.JSON) {
          return {
            content: [{ type: "text", text: result.text }],
            structuredContent: result.page,
          };
        }
        return { content: [{ type: "text", text: result.text }] };
      } catch (error) {
        throw toToolError(error, "La liste des invités");
      }
    },
  );

  server.registerTool(
    "lumiere_get_guest",
    {
      title: "Voir un invité",
      description:
        "Voir un invité par son ID ou par son token personnel. Utilisez lumiere_list_guests pour trouver les IDs.",
      inputSchema: GuestIdentityInput,
      outputSchema: GuestSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ guest_id, token }) => {
      try {
        const supabase = await getSupabaseAdmin();
        const query = supabase.from("guests").select(GUEST_COLUMNS);
        const { data, error } = await (
          guest_id ? query.eq("id", guest_id) : query.eq("token", token ?? "")
        ).maybeSingle();
        if (error) throw error;
        if (!data) {
          throw new Error(
            "Invité introuvable. Vérifiez l'ID ou le token ; lumiere_list_guests donne les valeurs valides.",
          );
        }
        const guest = GuestSchema.parse(data);
        return {
          content: [{ type: "text", text: JSON.stringify(guest, null, 2) }],
          structuredContent: guest,
        };
      } catch (error) {
        throw toToolError(error, "La lecture de l'invité");
      }
    },
  );

  server.registerTool(
    "lumiere_list_invitations",
    {
      title: "Lister les invitations",
      description: `Liste les invitations de mariage (une par couple), avec pagination.
Renvoie une page de résultats. Quand il y a plus de résultats, le texte indique next_offset : rappelez l'outil avec cet offset pour la page suivante.`,
      inputSchema: z.strictObject({ ...PaginationInput }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ limit, offset, response_format }) => {
      try {
        const supabase = await getSupabaseAdmin();
        const { data, error, count } = await supabase
          .from("invitations")
          .select(INVITATION_COLUMNS, { count: "exact" })
          .order("created_at", { ascending: false })
          .range(offset, offset + limit - 1);
        if (error) throw error;
        const invitations = (data ?? []).map((row) => InvitationSchema.parse(row));
        const total = count ?? invitations.length;

        const result = fitToLimit(invitations, (items) => {
          const page = buildPage(items, total, offset);
          if (response_format === ResponseFormat.JSON) {
            return { page, text: JSON.stringify(page, null, 2) };
          }
          if (items.length === 0) {
            return { page, text: "Aucune invitation trouvée." };
          }
          const lines = [`# Invitations`, `Affichage de ${items.length} sur ${total}.`, ""];
          lines.push(items.map(formatInvitation).join("\n\n"));
          if (page.has_more && page.next_offset !== undefined) {
            lines.push("", `Plus de résultats : rappelez avec offset=${page.next_offset}.`);
          }
          return { page, text: lines.join("\n") };
        });

        if (response_format === ResponseFormat.JSON) {
          return {
            content: [{ type: "text", text: result.text }],
            structuredContent: result.page,
          };
        }
        return { content: [{ type: "text", text: result.text }] };
      } catch (error) {
        throw toToolError(error, "La liste des invitations");
      }
    },
  );

  server.registerTool(
    "lumiere_list_guestbook_messages",
    {
      title: "Lister les messages du livre d'or",
      description: `Liste les messages laissés par les invités dans le livre d'or, avec pagination.
Renvoie une page de résultats. Quand il y a plus de résultats, le texte indique next_offset : rappelez l'outil avec cet offset pour la page suivante.`,
      inputSchema: z.strictObject({
        invitation_id: z
          .string()
          .uuid()
          .optional()
          .describe("Ne garder que les messages de cette invitation (UUID)"),
        ...PaginationInput,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ invitation_id, limit, offset, response_format }) => {
      try {
        const supabase = await getSupabaseAdmin();
        let query = supabase
          .from("guestbook_messages")
          .select("id, invitation_id, guest_id, message, created_at", { count: "exact" })
          .order("created_at", { ascending: false });
        if (invitation_id) query = query.eq("invitation_id", invitation_id);
        const { data, error, count } = await query.range(offset, offset + limit - 1);
        if (error) throw error;
        const messages = (data ?? []).map((row) => GuestbookMessageSchema.parse(row));
        const total = count ?? messages.length;

        // Noms des auteurs, en une seule requête.
        const guestIds = [...new Set(messages.map((m) => m.guest_id))];
        const names = new Map<string, string>();
        if (guestIds.length > 0) {
          const { data: guests } = await supabase
            .from("guests")
            .select("id, full_name")
            .in("id", guestIds);
          for (const g of guests ?? []) names.set(g.id, g.full_name);
        }

        const result = fitToLimit(messages, (items) => {
          const page = buildPage(items, total, offset);
          if (response_format === ResponseFormat.JSON) {
            return { page, text: JSON.stringify(page, null, 2) };
          }
          if (items.length === 0) {
            return { page, text: "Aucun message dans le livre d'or pour ces critères." };
          }
          const lines = [`# Livre d'or`, `Affichage de ${items.length} sur ${total}.`, ""];
          for (const m of items) {
            const author = names.get(m.guest_id) ?? "Invité";
            lines.push(`- « ${m.message} » — ${author}, le ${m.created_at}`);
          }
          if (page.has_more && page.next_offset !== undefined) {
            lines.push("", `Plus de résultats : rappelez avec offset=${page.next_offset}.`);
          }
          return { page, text: lines.join("\n") };
        });

        if (response_format === ResponseFormat.JSON) {
          return {
            content: [{ type: "text", text: result.text }],
            structuredContent: result.page,
          };
        }
        return { content: [{ type: "text", text: result.text }] };
      } catch (error) {
        throw toToolError(error, "La liste des messages du livre d'or");
      }
    },
  );

  server.registerTool(
    "lumiere_list_program_events",
    {
      title: "Lister les moments du programme",
      description: `Liste les moments du programme du mariage (cérémonie, réception, ...), avec pagination.
Renvoie une page de résultats. Quand il y a plus de résultats, le texte indique next_offset : rappelez l'outil avec cet offset pour la page suivante.`,
      inputSchema: z.strictObject({
        invitation_id: z
          .string()
          .uuid()
          .optional()
          .describe("Ne garder que les moments de cette invitation (UUID)"),
        ...PaginationInput,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ invitation_id, limit, offset, response_format }) => {
      try {
        const supabase = await getSupabaseAdmin();
        let query = supabase
          .from("program_events")
          .select(
            "id, invitation_id, title, details, event_date, event_time, venue, address, sort_order",
            { count: "exact" },
          )
          .order("sort_order", { ascending: true });
        if (invitation_id) query = query.eq("invitation_id", invitation_id);
        const { data, error, count } = await query.range(offset, offset + limit - 1);
        if (error) throw error;
        const events = (data ?? []).map((row) => ProgramEventSchema.parse(row));
        const total = count ?? events.length;

        const result = fitToLimit(events, (items) => {
          const page = buildPage(items, total, offset);
          if (response_format === ResponseFormat.JSON) {
            return { page, text: JSON.stringify(page, null, 2) };
          }
          if (items.length === 0) {
            return { page, text: "Aucun moment de programme trouvé pour ces critères." };
          }
          const lines = [`# Programme`, `Affichage de ${items.length} sur ${total}.`, ""];
          lines.push(items.map(formatProgramEvent).join("\n\n"));
          if (page.has_more && page.next_offset !== undefined) {
            lines.push("", `Plus de résultats : rappelez avec offset=${page.next_offset}.`);
          }
          return { page, text: lines.join("\n") };
        });

        if (response_format === ResponseFormat.JSON) {
          return {
            content: [{ type: "text", text: result.text }],
            structuredContent: result.page,
          };
        }
        return { content: [{ type: "text", text: result.text }] };
      } catch (error) {
        throw toToolError(error, "La liste des moments du programme");
      }
    },
  );

  server.registerTool(
    "lumiere_check_in_guest",
    {
      title: "Enregistrer l'arrivée d'un invité",
      description: `Enregistre l'arrivée d'un invité au mariage (check-in) : remplit checked_in_at avec l'heure actuelle.
Idempotent : si l'invité est déjà enregistré, l'outil le renvoie tel quel sans deuxième écriture.
Utilisez lumiere_list_guests ou lumiere_get_guest pour trouver l'ID ou le token.`,
      inputSchema: GuestIdentityInput,
      outputSchema: CheckInResultSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ guest_id, token }) => {
      try {
        const supabase = await getSupabaseAdmin();
        const lookup = supabase.from("guests").select(GUEST_COLUMNS);
        const { data, error } = await (
          guest_id ? lookup.eq("id", guest_id) : lookup.eq("token", token ?? "")
        ).maybeSingle();
        if (error) throw error;
        if (!data) {
          throw new Error(
            "Invité introuvable. Vérifiez l'ID ou le token ; lumiere_list_guests donne les valeurs valides.",
          );
        }
        const guest = GuestSchema.parse(data);
        if (guest.checked_in_at) {
          const result = { guest, already_checked_in: true, warning: null };
          return {
            content: [
              {
                type: "text",
                text: `${guest.full_name} est déjà enregistré(e), arrivé(e) à ${guest.checked_in_at}.\n${JSON.stringify(result, null, 2)}`,
              },
            ],
            structuredContent: result,
          };
        }

        const warning =
          guest.rsvp_status === "declined"
            ? "Attention : cet invité avait décliné l'invitation (RSVP : absent)."
            : null;
        const { data: updated, error: updateError } = await supabase
          .from("guests")
          .update({ checked_in_at: new Date().toISOString() })
          .eq("id", guest.id)
          .select(GUEST_COLUMNS)
          .single();
        if (updateError) throw updateError;
        const checkedIn = GuestSchema.parse(updated);
        const result = { guest: checkedIn, already_checked_in: false, warning };
        return {
          content: [
            {
              type: "text",
              text:
                `${checkedIn.full_name} enregistré(e) à l'arrivée (${checkedIn.checked_in_at}).` +
                (warning ? `\n${warning}` : "") +
                `\n${JSON.stringify(result, null, 2)}`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        throw toToolError(error, "L'enregistrement de l'arrivée");
      }
    },
  );

  return server;
}

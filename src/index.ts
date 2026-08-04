import "dotenv/config";
import { Client, isFullPage } from "@notionhq/client";
import type {
  PageObjectResponse,
  QueryDatabaseParameters,
} from "@notionhq/client/build/src/api-endpoints";

const NOTIFIED_PROPERTY = "Discord Notificado";
const STATUS_PROPERTY = "Estado";
const PRIORITY_PROPERTY = "Prioridad";
const ASSIGNEE_PROPERTY = "Asignado a";

const DELAY_BETWEEN_TICKETS_MS = 350;
const DISCORD_RATE_LIMIT_RETRIES = 1;

type EmailRoleMap = Record<string, string>;

interface TicketData {
  pageId: string;
  title: string;
  url: string;
  status: string;
  priority: string;
  assigneeEmail: string | undefined;
}

function getRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Falta la variable de entorno requerida: ${name}`);
  }
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseEmailRoleMap(raw: string | undefined): EmailRoleMap {
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("El JSON no es un objeto plano de email -> roleId.");
    }

    const map: EmailRoleMap = {};
    for (const [email, roleId] of Object.entries(parsed)) {
      if (typeof roleId === "string") {
        map[email.trim().toLowerCase()] = roleId;
      } else {
        console.warn(`[WARN] EMAIL_ROLE_MAP: valor inválido para "${email}", se omite.`);
      }
    }
    return map;
  } catch (error) {
    console.warn(
      `[WARN] EMAIL_ROLE_MAP no se pudo parsear (${
        error instanceof Error ? error.message : String(error)
      }). Se usará como si estuviera vacío.`
    );
    return {};
  }
}

function extractTitle(page: PageObjectResponse): string {
  const titleProperty = Object.values(page.properties).find(
    (property) => property.type === "title"
  );

  if (titleProperty && titleProperty.type === "title") {
    const text = titleProperty.title.map((t) => t.plain_text).join("");
    if (text.trim().length > 0) return text;
  }

  console.warn(
    `[WARN] No se pudo extraer el título de la página ${page.id}, usando fallback.`
  );
  return "(Sin título)";
}

function extractStatusName(page: PageObjectResponse): string {
  const property = page.properties[STATUS_PROPERTY];

  if (property?.type === "status") {
    return property.status?.name ?? "Sin estado";
  }
  if (property?.type === "select") {
    return property.select?.name ?? "Sin estado";
  }

  console.warn(
    `[WARN] Propiedad "${STATUS_PROPERTY}" no encontrada o de tipo inesperado en la página ${page.id}.`
  );
  return "Sin estado";
}

function extractPriorityName(page: PageObjectResponse): string {
  const property = page.properties[PRIORITY_PROPERTY];

  if (property?.type === "select") {
    return property.select?.name ?? "Sin prioridad";
  }
  if (property?.type === "status") {
    return property.status?.name ?? "Sin prioridad";
  }

  console.warn(
    `[WARN] Propiedad "${PRIORITY_PROPERTY}" no encontrada o de tipo inesperado en la página ${page.id}.`
  );
  return "Sin prioridad";
}

function extractAssigneeEmail(page: PageObjectResponse): string | undefined {
  const property = page.properties[ASSIGNEE_PROPERTY];

  if (property?.type === "email") {
    return property.email?.trim().toLowerCase() || undefined;
  }
  if (property?.type === "rich_text") {
    const text = property.rich_text.map((t) => t.plain_text).join("").trim();
    return text.length > 0 ? text.toLowerCase() : undefined;
  }
  if (property?.type === "people") {
    const person = property.people[0];
    if (person && "person" in person && person.person?.email) {
      return person.person.email.trim().toLowerCase();
    }
    if (person) {
      console.warn(
        `[WARN] La persona asignada en la página ${page.id} no tiene email visible. Revisá que la integración "CONEXION NICO" tenga habilitado "Read user information including email addresses" en https://www.notion.so/my-integrations`
      );
    }
    return undefined;
  }

  console.warn(
    `[WARN] Propiedad "${ASSIGNEE_PROPERTY}" no encontrada o de tipo inesperado en la página ${page.id}.`
  );
  return undefined;
}

function colorForPriority(priority: string): number {
  const normalized = priority.toLowerCase();

  if (normalized.includes("alta") || normalized.includes("urgente")) {
    return 0xe74c3c; // rojo
  }
  if (normalized.includes("media")) {
    return 0xf1c40f; // amarillo
  }
  if (normalized.includes("baja") || normalized.includes("normal")) {
    return 0x2ecc71; // verde
  }
  return 0x95a5a6; // gris (desconocida)
}

function extractTicketData(page: PageObjectResponse): TicketData {
  return {
    pageId: page.id,
    title: extractTitle(page),
    url: page.url,
    status: extractStatusName(page),
    priority: extractPriorityName(page),
    assigneeEmail: extractAssigneeEmail(page),
  };
}

function resolveRoleId(
  ticket: TicketData,
  emailRoleMap: EmailRoleMap,
  fallbackRoleId: string | undefined
): string | undefined {
  if (ticket.assigneeEmail) {
    const specificRoleId = emailRoleMap[ticket.assigneeEmail];
    if (specificRoleId) return specificRoleId;

    console.warn(
      `[WARN] No hay rol mapeado para "${ticket.assigneeEmail}" (ticket "${ticket.title}"). Usando rol general de respaldo.`
    );
  } else {
    console.warn(
      `[WARN] Ticket "${ticket.title}" sin email asignado. Usando rol general de respaldo.`
    );
  }

  return fallbackRoleId;
}

async function fetchUnnotifiedTickets(
  notion: Client,
  databaseId: string
): Promise<TicketData[]> {
  const tickets: TicketData[] = [];
  let cursor: string | undefined;

  do {
    const query: QueryDatabaseParameters = {
      database_id: databaseId,
      filter: {
        property: NOTIFIED_PROPERTY,
        checkbox: { equals: false },
      },
      start_cursor: cursor,
    };

    const response = await notion.databases.query(query);

    for (const result of response.results) {
      if (isFullPage(result)) {
        tickets.push(extractTicketData(result));
      } else {
        console.warn(
          `[WARN] Se omitió un resultado sin acceso completo a sus propiedades (id: ${result.id}).`
        );
      }
    }

    cursor = response.has_more ? response.next_cursor ?? undefined : undefined;
  } while (cursor);

  return tickets;
}

function buildDiscordPayload(ticket: TicketData, roleId?: string) {
  const content = roleId
    ? `<@&${roleId}> 🔔 Nuevo ticket detectado`
    : "🔔 Nuevo ticket detectado";

  return {
    content,
    allowed_mentions: {
      parse: [],
      roles: roleId ? [roleId] : [],
    },
    embeds: [
      {
        title: ticket.title,
        url: ticket.url,
        color: colorForPriority(ticket.priority),
        fields: [
          { name: "Estado", value: ticket.status, inline: true },
          { name: "Prioridad", value: ticket.priority, inline: true },
        ],
        footer: { text: "Sistema de Tickets · Notion" },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

async function sendDiscordNotification(
  webhookUrl: string,
  ticket: TicketData,
  roleId: string | undefined,
  attempt = 0
): Promise<void> {
  const payload = buildDiscordPayload(ticket, roleId);

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (response.status === 429 && attempt < DISCORD_RATE_LIMIT_RETRIES) {
    const body = (await response.json().catch(() => ({}))) as {
      retry_after?: number;
    };
    const retryAfterSeconds = Number(body?.retry_after ?? 1);
    console.warn(
      `[WARN] Rate limit de Discord alcanzado. Reintentando en ${retryAfterSeconds}s...`
    );
    await sleep(retryAfterSeconds * 1000);
    return sendDiscordNotification(webhookUrl, ticket, roleId, attempt + 1);
  }

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new Error(
      `Discord respondió ${response.status}: ${errorBody || response.statusText}`
    );
  }
}

async function markTicketAsNotified(
  notion: Client,
  pageId: string
): Promise<void> {
  await notion.pages.update({
    page_id: pageId,
    properties: {
      [NOTIFIED_PROPERTY]: { checkbox: true },
    },
  });
}

async function main(): Promise<void> {
  console.log("[INFO] Iniciando sincronización Notion -> Discord...");

  const notionApiKey = getRequiredEnv("NOTION_API_KEY");
  const notionDatabaseId = getRequiredEnv("NOTION_DATABASE_ID");
  const discordWebhookUrl = getRequiredEnv("DISCORD_WEBHOOK_URL");
  const fallbackRoleId = process.env.DISCORD_ROLE_ID || undefined;
  const emailRoleMap = parseEmailRoleMap(process.env.EMAIL_ROLE_MAP);

  const notion = new Client({ auth: notionApiKey });

  console.log(`[INFO] Consultando tickets no notificados en la base de datos...`);
  const tickets = await fetchUnnotifiedTickets(notion, notionDatabaseId);
  console.log(`[INFO] Se encontraron ${tickets.length} ticket(s) sin notificar.`);

  if (tickets.length === 0) {
    console.log("[INFO] No hay tickets nuevos. Finalizando.");
    return;
  }

  let notifiedCount = 0;
  let errorCount = 0;

  for (const ticket of tickets) {
    console.log(
      `[INFO] Procesando ticket "${ticket.title}" (${ticket.pageId})...`
    );

    try {
      const roleId = resolveRoleId(ticket, emailRoleMap, fallbackRoleId);
      await sendDiscordNotification(discordWebhookUrl, ticket, roleId);
      console.log(`[INFO] Notificación enviada a Discord para "${ticket.title}".`);

      await markTicketAsNotified(notion, ticket.pageId);
      console.log(`[INFO] Página ${ticket.pageId} marcada como notificada en Notion.`);

      notifiedCount++;
    } catch (error) {
      errorCount++;
      console.error(
        `[ERROR] Falló el procesamiento del ticket "${ticket.title}" (${ticket.pageId}): ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    await sleep(DELAY_BETWEEN_TICKETS_MS);
  }

  console.log(
    `[INFO] Resumen: ${tickets.length} ticket(s) procesado(s), ${notifiedCount} notificado(s), ${errorCount} error(es).`
  );

  if (errorCount > 0) {
    throw new Error(`${errorCount} ticket(s) fallaron durante la sincronización.`);
  }
}

main()
  .then(() => {
    console.log("[INFO] Sincronización finalizada correctamente.");
    process.exit(0);
  })
  .catch((error) => {
    console.error(
      `[FATAL] La sincronización falló: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  });

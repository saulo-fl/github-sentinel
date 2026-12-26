import { queries, type IssueWithRepo, type PullRequestWithRepo } from "./db";
import {
  summarizeItems,
  type SummaryInput,
  type SummaryResult,
} from "./summarize";

const TELEGRAM_API = "https://api.telegram.org";

// Telegram acepta 4096; el margen deja sitio al sufijo de truncado.
const MAX_MESSAGE_LENGTH = 4000;
// Tope por digest; lo que sobre sigue sin avisar y sale en el siguiente.
const MAX_ITEMS_PER_DIGEST = 40;
const PREVIEW_MESSAGE_SEPARATOR = "\n\n---\n\n";

export type TelegramConfig = {
  enabled: boolean;
  configured: boolean;
  chatId: string | null;
  timezone: string;
  cron: string;
};

export function telegramConfig(): TelegramConfig {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim() || null;
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim() || null;
  const enabled =
    (process.env.TELEGRAM_ENABLED ?? "true").toLowerCase() !== "false";
  return {
    enabled,
    configured: Boolean(token && chatId),
    chatId: chatId ? maskId(chatId) : null,
    timezone: process.env.DIGEST_TIMEZONE?.trim() || "America/Mexico_City",
    cron: process.env.DIGEST_CRON?.trim() || "0 9,18 * * *",
  };
}

function maskId(id: string): string {
  const clean = id.replace(/\D/g, "");
  if (clean.length <= 4) return clean;
  return `${clean.slice(0, 2)}…${clean.slice(-3)}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Corta en el último salto de línea: cada <b>/<i> abre y cierra en su propia línea.
export function fitTelegramLimit(text: string): string {
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  const cut = text.lastIndexOf("\n", MAX_MESSAGE_LENGTH);
  return `${text.slice(0, cut > 0 ? cut : MAX_MESSAGE_LENGTH)}\n… (truncado)`;
}

export async function sendTelegram(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) {
    throw new Error(
      "Faltan TELEGRAM_BOT_TOKEN y/o TELEGRAM_CHAT_ID en el entorno."
    );
  }

  let res: Response;
  try {
    res = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: fitTelegramLimit(text).toWellFormed(),
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    // No se re-lanza el error original: su mensaje puede incluir la URL con el token.
    // err.code (p.ej. ConnectionRefused/ECONNREFUSED) es más diagnosticable que name,
    // que en Bun suele quedar en "Error", y nunca contiene el token.
    const code = (err as { code?: unknown })?.code;
    const name = err instanceof Error ? err.name : "Error";
    throw new Error(
      `Telegram: fallo de red (${typeof code === "string" && code ? code : name})`
    );
  }

  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    description?: string;
  };
  if (!res.ok || !data.ok) {
    throw new Error(
      `Telegram ${res.status}: ${data.description ?? "respuesta inválida"}`
    );
  }
}

export type DigestItems = {
  /** Issues abiertas sin avisar (de cualquier autor). */
  issues: IssueWithRepo[];
  /** PRs abiertos, no borrador, de otras personas, sin avisar. */
  prs: PullRequestWithRepo[];
  /** Nuevos que no caben en este digest; quedan para el siguiente. */
  pending: number;
};

export function collectDigestItems(): DigestItems {
  const issuesAll = queries.listNewIssues.all();
  const prsAll = queries.listNewExternalPRs.all();
  const issues = issuesAll.slice(0, MAX_ITEMS_PER_DIGEST);
  const prs = prsAll.slice(0, Math.max(0, MAX_ITEMS_PER_DIGEST - issues.length));
  return {
    issues,
    prs,
    pending: issuesAll.length + prsAll.length - issues.length - prs.length,
  };
}

/** Marca como avisados los elementos ya enviados por Telegram. */
export function markDigestItemsNotified(items: DigestItems): void {
  const now = new Date().toISOString();
  queries.markIssuesNotified.run(now, JSON.stringify(items.issues.map((i) => i.id)));
  queries.markPRsNotified.run(now, JSON.stringify(items.prs.map((p) => p.id)));
}

export type DigestContext = {
  slot: "morning" | "evening" | "manual";
  timezone: string;
};

type Summarizer = (items: SummaryInput[]) => Promise<SummaryResult>;

/** Sin novedades devuelve []: no se manda nada. */
export async function buildDigestMessages(
  items: DigestItems,
  ctx: DigestContext,
  summarize: Summarizer = summarizeItems
): Promise<string[]> {
  if (items.issues.length === 0 && items.prs.length === 0) return [];

  const inputs: SummaryInput[] = [
    ...items.issues.map((i) => ({
      id: issueKey(i),
      kind: "issue" as const,
      repo: `${i.owner}/${i.repo_name}`,
      number: i.issue_number,
      title: i.title,
      body: i.body,
      author: i.author,
    })),
    ...items.prs.map((p) => ({
      id: prKey(p),
      kind: "pr" as const,
      repo: `${p.owner}/${p.repo_name}`,
      number: p.pr_number,
      title: p.title,
      body: p.body,
      author: p.author,
    })),
  ];
  const summary = await summarize(inputs);

  // Agrupar por repo conservando el orden.
  type Group = { issues: IssueWithRepo[]; prs: PullRequestWithRepo[] };
  const groups = new Map<string, Group>();
  const group = (repo: string) => {
    let g = groups.get(repo);
    if (!g) groups.set(repo, (g = { issues: [], prs: [] }));
    return g;
  };
  for (const i of items.issues) group(`${i.owner}/${i.repo_name}`).issues.push(i);
  for (const p of items.prs) group(`${p.owner}/${p.repo_name}`).prs.push(p);

  const units: string[] = [];

  // 1) Resumen general.
  const time = new Date().toLocaleString("es-MX", {
    timeZone: ctx.timezone,
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    day: "2-digit",
    month: "short",
  });
  const greeting =
    ctx.slot === "morning"
      ? "Buenos días"
      : ctx.slot === "evening"
        ? "Buenas tardes"
        : "Resumen";
  const header = [
    `<b>GitHub Sentinel</b> · ${greeting}`,
    `<i>${escapeHtml(time)}</i>`,
    "",
    `🆕 <b>${countLabel(items.issues.length, items.prs.length)} nuevos</b> en ${plural(
      groups.size,
      "repo",
      "repos"
    )}`,
  ];
  for (const [repo, g] of groups) {
    header.push(`• ${escapeHtml(repo)}: ${countLabel(g.issues.length, g.prs.length)}`);
  }
  if (summary.general) {
    header.push("", `<i>${escapeHtml(summary.general)}</i>`);
  }
  if (items.pending > 0) {
    header.push("", `<i>…y ${items.pending} más en el siguiente resumen.</i>`);
  }
  units.push(header.join("\n"));

  // 2) Un bloque por repo.
  for (const [repo, g] of groups) {
    units.push(
      `<b>📦 ${escapeHtml(repo)}</b> · ${countLabel(g.issues.length, g.prs.length)}`
    );
    if (g.issues.length > 0) {
      units.push(`<b>Issues (${g.issues.length})</b>`);
      for (const i of g.issues) {
        units.push(
          itemBlock(
            `#${i.issue_number}`,
            i.title,
            summary.items.get(issueKey(i)) ?? "",
            i.author,
            i.html_url
          )
        );
      }
    }
    if (g.prs.length > 0) {
      units.push(`<b>PRs (${g.prs.length})</b>`);
      for (const p of g.prs) {
        units.push(
          itemBlock(
            `#${p.pr_number}`,
            p.title,
            summary.items.get(prKey(p)) ?? "",
            p.author,
            p.html_url
          )
        );
      }
    }
  }

  return packMessages(units);
}

export async function buildDigestMessage(
  items: DigestItems,
  ctx: DigestContext
): Promise<string> {
  const messages = await buildDigestMessages(items, ctx);
  return messages.join(PREVIEW_MESSAGE_SEPARATOR);
}

function itemBlock(
  ref: string,
  title: string,
  summary: string,
  author: string | null,
  url: string
): string {
  const lines = [
    `• <b>${escapeHtml(ref)}</b> ${escapeHtml(truncate(cleanText(title), 100))}`,
  ];
  if (summary) lines.push(`  ↳ ${escapeHtml(summary)}`);
  lines.push(`  ${author ? `@${escapeHtml(author)} · ` : ""}${escapeHtml(url)}`);
  return lines.join("\n");
}

/** Junta bloques en mensajes de ≤ MAX_MESSAGE_LENGTH sin partir ningún bloque. */
export function packMessages(units: string[]): string[] {
  const messages: string[] = [];
  let current = "";
  for (const unit of units) {
    const piece = fitTelegramLimit(unit);
    const next = current ? `${current}\n\n${piece}` : piece;
    if (next.length > MAX_MESSAGE_LENGTH && current) {
      messages.push(current);
      current = piece;
    } else {
      current = next;
    }
  }
  if (current) messages.push(current);
  return messages;
}

function countLabel(issues: number, prs: number): string {
  const parts: string[] = [];
  if (issues > 0) parts.push(plural(issues, "issue", "issues"));
  if (prs > 0) parts.push(plural(prs, "PR", "PRs"));
  return parts.join(" y ");
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1).trimEnd()}…`;
}

function issueKey(issue: IssueWithRepo): string {
  return `${issue.owner}/${issue.repo_name}#${issue.issue_number}`;
}

function prKey(pr: PullRequestWithRepo): string {
  return `${pr.owner}/${pr.repo_name}#${pr.pr_number}`;
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

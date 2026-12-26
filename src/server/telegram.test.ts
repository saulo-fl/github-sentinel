import { afterEach, expect, mock, test } from "bun:test";
import {
  buildDigestMessages,
  escapeHtml,
  fitTelegramLimit,
  packMessages,
  sendTelegram,
  telegramConfig,
  type DigestItems,
} from "./telegram";
import type { IssueWithRepo, PullRequestWithRepo } from "./db";
import type { SummaryInput, SummaryResult } from "./summarize";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function useFetch(impl: (url: string, init: RequestInit) => Promise<Response>) {
  const fn = mock(impl);
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

test("escapeHtml neutraliza texto externo", () => {
  expect(escapeHtml(`<script>alert("x")</script> & co`)).toBe(
    `&lt;script&gt;alert("x")&lt;/script&gt; &amp; co`
  );
});

test("fitTelegramLimit no toca mensajes cortos", () => {
  expect(fitTelegramLimit("<b>hola</b>")).toBe("<b>hola</b>");
});

test("fitTelegramLimit corta en línea completa y queda bajo 4096", () => {
  const line = "<b>HIGH</b> owner/repo#1 · razón bastante larga para llenar la línea";
  const text = Array.from({ length: 200 }, () => line).join("\n");
  const out = fitTelegramLimit(text);
  const suffix = "\n… (truncado)";
  expect(out.length).toBeLessThanOrEqual(4096);
  expect(out.endsWith(suffix)).toBe(true);
  for (const l of out.slice(0, -suffix.length).split("\n")) {
    expect(l).toBe(line);
  }
});

test("sendTelegram manda HTML al chat configurado", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "123:SECRET";
  process.env.TELEGRAM_CHAT_ID = "42";
  const fn = useFetch(async () => Response.json({ ok: true }));

  await sendTelegram("<b>hola</b>");

  const [url, init] = fn.mock.calls[0]!;
  expect(url).toBe("https://api.telegram.org/bot123:SECRET/sendMessage");
  expect(JSON.parse(init.body as string)).toEqual({
    chat_id: "42",
    text: "<b>hola</b>",
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  });
});

test("sendTelegram propaga la descripción de error de Telegram", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "123:SECRET";
  process.env.TELEGRAM_CHAT_ID = "42";
  useFetch(async () =>
    Response.json(
      { ok: false, description: "Bad Request: chat not found" },
      { status: 400 }
    )
  );

  await expect(sendTelegram("x")).rejects.toThrow(
    "Telegram 400: Bad Request: chat not found"
  );
});

test("sendTelegram no filtra el token en errores de red", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "123:SECRET";
  process.env.TELEGRAM_CHAT_ID = "42";
  useFetch(async () => {
    throw new TypeError(
      "fetch failed: https://api.telegram.org/bot123:SECRET/sendMessage"
    );
  });

  const err = (await sendTelegram("x").catch((e) => e)) as Error;
  expect(err).toBeInstanceOf(Error);
  expect(err.message).not.toContain("SECRET");
});

// F5: Bun suele dar name === "Error" en fallos de red; err.code (p.ej. ECONNREFUSED)
// es lo único diagnosticable y nunca contiene el token.
test("sendTelegram incluye err.code en el mensaje de red cuando existe", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "123:SECRET";
  process.env.TELEGRAM_CHAT_ID = "42";
  useFetch(async () => {
    throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
      code: "ECONNREFUSED",
    });
  });

  const err = (await sendTelegram("x").catch((e) => e)) as Error;
  expect(err.message).toBe("Telegram: fallo de red (ECONNREFUSED)");
});

// F1: un emoji cortado en el límite deja un surrogate suelto; JSON.stringify lo manda
// tal cual y Telegram responde 400 porque no es UTF-8 válido.
test("sendTelegram normaliza surrogates sueltos antes de enviar", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "123:SECRET";
  process.env.TELEGRAM_CHAT_ID = "42";
  const fn = useFetch(async () => Response.json({ ok: true }));

  await sendTelegram("a\ud83d");

  const [, init] = fn.mock.calls[0]!;
  const body = JSON.parse(init.body as string) as { text: string };
  expect(body.text).toBe("a�");
});

// F3: DIGEST_TIMEZONE="" no debe colar un string vacío a Intl (rompería el digest programado).
test("telegramConfig usa el timezone por defecto si DIGEST_TIMEZONE viene vacío", () => {
  const prev = process.env.DIGEST_TIMEZONE;
  process.env.DIGEST_TIMEZONE = "";
  try {
    expect(telegramConfig().timezone).toBe("America/Mexico_City");
  } finally {
    if (prev === undefined) delete process.env.DIGEST_TIMEZONE;
    else process.env.DIGEST_TIMEZONE = prev;
  }
});

const ctx = { slot: "manual" as const, timezone: "America/Mexico_City" };

function issue(repo: string, n: number, title: string, body: string | null = null) {
  const [owner, repo_name] = repo.split("/");
  return {
    id: n,
    owner,
    repo_name,
    issue_number: n,
    title,
    body,
    author: "alguien",
    created_at: new Date().toISOString(),
    html_url: `https://github.com/${repo}/issues/${n}`,
  } as unknown as IssueWithRepo;
}

function pr(repo: string, n: number, title: string) {
  const [owner, repo_name] = repo.split("/");
  return {
    id: n,
    owner,
    repo_name,
    pr_number: n,
    title,
    body: null,
    author: "colaborador",
    created_at: new Date().toISOString(),
    html_url: `https://github.com/${repo}/pull/${n}`,
  } as unknown as PullRequestWithRepo;
}

// Resumidor falso: no llama a claude.
const fakeSummary = async (items: SummaryInput[]): Promise<SummaryResult> => ({
  general: "Dos correcciones y un PR de docs.",
  items: new Map(items.map((it) => [it.id, `resumen de ${it.id}`])),
  source: "claude",
});

test("sin novedades no genera mensajes (no se manda nada)", async () => {
  const items: DigestItems = { issues: [], prs: [], pending: 0 };
  let called = false;
  const messages = await buildDigestMessages(items, ctx, async (x) => {
    called = true;
    return fakeSummary(x);
  });
  expect(messages).toEqual([]);
  expect(called).toBe(false);
});

test("digest: resumen general con conteos y un bloque por repo", async () => {
  const items: DigestItems = {
    issues: [issue("o/a", 1, "Falla el filtro"), issue("o/a", 2, "Foto equivocada")],
    prs: [pr("o/b", 7, "docs: README")],
    pending: 0,
  };
  const [message, ...rest] = await buildDigestMessages(items, ctx, fakeSummary);
  expect(rest).toHaveLength(0);
  expect(message).toContain("2 issues y 1 PR nuevos</b>");
  expect(message).toContain("en 2 repos");
  expect(message).toContain("• o/a: 2 issues");
  expect(message).toContain("• o/b: 1 PR");
  expect(message).toContain("Dos correcciones y un PR de docs.");
  expect(message).toContain("<b>📦 o/a</b> · 2 issues");
  expect(message).toContain("<b>Issues (2)</b>");
  expect(message).toContain("<b>PRs (1)</b>");
  expect(message).toContain("↳ resumen de o/a#1");
  expect(message).toContain("↳ resumen de o/b#7");
  expect(message).toContain("https://github.com/o/b/pull/7");
  // El bloque de o/a va antes que el de o/b.
  expect(message.indexOf("📦 o/a")).toBeLessThan(message.indexOf("📦 o/b"));
});

test("digest: avisa cuántos quedan para el siguiente resumen", async () => {
  const items: DigestItems = { issues: [issue("o/a", 1, "x")], prs: [], pending: 5 };
  const [message] = await buildDigestMessages(items, ctx, fakeSummary);
  expect(message).toContain("…y 5 más en el siguiente resumen.");
});

test("digest: escapa HTML de títulos, resúmenes y urls de terceros", async () => {
  const evil = issue("o/r", 1, "<script>&");
  (evil as { html_url: string }).html_url = "https://x/?a=1&b=2";
  const messages = await buildDigestMessages(
    { issues: [evil], prs: [], pending: 0 },
    ctx,
    async (items) => ({
      general: "<b>g</b>",
      items: new Map(items.map((it) => [it.id, "a<b"])),
      source: "claude",
    })
  );
  const message = messages.join("\n");
  expect(message).not.toContain("<script");
  expect(message).toContain("&lt;script&gt;&amp;");
  expect(message).toContain("a&lt;b");
  expect(message).toContain("&lt;b&gt;g&lt;/b&gt;");
  expect(message).toContain("?a=1&amp;b=2");
});

test("digest largo se parte en varios mensajes bajo el límite", async () => {
  const issues = Array.from({ length: 40 }, (_, n) =>
    issue("o/a", n + 1, "Título largo ".repeat(8))
  );
  const messages = await buildDigestMessages(
    { issues, prs: [], pending: 0 },
    ctx,
    async (items) => ({
      general: "",
      items: new Map(items.map((it) => [it.id, "x".repeat(150)])),
      source: "claude",
    })
  );
  expect(messages.length).toBeGreaterThan(1);
  for (const m of messages) expect(m.length).toBeLessThanOrEqual(4096);
  // Ninguna issue se pierde ni se repite.
  const all = messages.join("\n");
  for (let n = 1; n <= 40; n++) {
    expect(all.match(new RegExp(`issues/${n}(?!\\d)`, "g"))).toHaveLength(1);
  }
});

test("packMessages no parte bloques", () => {
  const block = "y".repeat(1500);
  const out = packMessages([block, block, block]);
  expect(out).toEqual([`${block}\n\n${block}`, block]);
});

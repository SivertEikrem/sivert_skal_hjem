// HTTP-laget: sjekker nøkkel og oppsett, og kjører så `run`. Miljø og databasetilgang kommer
// inn utenfra, så alle grener kan testes.
//
// To slags kall:
//   pg_cron, med x-cron-secret: sender varsler (run.ts)
//   nettsiden, med innloggingen til brukeren: sender en kode på e-post (code.ts)
//
// Svarkoder for pg_cron:
//   200  alt gikk bra, eller e-postvarsler er slått av (EMAIL_ALERTS_ENABLED er ikke «true»)
//   401  mangler eller feil x-cron-secret
//   500  oppsettet mangler noe, eller kjøringen feilet helt eller delvis
// Kroppen er JSON med forklaring på norsk. Den inneholder aldri nøkler eller e-postadresser.

import { type CodeDeps, sendCode } from "./code.ts";
import { type Deps, run } from "./run.ts";
import type { ResendConfig } from "./resend.ts";

export type Env = (name: string) => string | undefined;

export type Config = {
  supabaseUrl: string;
  serviceRoleKey: string;
  resend: ResendConfig;
  telegramToken?: string;
};

export type ConfigResult =
  | { kind: "disabled" }
  | { kind: "misconfigured"; missing: string[] }
  | { kind: "ready"; config: Config };

const REQUIRED = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "RESEND_API_KEY", "EMAIL_FROM"] as const;

function value(env: Env, name: string): string | undefined {
  const v = env(name)?.trim();
  return v ? v : undefined;
}

/** Bryteren: bare nøyaktig «true» (store/små bokstaver og mellomrom spiller ingen rolle) slår på. */
export function emailAlertsEnabled(env: Env): boolean {
  return value(env, "EMAIL_ALERTS_ENABLED")?.toLowerCase() === "true";
}

export function readConfig(env: Env): ConfigResult {
  if (!emailAlertsEnabled(env)) return { kind: "disabled" };
  const missing = REQUIRED.filter((name) => !value(env, name));
  if (missing.length) return { kind: "misconfigured", missing };
  const replyTo = value(env, "EMAIL_REPLY_TO");
  const telegramToken = value(env, "TELEGRAM_BOT_TOKEN");
  return {
    kind: "ready",
    config: {
      supabaseUrl: value(env, "SUPABASE_URL")!,
      serviceRoleKey: value(env, "SUPABASE_SERVICE_ROLE_KEY")!,
      resend: {
        apiKey: value(env, "RESEND_API_KEY")!,
        from: value(env, "EMAIL_FROM")!,
        ...(replyTo ? { replyTo } : {}),
      },
      ...(telegramToken ? { telegramToken } : {}),
    },
  };
}

/** Sammenligner uten å lekke hvor mange tegn som stemte. */
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// Åpent for alle adresser: det er innloggingen i Authorization som gir tilgang, ikke hvor kallet kommer fra
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
};

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

/** Fra nettsiden. Ventede utfall gir 200 med en status som nettsiden gjør om til tekst. */
async function handleCode(jwt: string, ctx: Context): Promise<Response> {
  const cfg = readConfig(ctx.env);
  if (cfg.kind !== "ready") {
    if (cfg.kind === "misconfigured") console.error("send-email-alerts: mangler", cfg.missing.join(", "));
    return json({ status: "av" }, 200, CORS);
  }
  try {
    const status = await sendCode(ctx.buildCodeDeps(cfg.config), jwt);
    return json({ status }, status === "ikke_innlogget" ? 401 : 200, CORS);
  } catch (e) {
    console.error("send-email-alerts: kunne ikke sende kode", e);
    return json({ status: "feil" }, 200, CORS);
  }
}

export type Context = {
  env: Env;
  buildDeps(config: Config): Deps;
  buildCodeDeps(config: Config): CodeDeps;
};

export async function handle(req: Request, ctx: Context): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const jwt = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (jwt && !req.headers.has("x-cron-secret")) return await handleCode(jwt, ctx);

  const secret = value(ctx.env, "CRON_SECRET");
  const given = req.headers.get("x-cron-secret")?.trim();
  if (!secret) {
    return json({ ok: false, feil: "CRON_SECRET finnes ikke i Edge Functions → Secrets" }, 500);
  }
  if (!given) return json({ ok: false, feil: "Kallet mangler headeren x-cron-secret" }, 401);
  if (!safeEqual(given, secret)) return json({ ok: false, feil: "Feil x-cron-secret" }, 401);

  const cfg = readConfig(ctx.env);
  if (cfg.kind === "disabled") {
    return json({ ok: true, hoppet_over: "E-postvarsler er slått av (EMAIL_ALERTS_ENABLED er ikke «true»)" }, 200);
  }
  if (cfg.kind === "misconfigured") {
    return json({ ok: false, feil: `Mangler i Edge Functions → Secrets: ${cfg.missing.join(", ")}` }, 500);
  }

  let result;
  try {
    result = await run(ctx.buildDeps(cfg.config));
  } catch (e) {
    // run() fanger det meste selv. Dette er siste skanse.
    console.error("send-email-alerts: uventet feil", e);
    return json({ ok: false, feil: `Uventet feil: ${e instanceof Error ? e.message : String(e)}` }, 500);
  }
  if (!result.ok) console.error("send-email-alerts:", JSON.stringify(result));
  return json(result, result.ok ? 200 : 500);
}

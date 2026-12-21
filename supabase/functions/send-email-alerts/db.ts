// Koblingen til Supabase og Resend. Holdt så tynn som mulig: all beslutningslogikk ligger i
// run.ts og logic.ts. Denne filen testes mot en lokal Supabase (supabase start), ikke med enhetstester.

// deno-lint-ignore-file no-explicit-any
import { createClient } from "npm:@supabase/supabase-js@2";
import type { Config } from "./handler.ts";
import type { CodeDeps, Reservation } from "./code.ts";
import { DAY_MS, type Deps, type LogRow, type RejectedRow, type SentRow, type Subscriber } from "./run.ts";
import type { Trip, Watch } from "./logic.ts";
import { sendViaResend } from "./resend.ts";

const TRIP_COLUMNS =
  "id, car_model, from_name, from_city, to_name, to_city, available_at, latest_return, expire_time, last_seen_at";

async function selectAll<T>(
  db: any,
  table: string,
  columns: string,
  orderBy: string[],
  filter?: (q: any) => any,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0;; from += 1000) {
    let q = db.from(table).select(columns);
    if (filter) q = filter(q);
    for (const col of orderBy) q = q.order(col);
    const { data, error } = await q.range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data as T[]));
    if (data.length < 1000) break;
  }
  return out;
}

export function buildDeps(config: Config): Deps {
  const db = createClient(config.supabaseUrl, config.serviceRoleKey, { auth: { persistSession: false } });

  return {
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),

    loadTrips: () => selectAll<Trip>(db, "trips", TRIP_COLUMNS, ["id"]),

    async loadSubscribers() {
      // Paginert: PostgREST gir ellers bare de første 1000 radene, uten feilmelding
      const rows = await selectAll<any>(
        db,
        "email_subscriptions",
        "user_id, verified_email, profiles!inner(notifications_enabled, quiet_from, quiet_to)",
        ["user_id"],
        (q) => q.eq("enabled", true).eq("profiles.notifications_enabled", true),
      );
      return rows.map((r): Subscriber => ({
        user_id: r.user_id,
        verified_email: r.verified_email,
        quiet_from: r.profiles.quiet_from,
        quiet_to: r.profiles.quiet_to,
      }));
    },

    loadWatches: () =>
      selectAll<Watch>(db, "watched_routes", "user_id, from_city, to_city, date_from, date_to", ["id"]),

    loadSent: () => selectAll<SentRow>(db, "email_sent", "user_id, trip_id", ["user_id", "trip_id"]),

    loadRejected: () => selectAll<RejectedRow>(db, "email_rejected", "user_id, rejected_at", ["user_id"]),

    loadLog: (since) =>
      selectAll<LogRow>(
        db,
        "email_log",
        "user_id, sent_at",
        ["id"],
        (q) => q.eq("kind", "varsel").gte("sent_at", since.toISOString()),
      ),

    async getEmail(userId) {
      const { data, error } = await db.auth.admin.getUserById(userId);
      if (error) throw new Error(`auth: ${error.message}`);
      const user = data?.user;
      if (!user?.email || !user.email_confirmed_at) return null;
      return user.email;
    },

    send: (mail) => sendViaResend(config.resend, mail),

    async markSent(userId, tripIds) {
      const { error } = await db.rpc("record_email_sent", { p_user_id: userId, p_trip_ids: tripIds });
      if (error) throw new Error(error.message);
    },

    async markRejected(userId, reason) {
      const { error } = await db
        .from("email_rejected")
        .upsert(
          { user_id: userId, rejected_at: new Date().toISOString(), reason: reason.slice(0, 200) },
          { onConflict: "user_id" },
        );
      if (error) throw new Error(error.message);
    },

    async notifyAdmin(text) {
      try {
        const token = config.telegramToken;
        const { data } = await db.from("app_status").select("admin_chat_id").eq("id", 1).maybeSingle();
        if (!token || !data?.admin_chat_id) return;
        const { data: recent, error } = await db
          .from("email_log")
          .select("id")
          .eq("kind", "admin")
          .gte("sent_at", new Date(Date.now() - DAY_MS).toISOString())
          .limit(1);
        if (error || recent.length) return;
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: data.admin_chat_id, text }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) await db.from("email_log").insert({ kind: "admin" });
      } catch (e) {
        // Uten adressen, som inneholder nøkkelen til boten
        console.error("Fikk ikke sagt fra til eieren:", e instanceof Error ? e.name : "feil");
      }
    },
  };
}

export function buildCodeDeps(config: Config): CodeDeps {
  const db = createClient(config.supabaseUrl, config.serviceRoleKey, { auth: { persistSession: false } });
  return {
    async getUser(jwt) {
      const { data, error } = await db.auth.getUser(jwt);
      if (error || !data?.user?.email) return null;
      return { id: data.user.id, email: data.user.email };
    },
    async reserve(userId, email, codeHash) {
      const { data, error } = await db.rpc("create_email_code", {
        p_user_id: userId,
        p_email: email,
        p_code_hash: codeHash,
      });
      if (error) throw new Error(`create_email_code: ${error.message}`);
      return data as Reservation;
    },
    send: (mail) => sendViaResend(config.resend, mail),
  };
}

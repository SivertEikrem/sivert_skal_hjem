// Selve kjøringen. Databasen og e-posttjenesten kommer inn som avhengigheter (`Deps`),
// så hele flyten kan testes uten nettverk.
//
// Grunnregler:
//   - En bil regnes som sendt først etter at Resend har bekreftet. Feiler noe, får brukeren
//     den i neste kjøring, og vi mister aldri et varsel.
//   - Feiler vi med å lagre at noe er sendt, stopper vi hele kjøringen i stedet for å risikere
//     at samme e-post sendes hver 5. minutt. Idempotency-nøkkelen i Resend hindrer duplikat
//     når neste forsøk har nøyaktig samme biler. Har det kommet en ny bil i mellomtiden, kan
//     brukeren få de første bilene to ganger. Vi velger heller det enn å miste et varsel.
//   - Noe som er uklart eller utdatert fører til at vi ikke sender noe, med en tydelig melding.

import {
  activeWatches,
  buildEmail,
  type Email,
  idempotencyKey,
  inQuiet,
  MAX_TRIPS_PER_EMAIL,
  freshTrips,
  osloParts,
  selectFresh,
  type Trip,
  type Watch,
} from "./logic.ts";
import type { OutgoingMail, SendResult } from "./resend.ts";

export const MAX_RETRYABLE_FAILURES = 3;
// Så mange avvisninger på rad uten en eneste vellykket sending tyder på feil oppsett
// (for eksempel EMAIL_FROM eller domenet), ikke på noen få brukere med dårlige adresser.
// Feil som tydelig gjelder avsenderen stopper kjøringen med en gang (se resend.ts).
export const MAX_REJECTED_IN_A_ROW = 10;
export const PAUSE_BETWEEN_SENDS_MS = 600;
// Forsøk per kjøring, enten de lykkes eller ikke, så én kjøring holder seg godt innenfor
// tidsgrensen for Edge Functions. Resten tas i neste kjøring.
export const MAX_ATTEMPTS_PER_RUN = 100;
// Vi begynner ikke på nye sendinger etter dette. Tidsgrensen for Edge Functions er 150 sekunder,
// og blir en kjøring drept etter sending men før lagring, kan brukeren få samme e-post to ganger.
export const MAX_RUN_MS = 90_000;
// En bruker Resend har avvist prøves ikke igjen før etter så lang tid. Da kan noen få dårlige
// adresser aldri stå i veien for de gyldige, og vi hamrer ikke på Resend hvert 5. minutt.
export const REJECT_COOLDOWN_MS = 24 * 60 * 60_000;

// Gratisplanen hos Resend gir 100 e-poster i døgnet, og de deles med «Glemt passordet?».
// Varsler får høyst 70 og koder høyst 15 (se create_email_code i 008_epost.sql).
export const MAX_ALERTS_PER_DAY = 70;
// Per bruker: høyst én e-post hver halvtime og ti i døgnet. Biler som dukker opp imens, samles i neste.
export const MAX_ALERTS_PER_USER_PER_DAY = 10;
export const MIN_GAP_PER_USER_MS = 30 * 60_000;
export const DAY_MS = 24 * 60 * 60_000;
export const LAST_TODAY_NOTE =
  `Dette var dagens siste e-post. Vi sender høyst ${MAX_ALERTS_PER_USER_PER_DAY} i døgnet. ` +
  "Vil du ha alle varsler med en gang, kan du koble til Telegram på «Mine ruter».";

export type Subscriber = {
  user_id: string;
  /** Adressen brukeren har bekreftet med kode, med små bokstaver. */
  verified_email: string | null;
  quiet_from: number | null;
  quiet_to: number | null;
};
export type LogRow = { user_id: string | null; sent_at: string };
export type SentRow = { user_id: string; trip_id: string };
export type RejectedRow = { user_id: string; rejected_at: string };

export type Deps = {
  now(): Date;
  /** Pause mellom utsendelser, så vi holder oss under Resends grense for kall per sekund. */
  sleep(ms: number): Promise<void>;
  loadTrips(): Promise<Trip[]>;
  /** Brukere som har slått på e-post og ikke har pauset alle varsler. */
  loadSubscribers(): Promise<Subscriber[]>;
  loadWatches(): Promise<Watch[]>;
  loadSent(): Promise<SentRow[]>;
  loadRejected(): Promise<RejectedRow[]>;
  /** Varsler sendt på e-post siden `since`, for å holde oss under takene. */
  loadLog(since: Date): Promise<LogRow[]>;
  /** Bekreftet e-postadresse, eller null hvis brukeren ikke har en. */
  getEmail(userId: string): Promise<string | null>;
  send(mail: OutgoingMail): Promise<SendResult>;
  /** Kaster hvis det ikke ble lagret. */
  markSent(userId: string, tripIds: string[]): Promise<void>;
  /** Husker at Resend avviste denne brukeren. Kaster hvis det ikke ble lagret. */
  markRejected(userId: string, reason: string): Promise<void>;
  /** Beskjed til eieren på Telegram, høyst én i døgnet. Skal aldri kaste. */
  notifyAdmin(text: string): Promise<void>;
};

export type RunStats = {
  abonnenter: number;
  epostSendt: number;
  biler: number;
  hoppetOver: number;
  /** Brukere vi ikke prøvde fordi Resend avviste dem for mindre enn et døgn siden. */
  utsatt: number;
  /** Brukere med nye biler som venter: stille timer, eller tak per bruker. */
  venter: number;
  feil: number;
};

export type RunResult = {
  ok: boolean;
  /** Satt hvis kjøringen ble avbrutt. Forklarer hvorfor, på norsk. */
  avbrutt?: string;
  stats: RunStats;
  /** Én linje per feil. Inneholder aldri e-postadresser. */
  feil: string[];
};

/** Kort, ikke-sensitiv id til feilmeldinger. */
function who(userId: string): string {
  return `bruker ${userId.slice(0, 8)}`;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function run(deps: Deps): Promise<RunResult> {
  const stats: RunStats = { abonnenter: 0, epostSendt: 0, biler: 0, hoppetOver: 0, utsatt: 0, venter: 0, feil: 0 };
  const feil: string[] = [];
  const result = (avbrutt?: string): RunResult => ({
    ok: !avbrutt && feil.length === 0,
    ...(avbrutt ? { avbrutt } : {}),
    stats,
    feil,
  });

  let trips: Trip[];
  let subscribers: Subscriber[];
  let watches: Watch[];
  let sent: SentRow[];
  let rejected: RejectedRow[];
  let log: LogRow[];
  const now = deps.now();
  try {
    const all = await deps.loadTrips();
    trips = freshTrips(all, now);
    if (all.length && !trips.length) {
      return result(
        "Bil-listen er utdatert, så check-trips har trolig stoppet. Sender ingenting før den virker igjen.",
      );
    }
    subscribers = await deps.loadSubscribers();
    stats.abonnenter = subscribers.length;
    if (!trips.length || !subscribers.length) return result();
    [watches, sent, rejected, log] = await Promise.all([
      deps.loadWatches(),
      deps.loadSent(),
      deps.loadRejected(),
      deps.loadLog(new Date(now.getTime() - DAY_MS)),
    ]);
  } catch (e) {
    return result(`Kunne ikke lese fra databasen: ${messageOf(e)}`);
  }

  const watchesByUser = new Map<string, Watch[]>();
  for (const w of activeWatches(watches, now)) {
    const list = watchesByUser.get(w.user_id) ?? [];
    list.push(w);
    watchesByUser.set(w.user_id, list);
  }
  const sentByUser = new Map<string, Set<string>>();
  for (const s of sent) {
    const set = sentByUser.get(s.user_id) ?? new Set<string>();
    set.add(s.trip_id);
    sentByUser.set(s.user_id, set);
  }

  // Ugyldig tidsstempel gir NaN, som aldri er «nylig». Da prøver vi heller en gang for mye.
  const coolingDown = new Set(
    rejected.filter((r) => now.getTime() - Date.parse(r.rejected_at) < REJECT_COOLDOWN_MS).map((r) => r.user_id),
  );

  const logByUser = new Map<string, number[]>();
  for (const l of log) {
    if (!l.user_id) continue; // kontoen er slettet, men e-posten teller fortsatt mot døgntaket
    const list = logByUser.get(l.user_id) ?? [];
    list.push(Date.parse(l.sent_at));
    logByUser.set(l.user_id, list);
  }
  const countFor = (id: string) => logByUser.get(id)?.length ?? 0;
  // De som har fått færrest, først. Ellers ville de samme brukerne alltid tatt av døgntaket.
  const queue = [...subscribers].sort((a, b) => countFor(a.user_id) - countFor(b.user_id));
  const hour = osloParts(now).hour;
  let sentToday = log.length;

  let retryableFailures = 0; // på rad, nullstilles av en vellykket sending
  let rejectedInARow = 0;
  let attempted = 0;

  for (const sub of queue) {
    const userId = sub.user_id;
    if (attempted >= MAX_ATTEMPTS_PER_RUN) break; // resten tas i neste kjøring
    if (deps.now().getTime() - now.getTime() > MAX_RUN_MS) break; // også resten av tiden
    try {
      const fresh = selectFresh(trips, watchesByUser.get(userId) ?? [], sentByUser.get(userId) ?? new Set());
      if (!fresh.length) continue;
      if (coolingDown.has(userId)) {
        stats.utsatt++;
        continue;
      }
      // Bilene er fortsatt usendt, og kommer samlet når ventetiden er over
      const mine = logByUser.get(userId) ?? [];
      if (
        inQuiet(hour, sub.quiet_from, sub.quiet_to) ||
        mine.length >= MAX_ALERTS_PER_USER_PER_DAY ||
        mine.some((ms) => now.getTime() - ms < MIN_GAP_PER_USER_MS)
      ) {
        stats.venter++;
        continue;
      }
      if (sentToday >= MAX_ALERTS_PER_DAY) {
        await deps.notifyAdmin(
          `⚠️ Døgntaket for e-postvarsler er nådd (${MAX_ALERTS_PER_DAY}). Resten venter til det er plass igjen. ` +
            "Telegram-varslene går som vanlig.",
        );
        break;
      }
      const batch = fresh.slice(0, MAX_TRIPS_PER_EMAIL);

      const to = await deps.getEmail(userId);
      if (!to || to.toLowerCase() !== sub.verified_email) {
        // Ingen adresse, eller adressen er endret siden den ble bekreftet.
        // Ikke en feil i kjøringen: telles i hoppetOver, ellers ville én slik bruker holdt
        // hver kjøring rød og druknet ekte feil.
        stats.hoppetOver++;
        continue;
      }

      const email: Email = buildEmail(
        batch,
        fresh.length,
        mine.length + 1 === MAX_ALERTS_PER_USER_PER_DAY ? LAST_TODAY_NOTE : "",
      );
      const tripIds = batch.map((t) => t.id);
      if (attempted++ > 0) await deps.sleep(PAUSE_BETWEEN_SENDS_MS);
      const res = await deps.send({
        to,
        email,
        idempotencyKey: await idempotencyKey(userId, tripIds),
      });

      if (res.status === "fatal") {
        feil.push(res.message);
        await deps.notifyAdmin(`⚠️ E-postvarslene har stoppet.\n\n${res.message}`);
        return result(`Avbrutt: ${res.message}`);
      }
      if (res.status === "rejected") {
        stats.feil++;
        feil.push(`${who(userId)}: ${res.message}`);
        try {
          await deps.markRejected(userId, res.message);
        } catch (e) {
          feil.push(`${who(userId)}: kunne ikke lagre avvisningen (${messageOf(e)})`);
        }
        if (++rejectedInARow >= MAX_REJECTED_IN_A_ROW && stats.epostSendt === 0) {
          return result(
            `Avbrutt etter ${MAX_REJECTED_IN_A_ROW} avvisninger på rad uten en eneste vellykket sending. ` +
              `Sjekk EMAIL_FROM og at avsenderdomenet er verifisert hos Resend.`,
          );
        }
        continue;
      }
      if (res.status === "retry") {
        stats.feil++;
        feil.push(`${who(userId)}: ${res.message}`);
        if (++retryableFailures >= MAX_RETRYABLE_FAILURES) {
          return result(`Avbrutt etter ${MAX_RETRYABLE_FAILURES} midlertidige feil på rad mot Resend`);
        }
        continue;
      }

      // Sendt. Lagre det før vi går videre.
      retryableFailures = 0;
      rejectedInARow = 0;
      stats.epostSendt++;
      sentToday++;
      stats.biler += batch.length;
      try {
        await deps.markSent(userId, tripIds);
      } catch (e) {
        const msg = `${who(userId)}: e-posten ble sendt, men kunne ikke lagres som sendt (${messageOf(e)})`;
        feil.push(msg);
        return result(`Avbrutt: ${msg}`);
      }
    } catch (e) {
      // Uventet feil for én bruker skal ikke stoppe de andre
      stats.feil++;
      feil.push(`${who(userId)}: uventet feil (${messageOf(e)})`);
    }
  }

  return result();
}

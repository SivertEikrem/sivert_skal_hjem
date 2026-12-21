// E-postvarsler: samtalen med databasen og kodeutsendingen. Selve knappene tegnes i app.js.
// Laster denne filen ikke, eller er 008_epost.sql ikke kjørt, vises bare Telegram på siden.

(function () {
  const KODE_TEKST = {
    vent: "Vi sendte nettopp en kode. Vent et minutt før du ber om en ny.",
    for_mange: "Du har fått fem koder det siste døgnet. Prøv igjen i morgen.",
    fullt: "Vi kan ikke sende flere koder i dag. Prøv igjen i morgen, eller bruk Telegram.",
    av: "E-postvarsler er ikke tilgjengelig akkurat nå. Prøv igjen senere, eller bruk Telegram.",
  };
  const BEKREFT_TEKST = {
    feil: "Koden stemmer ikke. Sjekk sifrene og prøv igjen.",
    for_mange: "For mange forsøk. Be om en ny kode.",
    utlopt: "Koden er utløpt. Be om en ny.",
  };
  const NOE_GIKK_GALT = "Noe gikk galt. Prøv igjen.";

  // 008_epost.sql er ikke kjørt ennå: da skal brukeren ikke se en feilmelding, bare ingenting
  function isNotInstalled(err) {
    return !!err && (err.code === "PGRST205" || err.code === "42P01");
  }

  // Alle funksjonene svarer { ok } eller { ok: false, text } og kaster aldri
  function createEmailAlerts(sb, user) {
    const email = (user.email ?? "").toLowerCase();
    const state = { available: false, enabled: false, verified: false };

    async function attempt(fn) {
      try {
        return await fn();
      } catch (err) {
        console.error(err);
        return { ok: false, text: NOE_GIKK_GALT };
      }
    }

    return {
      state,

      async load() {
        const { data, error } = await sb
          .from("email_subscriptions")
          .select("enabled, verified_email")
          .eq("user_id", user.id)
          .maybeSingle();
        if (error) {
          if (!isNotInstalled(error)) console.error(error);
          return state; // e-postvalget skjules, resten av siden virker som før
        }
        state.available = !!email;
        state.verified = !!email && data?.verified_email === email;
        state.enabled = state.verified && !!data?.enabled;
        return state;
      },

      /** Slår på eller av. Å slå på krever at adressen er bekreftet (state.verified). */
      setEnabled: (want) =>
        attempt(async () => {
          const { error } = await sb.rpc("set_email_alerts", { p_enabled: want });
          if (error) throw error;
          state.enabled = want;
          return { ok: true };
        }),

      sendCode: () =>
        attempt(async () => {
          const { data, error } = await sb.functions.invoke("send-email-alerts", { body: {} });
          if (error) throw error;
          if (data?.status === "ok") return { ok: true };
          return { ok: false, status: data?.status, text: KODE_TEKST[data?.status] ?? NOE_GIKK_GALT };
        }),

      confirm: (input) =>
        attempt(async () => {
          const code = String(input).replace(/\s/g, "");
          if (!/^\d{6}$/.test(code)) return { ok: false, text: "Koden har seks siffer." };
          const { data, error } = await sb.rpc("confirm_email_code", { p_code: code });
          if (error) throw error;
          if (data !== "ok") return { ok: false, text: BEKREFT_TEKST[data] ?? NOE_GIKK_GALT };
          state.verified = true;
          state.enabled = true;
          return { ok: true };
        }),
    };
  }

  globalThis.EmailAlerts = { createEmailAlerts, isNotInstalled };
})();

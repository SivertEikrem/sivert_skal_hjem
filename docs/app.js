const $ = (id) => document.getElementById(id);

let user = null;
let profile = null;
let watches = [];
let trips = [];
let tipCities = [];
let cityData = { cities: [], resolve: () => null };
let linkPoll = null;
let emailAlerts = null; // fra email.js
let selectedCity = null;
const map = createRouteMap($("map-fig"), {
  onCityClick: (city) => {
    selectedCity = selectedCity === city ? null : city;
    map.setData({ selected: selectedCity });
  },
});

// ------------------------------------------------------------ oppstart

(async () => {
  // Sjekk mot serveren, ikke bare lokalt lagret økt
  const { data, error } = await sb.auth.getUser();
  if (error || !data?.user) {
    await sb.auth.signOut().catch(() => {});
    location.replace("login.html");
    return;
  }
  user = data.user;

  try {
    const [p, w, t, c, tc] = await Promise.all([loadProfile(), loadWatches(), loadTrips(), loadCities(), loadTipCities()]);
    profile = p;
    watches = w;
    trips = t;
    cityData = c;
    tipCities = tc;
    emailAlerts = window.EmailAlerts?.createEmailAlerts(sb, user) ?? null;
    await emailAlerts?.load();
  } catch (err) {
    console.error(err);
    document.body.append(el("p", { class: "page notice error" }, "Klarte ikke å hente data. Last siden på nytt."));
    return;
  }

  const cityNames = cityData.cities.map(pen);
  ["from", "to", "tip-city"].forEach((id) => citySuggest($(id), cityNames));
  $("date-from").min = todayOslo();
  $("date-to").min = todayOslo();
  channelsChanged();
  renderTips();
  renderSettings();
  $("account-email").textContent = user.email ?? "";
  $("page").hidden = false;
  if (location.hash === "#epost") $("epost").scrollIntoView({ block: "center" }); // lenken nederst i e-postene
  renderFreshness($("routes-updated"), await loadLastCheck());

  // Hold turene oppdatert
  setInterval(refreshTrips, 3 * 60 * 1000);
})();

// ------------------------------------------------------------ byforslag

// Egen forslagsliste i stedet for nettleserens <datalist>: Safari skiller mellom
// store og små æ, ø og å, så «ålesund» ga ingen treff på «Ålesund».
function citySuggest(input, names) {
  const listId = `${input.id}-forslag`;
  const list = el("ul", { class: "suggest", id: listId, role: "listbox", "aria-label": "Byer", hidden: true });
  let active = -1;

  input.removeAttribute("list");
  for (const [k, v] of Object.entries({
    role: "combobox",
    "aria-autocomplete": "list",
    "aria-controls": listId,
    "aria-expanded": "false",
    autocorrect: "off",
    spellcheck: "false",
  })) {
    input.setAttribute(k, v);
  }
  input.after(list);

  const close = () => {
    list.hidden = true;
    active = -1;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  };

  const choose = (name) => {
    input.value = name;
    close();
  };

  const open = () => {
    const q = input.value.trim().toLowerCase();
    const starts = names.filter((n) => n.toLowerCase().startsWith(q));
    const contains = names.filter((n) => !starts.includes(n) && n.toLowerCase().includes(q));
    const hits = [...starts, ...contains];
    if (!hits.length) return close();
    active = -1;
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren(
      ...hits.map((n, i) =>
        el("li", { id: `${listId}-${i}`, role: "option", "aria-selected": "false", onclick: () => choose(n) }, n),
      ),
    );
    list.hidden = false;
    list.scrollTop = 0;
    input.setAttribute("aria-expanded", "true");
  };

  const move = (step) => {
    const items = [...list.children];
    active = active < 0 && step < 0 ? items.length - 1 : (active + step + items.length) % items.length;
    items.forEach((li, i) => li.setAttribute("aria-selected", String(i === active)));
    items[active].scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", items[active].id);
  };

  input.addEventListener("input", open);
  input.addEventListener("click", open);
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (list.hidden) open();
      if (!list.hidden) move(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      choose(list.children[active].textContent);
    } else if (e.key === "Enter" || e.key === "Escape") {
      close();
    }
  });
  // Behold fokus i feltet når man trykker i listen, ellers lukkes den før valget registreres
  list.addEventListener("mousedown", (e) => e.preventDefault());
}

$("logout").addEventListener("click", async () => {
  await sb.auth.signOut();
  location.replace("login.html");
});

async function loadProfile() {
  const { data, error } = await sb.from("profiles").select("*").eq("id", user.id).single();
  if (error) throw error;
  return data;
}

async function loadWatches() {
  const { data, error } = await sb.from("watched_routes").select("*").order("created_at");
  if (error) throw error;
  return data;
}

async function refreshTrips() {
  try {
    trips = await loadTrips();
    renderWatches();
    renderFreshness($("routes-updated"), await loadLastCheck());
  } catch (err) {
    console.error(err);
  }
}

// ------------------------------------------------------------ varselvalg

const channelsOn = () => ({ telegram: !!profile.telegram_chat_id, email: !!emailAlerts?.state.enabled });

// Valgene står øverst til minst ett er på. Da flyttes de ned til innstillingene.
function placeChannels() {
  const on = channelsOn();
  const any = on.telegram || on.email;
  const home = any ? $("channels-settings") : $("channels-top");
  if ($("channels").parentElement !== home) home.append($("channels"));
  $("channels-top").hidden = any;
  $("channels-settings").hidden = !any;
}

function channelsChanged(message = "") {
  $("channels-done").textContent = message;
  $("channels-done").hidden = !message;
  renderTelegram();
  renderEmail();
  placeChannels();
  renderWatches();
}

function setStatus(id, on, text) {
  $(id).textContent = text;
  $(id).className = on ? "status on" : "status";
}

const button = (text, onclick, cls = "btn") => el("button", { class: cls, type: "button", onclick }, text);

// ------------------------------------------------------------ Telegram

function renderTelegram() {
  const connected = !!profile.telegram_chat_id;
  setStatus("tg-status", connected, connected ? "På" : "Av");
  if (connected) {
    $("tg-text").textContent = profile.telegram_username
      ? `Koblet til som @${profile.telegram_username}. Varslene kommer med en gang.`
      : "Koblet til. Varslene kommer med en gang.";
    $("tg-actions").replaceChildren(button("Koble fra", unlinkTelegram, "link-btn subtle"));
    return;
  }
  $("tg-text").textContent = "Melding på mobilen i det en bil blir ledig. Du trenger Telegram-appen.";
  $("tg-actions").replaceChildren(button("Koble til Telegram", startLink));
}

async function unlinkTelegram() {
  const { error } = await sb.rpc("unlink_telegram");
  if (error) return alert("Klarte ikke å koble fra. Prøv igjen.");
  profile = await loadProfile();
  channelsChanged();
}

async function startLink(e) {
  const btn = e.currentTarget;
  btn.disabled = true;
  const { data: code, error } = await sb.rpc("create_telegram_link_code");
  btn.disabled = false;
  if (error || !code) {
    $("tg-text").textContent = "Klarte ikke å lage en koblingslenke. Prøv igjen.";
    return;
  }

  const link = `https://t.me/${BOT_USERNAME}?start=${code}`;
  $("tg-text").textContent =
    "Åpne Telegram og trykk Start. Siden oppdaterer seg selv når koblingen er klar. Lenken virker i 15 minutter.";
  $("tg-actions").replaceChildren(
    el("a", { class: "btn", href: link, target: "_blank", rel: "noopener" }, "Åpne Telegram"),
    el("span", { class: "muted" }, "Venter på Telegram …"),
  );

  // Se etter at koblingen er gjort
  clearInterval(linkPoll);
  const started = Date.now();
  linkPoll = setInterval(async () => {
    if (Date.now() - started > 15 * 60 * 1000) {
      clearInterval(linkPoll);
      renderTelegram();
      return;
    }
    try {
      const p = await loadProfile();
      if (p.telegram_chat_id) {
        clearInterval(linkPoll);
        profile = p;
        channelsChanged("Telegram er koblet til. Du finner valget igjen under Varselinnstillinger.");
      }
    } catch (_) {}
  }, 3000);
}

// ------------------------------------------------------------ e-post

let emailStep = "start"; // eller "code", mens vi venter på koden

function emailError(text = "") {
  $("email-msg").textContent = text;
  $("email-msg").hidden = !text;
}

function renderEmail() {
  const { available, enabled } = emailAlerts?.state ?? {};
  $("epost").hidden = !available;
  if (!available) return;
  setStatus("email-status", enabled, enabled ? "På" : "Av");

  if (enabled) {
    $("email-text").textContent =
      `Sendes til ${user.email}. Du får høyst én e-post hver halvtime og ti i døgnet. Flere biler samles i samme e-post.`;
    $("email-actions").replaceChildren(button("Slå av", turnOffEmail, "link-btn subtle"));
    return;
  }

  if (emailStep === "code") {
    $("email-text").textContent =
      `Vi har sendt en kode til ${user.email}. Finner du den ikke, sjekk søppelposten.`;
    const input = el("input", {
      class: "input code-input",
      id: "email-code",
      inputmode: "numeric",
      autocomplete: "one-time-code",
      maxlength: "7",
      placeholder: "123456",
    });
    $("email-actions").replaceChildren(
      el(
        "form",
        { class: "code-form", novalidate: true, onsubmit: confirmEmailCode },
        el("div", { class: "field" }, el("label", { for: "email-code" }, "Kode"), input),
        el("button", { class: "btn", type: "submit" }, "Bekreft"),
      ),
      button("Send ny kode", requestEmailCode, "link-btn"),
      button("Avbryt", () => {
        emailStep = "start";
        emailError();
        renderEmail();
      }, "link-btn subtle"),
    );
    return;
  }

  $("email-text").textContent =
    `Du trenger ingen app. Kommer til ${user.email}. Bilene forsvinner fort, så følg med i innboksen.`;
  $("email-actions").replaceChildren(button("Få varsler på e-post", turnOnEmail, "btn btn-quiet"));
}

const emailOnText = () => `E-postvarsler er slått på for ${user.email}. Du finner valget igjen under Varselinnstillinger.`;

async function turnOnEmail(e) {
  // Er adressen bekreftet før, trengs ingen ny kode
  if (!emailAlerts.state.verified) return requestEmailCode(e);
  const btn = e.currentTarget;
  btn.disabled = true;
  const res = await emailAlerts.setEnabled(true);
  btn.disabled = false;
  emailError(res.text);
  if (res.ok) channelsChanged(emailOnText());
}

async function requestEmailCode(e) {
  const btn = e.currentTarget;
  btn.disabled = true;
  emailError();
  const res = await emailAlerts.sendCode();
  btn.disabled = false;
  // «vent» betyr at en kode allerede er på vei, så da skal feltet også vises
  if (res.ok || res.status === "vent") {
    emailStep = "code";
    renderEmail();
    $("email-code").focus();
  }
  emailError(res.text);
}

async function confirmEmailCode(e) {
  e.preventDefault();
  const btn = e.currentTarget.querySelector("button");
  btn.disabled = true;
  const res = await emailAlerts.confirm($("email-code").value);
  btn.disabled = false;
  emailError(res.text);
  if (!res.ok) return $("email-code").select();
  emailStep = "start";
  channelsChanged(emailOnText());
}

async function turnOffEmail(e) {
  const btn = e.currentTarget;
  btn.disabled = true;
  const res = await emailAlerts.setEnabled(false);
  btn.disabled = false;
  emailError(res.text);
  if (res.ok) channelsChanged();
}

// ------------------------------------------------------------ ruter

function watchTitle(w) {
  const period = formatPeriod(w.date_from, w.date_to);
  return [
    el("span", {}, w.from_city ? pen(w.from_city) : "Hvor som helst"),
    routeLine(),
    el("span", {}, w.to_city ? pen(w.to_city) : "hvor som helst"),
    period ? el("span", { class: "watch-dates" }, period) : null,
  ];
}

// ------------------------------------------------------------ mønstre per rute

const UKEDAGER_FLERTALL = ["mandager", "tirsdager", "onsdager", "torsdager", "fredager", "lørdager", "søndager"];
const statsCache = new Map(); // "FRA|TIL" -> Promise<stats | null>

function loadRouteStats(w) {
  const key = `${w.from_city ?? ""}|${w.to_city ?? ""}`;
  if (!statsCache.has(key)) {
    statsCache.set(
      key,
      sb
        .rpc("route_stats", { p_from: w.from_city, p_to: w.to_city })
        .then(({ data, error }) => (error ? (console.error(error), null) : (data?.[0] ?? null)))
        .catch(() => null),
    );
  }
  return statsCache.get(key);
}

function statsText(st) {
  if (!st || !st.historikk_fra) return null;
  const startDays = (Date.now() - new Date(st.historikk_fra).getTime()) / 86_400_000;
  const since = formatDato(st.historikk_fra).replace(/ kl\..*$/, "");

  if (!st.biler_90_dager) {
    return `Ingen biler på denne ruten siden vi begynte å følge med ${since}.`;
  }
  const n = st.biler_30_dager;
  const parts = [];
  parts.push(
    startDays < 30
      ? `${st.biler_90_dager} ${st.biler_90_dager === 1 ? "bil" : "biler"} siden ${since}`
      : `${n} ${n === 1 ? "bil" : "biler"} de siste 30 dagene`,
  );
  if (st.biler_90_dager >= 3 && st.vanligste_dag) parts.push(`oftest på ${UKEDAGER_FLERTALL[st.vanligste_dag - 1]}`);
  let text = parts.join(", ") + ".";
  if (st.snitt_timer != null) {
    const t = Number(st.snitt_timer);
    text += t < 1 ? " Bilene forsvinner som regel i løpet av en time." : ` En bil ligger ute i snitt ${Math.round(t)} timer.`;
  }
  return text;
}

function statsLine(w) {
  const p = el("p", { class: "watch-stats muted" });
  p.hidden = true;
  loadRouteStats(w).then((st) => {
    const text = statsText(st);
    if (text) {
      p.textContent = text;
      p.hidden = false;
    }
  });
  return p;
}

function renderWatches() {
  const box = $("watches");
  const now = Date.now();
  const live = trips.filter((t) => !t.expire_time || new Date(t.expire_time).getTime() > now);


  // Kartet viser bilene som passer rutene dine, og rutene du følger
  const mine = live.filter((t) => watches.some((w) => matchesWatch(t, w)));
  $("map-fig").hidden = !watches.length;
  map.setData({ trips: mine, planned: watches.map((w) => ({ from: w.from_city, to: w.to_city })) });

  if (!watches.length) {
    box.replaceChildren(
      el(
        "p",
        { class: "watch-empty" },
        "Du følger ingen ruter ennå. Velg hvor du vil reise fra og til over. La ett av feltene stå tomt for å følge alt fra eller til en by.",
      ),
    );
    return;
  }

  box.replaceChildren(
    ...watches.map((w) => {
      const matches = live.filter((t) => matchesWatch(t, w));
      const count = matches.length === 1 ? "1 ledig" : `${matches.length} ledige`;

      const when = w.date_from || w.date_to ? "i denne perioden" : "akkurat nå";
      const on = channelsOn();
      const where = [on.telegram && "på Telegram", on.email && "på e-post"].filter(Boolean).join(" og ");
      const empty = where
        ? `Ingen ledige biler ${when}. Du får varsel ${where} når det dukker opp en.`
        : `Ingen ledige biler ${when}. Velg hvordan du vil ha varsler øverst på siden, så sier vi fra når det dukker opp en.`;

      return el(
        "article",
        { class: "watch" },
        el(
          "div",
          { class: "watch-head" },
          el("h3", {}, ...watchTitle(w), el("span", { class: "watch-count" }, count)),
          el(
            "button",
            { class: "link-btn subtle", type: "button", onclick: () => removeWatch(w) },
            "Slutt å følge",
          ),
        ),
        statsLine(w),
        matches.length ? el("ul", { class: "board" }, matches.map(tripRow)) : el("p", { class: "watch-empty" }, empty),
      );
    }),
  );
}

function showRouteMsg(text, kind = "error") {
  const m = $("route-msg");
  m.textContent = text;
  m.className = "notice " + kind;
  m.hidden = !text;
}

$("add-route").addEventListener("submit", async (e) => {
  e.preventDefault();
  showRouteMsg("");
  const fromText = $("from").value.trim();
  const toText = $("to").value.trim();

  if (!fromText && !toText) return showRouteMsg("Fyll inn minst ett av feltene, fra eller til.");

  const from = fromText ? cityData.resolve(fromText) : null;
  const to = toText ? cityData.resolve(toText) : null;
  if (fromText && !from) return showRouteMsg(`Finner ikke «${fromText}». Velg en by fra listen.`);
  if (toText && !to) return showRouteMsg(`Finner ikke «${toText}». Velg en by fra listen.`);
  if (from && to && from === to) return showRouteMsg("Fra og til kan ikke være samme by.");

  // Valgfri periode. Er bare én dato fylt inn, gjelder ruten den ene dagen.
  let dateFrom = $("date-from").value || null;
  let dateTo = $("date-to").value || null;
  if (dateFrom && !dateTo) dateTo = dateFrom;
  if (dateTo && !dateFrom) dateFrom = dateTo;
  if (dateFrom && dateTo < dateFrom) return showRouteMsg("Til-datoen kan ikke være før fra-datoen.");
  if (dateTo && dateTo < todayOslo()) return showRouteMsg("Perioden er allerede passert. Velg datoer fra i dag og fremover.");

  const { data, error } = await sb
    .from("watched_routes")
    .insert({ from_city: from, to_city: to, date_from: dateFrom, date_to: dateTo })
    .select()
    .single();
  if (error) {
    if (error.code === "23505") return showRouteMsg("Du følger allerede denne ruten for de samme datoene.");
    if (error.message === "route_limit") return showRouteMsg("Du kan følge maks 20 ruter. Fjern en rute før du legger til en ny.");
    console.error(error);
    return showRouteMsg("Klarte ikke å lagre ruten. Prøv igjen.");
  }

  watches.push(data);
  $("from").value = "";
  $("to").value = "";
  $("date-from").value = "";
  $("date-to").value = "";
  $("dates").open = false;
  renderWatches();
});

async function removeWatch(w) {
  const { error } = await sb.from("watched_routes").delete().eq("id", w.id);
  if (error) return showRouteMsg("Klarte ikke å fjerne ruten. Prøv igjen.");
  watches = watches.filter((x) => x.id !== w.id);
  renderWatches();
}

// ------------------------------------------------------------ tips fra hjemferd.no

async function loadTipCities() {
  const { data, error } = await sb.from("tip_cities").select("*").order("created_at");
  if (error) throw error;
  return data;
}

function showTipMsg(text, kind = "error") {
  const m = $("tip-msg");
  m.textContent = text;
  m.className = "notice " + kind;
  m.hidden = !text;
}

function renderTips() {
  const list = $("tip-list");
  if (!tipCities.length) {
    list.replaceChildren(el("li", { class: "chips-empty muted" }, "Du følger ingen byer ennå."));
    return;
  }
  list.replaceChildren(
    ...tipCities.map((t) =>
      el(
        "li",
        { class: "chip" },
        pen(t.city),
        el(
          "button",
          {
            type: "button",
            class: "chip-remove",
            "aria-label": `Slutt å følge ${pen(t.city)}`,
            onclick: async () => {
              const { error } = await sb.from("tip_cities").delete().eq("id", t.id);
              if (error) return showTipMsg("Klarte ikke å fjerne byen. Prøv igjen.");
              tipCities = tipCities.filter((x) => x.id !== t.id);
              renderTips();
            },
          },
          "×",
        ),
      ),
    ),
  );
}

$("add-tip").addEventListener("submit", async (e) => {
  e.preventDefault();
  showTipMsg("");
  const raw = $("tip-city").value.trim();
  if (raw.length < 2) return showTipMsg("Skriv inn navnet på en by.");
  // Bruk den kjente byen hvis den finnes, ellers teksten slik den er skrevet
  const city = cityData.resolve(raw) ?? raw.toUpperCase().replace(/\s+/g, " ");
  if (tipCities.some((t) => t.city === city)) return showTipMsg("Du følger allerede denne byen.");

  const { data, error } = await sb.from("tip_cities").insert({ city }).select().single();
  if (error) {
    if (error.code === "23505") return showTipMsg("Du følger allerede denne byen.");
    if (error.message === "tip_limit") return showTipMsg("Du kan følge maks 10 byer. Fjern en før du legger til en ny.");
    console.error(error);
    return showTipMsg("Klarte ikke å lagre byen. Prøv igjen.");
  }
  tipCities.push(data);
  $("tip-city").value = "";
  renderTips();
});

// ------------------------------------------------------------ innstillinger

function flash(id) {
  const n = $(id);
  n.hidden = false;
  clearTimeout(n._t);
  n._t = setTimeout(() => (n.hidden = true), 1800);
}

function renderQuiet() {
  const toggle = $("quiet-toggle");
  const fromSel = $("quiet-from");
  const toSel = $("quiet-to");
  const on = profile.quiet_from != null && profile.quiet_to != null;

  if (!fromSel.options.length) {
    for (let h = 0; h < 24; h++) {
      fromSel.append(el("option", { value: String(h) }, `${pad(h)}:00`));
      toSel.append(el("option", { value: String(h) }, `${pad(h)}:00`));
    }
  }
  toggle.checked = on;
  fromSel.value = String(on ? profile.quiet_from : 23);
  toSel.value = String(on ? profile.quiet_to : 7);
  $("quiet-row").hidden = !on;
  $("quiet-help").hidden = !on;

  const save = async () => {
    const enabled = toggle.checked;
    let from = enabled ? Number(fromSel.value) : null;
    let to = enabled ? Number(toSel.value) : null;
    if (enabled && from === to) {
      toSel.value = String((from + 8) % 24);
      to = Number(toSel.value);
    }
    const { error } = await sb.from("profiles").update({ quiet_from: from, quiet_to: to }).eq("id", user.id);
    if (error) {
      console.error(error);
      return alert("Klarte ikke å lagre. Prøv igjen.");
    }
    profile.quiet_from = from;
    profile.quiet_to = to;
    $("quiet-row").hidden = !enabled;
    $("quiet-help").hidden = !enabled;
    flash("quiet-saved");
  };
  toggle.onchange = save;
  fromSel.onchange = save;
  toSel.onchange = save;
}

function renderSettings() {
  renderQuiet();
  const toggle = $("notify-toggle");
  toggle.checked = profile.notifications_enabled;
  toggle.onchange = async () => {
    const value = toggle.checked;
    const { error } = await sb.from("profiles").update({ notifications_enabled: value }).eq("id", user.id);
    if (error) {
      toggle.checked = !value;
      return alert("Klarte ikke å lagre. Prøv igjen.");
    }
    profile.notifications_enabled = value;
    flash("notify-saved");
  };

  const hoursBox = $("hours");
  const selected = new Set(profile.digest_hours ?? []);
  hoursBox.replaceChildren(
    ...Array.from({ length: 24 }, (_, h) =>
      el(
        "button",
        {
          type: "button",
          "aria-pressed": String(selected.has(h)),
          "aria-label": `Klokka ${pad(h)}`,
          onclick: async (e) => {
            const btn = e.currentTarget;
            const next = new Set(profile.digest_hours ?? []);
            next.has(h) ? next.delete(h) : next.add(h);
            const arr = [...next].sort((a, b) => a - b);
            btn.setAttribute("aria-pressed", String(next.has(h)));
            const { error } = await sb.from("profiles").update({ digest_hours: arr }).eq("id", user.id);
            if (error) {
              btn.setAttribute("aria-pressed", String(!next.has(h)));
              return alert("Klarte ikke å lagre. Prøv igjen.");
            }
            profile.digest_hours = arr;
            flash("hours-saved");
          },
        },
        pad(h),
      ),
    ),
  );
}

// ------------------------------------------------------------ konto

$("delete-start").addEventListener("click", () => {
  $("delete-confirm").hidden = false;
  $("delete-start").hidden = true;
  $("delete-no").focus();
});

$("delete-no").addEventListener("click", () => {
  $("delete-confirm").hidden = true;
  $("delete-start").hidden = false;
  $("delete-msg").hidden = true;
});

$("delete-yes").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  const { error } = await sb.rpc("delete_my_account");
  if (error) {
    console.error(error);
    btn.disabled = false;
    $("delete-msg").textContent = "Klarte ikke å slette kontoen. Prøv igjen om litt.";
    $("delete-msg").hidden = false;
    return;
  }
  await sb.auth.signOut().catch(() => {});
  location.replace("login.html?slettet=1");
});

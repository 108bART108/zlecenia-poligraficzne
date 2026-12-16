// =====================================================================================
//  IB Projekt Printing — pliki do druku (Cloudflare Worker + R2)
//
//  Klient/grafik dostaje link /u/<token> i wgrywa pliki (także kilka GB — w częściach).
//  Ty dostajesz push na telefon, w tabeli zleceń sprawdzasz pliki i klikasz „Zatwierdź
//  i przekaż drukarni". Drukarnia widzi zatwierdzone pliki w panelu wycen albo pod
//  własnym linkiem /d/<token> (bez logowania), jeśli zlecenie nie szło przez panel.
//
//  Ustawienia Workera (Settings → Bindings / Variables and Secrets):
//    PLIKI        — powiązanie R2 z bucketem „ibprojekt-pliki”            (binding)
//    SEKRET       — długi losowy ciąg do podpisywania linków             (secret)
//    NTFY_TOPIC   — temat ntfy z powiadomieniami na telefon              (secret)
//    NTFY_TOKEN   — token konta ntfy.sh (własny limit wiadomości)        (secret)
//    ADMINI       — e-maile admina, po przecinku                          (variable)
//    PROJEKT      — panel-wycen-ibprojekt                                 (variable)
//    ORIGINS      — skąd wolno wołać API, po przecinku                    (variable)
//
//  Mail do drukarni po zatwierdzeniu plików (wysyłka przez SMTP skrzynki pocztowej):
//    SMTP_HOST    — np. smtp.gmail.com, później serwer poczty Hostido      (variable)
//    SMTP_PORT    — 465 (SSL) albo 587 (STARTTLS)                          (variable)
//    SMTP_USER    — login skrzynki                                         (variable)
//    SMTP_PASS    — hasło skrzynki / hasło aplikacji                       (secret)
//    MAIL_FROM    — opcjonalnie, np. „IB Projekt Printing <bz@ibprojekt.eu>” (variable)
//    MAIL_KOPIA   — opcjonalnie, adres dostający ukrytą kopię każdego maila (variable)
// =====================================================================================

import { connect } from "cloudflare:sockets";

const DNI_LINKU = 90;            // ważność linku do wgrania plików (klient często zleca druk wcześniej, pliki przysyła później)
const DNI_AKCEPTACJI = 14;       // ważność linku do akceptacji proofa przez klienta
const DNI_PRZECHOWANIA = 60;     // pliki do druku i proofy kasujemy 60 dni po wgraniu (sam link i zlecenie zostają)
const DNI_LINKU_DRUKARNI = 30;   // ważność linku dla drukarni
const MAX_CZESC = 50 * 1024 * 1024;   // Worker na darmowym planie przyjmuje do 100 MB w żądaniu

export default {
  // Zegar Cloudflare (Triggers → Cron, np. „*/30 * * * *”): punktualnie uruchamia boty na GitHubie,
  // bo GitHub potrafi opóźniać własne harmonogramy o wiele godzin.
  // GH_TOKEN — token GitHub z uprawnieniem „Actions: Read and write” do repozytoriów botów (secret)
  // GH_WORKFLOWY — np. „108bART108/zlecenia-poligraficzne/sledzenie.yml,108bART108/panel-wycen/licytacja.yml” (variable)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sprzatanie(env).catch((e) => console.log("sprzątanie:", e.message)));
    ctx.waitUntil(przypomnienia(env).catch((e) => console.log("przypomnienia:", e.message)));
    if (!env.GH_TOKEN || !env.GH_WORKFLOWY) return;
    for (const w of String(env.GH_WORKFLOWY).split(",").map((x) => x.trim()).filter(Boolean)) {
      const [wlasciciel, repo, plik] = w.split("/");
      ctx.waitUntil(fetch(`https://api.github.com/repos/${wlasciciel}/${repo}/actions/workflows/${plik}/dispatches`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "ibprojekt-pliki", "Content-Type": "application/json" },
        body: JSON.stringify({ ref: "main" }),
      }).then((r) => { if (!r.ok) console.log("GitHub", w, r.status); }));
    }
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = naglowkiCors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      const r = await obsluz(req, env, url);
      Object.entries(cors).forEach(([k, v]) => r.headers.set(k, v));
      return r;
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error(e);
      return json({ blad: e.message || "Błąd serwera" }, status, cors);
    }
  },
};

async function obsluz(req, env, url) {
  const p = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const m = req.method;

  // --- strona i API dla klienta (link bez logowania)
  if (p[0] === "u" && p[1]) {
    const zid = await zidZTokenu(env, "klient", p[1]);
    if (p.length === 2 && m === "GET") return html(stronaWgrywania(p[1]));
    if (p[2] === "info" && m === "GET") {
      const man = await manifest(env, zid);
      return json({ tytul: man.tytul, waznyDo: man.waznyDo, pliki: (await plikiZlecenia(env, zid)).map((f) => ({ nazwa: f.nazwa, rozmiar: f.rozmiar })) });
    }
    const w = await wgrywanie(req, env, url, p[2], zid, "pliki", async (man, nazwa, rozmiar) => {
      await zapiszManifest(env, zid, { ...man, ostatnieWgranie: new Date().toISOString() });
      await push(env, `📁 Klient wgrał plik — ${man.tytul || "zlecenie"}`, `${nazwa} (${mb(rozmiar)})\nSprawdź i zatwierdź w tabeli zleceń.`);
    });
    if (w) return w;
  }

  // --- strona i API dla drukarni (link bez logowania; ta sama strona jest osadzona w panelu wycen)
  if (p[0] === "d" && p[1]) {
    const zid = await zidZTokenu(env, "drukarnia", p[1]);
    if (p.length === 2 && m === "GET") return html(stronaDrukarni(url.searchParams.has("panel")));
    if (p[2] === "info" && m === "GET") {
      const man = await manifest(env, zid);
      return json({
        tytul: man.tytul || "", zatwierdzono: man.zatwierdzono || null, waznyDo: man.drukarniaWaznyDo,
        pliki: await zLinkami(env, await plikiPrzekazane(env, zid, man), url.origin),
        proofy: await zLinkami(env, await plikiZlecenia(env, zid, "proof"), url.origin),
        wiadomosci: man.wiadomosci || [], proofStatus: man.proofStatus || null,
      });
    }
    if (p[2] === "wiadomosc" && m === "POST") {
      const dane = await req.json();
      const tekst = String(dane.tekst || "").trim().slice(0, 4000);
      const istniejace = new Set((await plikiZlecenia(env, zid, "proof")).map((f) => f.nazwa));
      const pliki = (Array.isArray(dane.pliki) ? dane.pliki : []).map(bezpiecznaNazwa).filter((n) => istniejace.has(n)).slice(0, 50);
      if (!tekst && !pliki.length) throw blad(400, "Napisz komentarz albo dołącz plik.");
      const man = await manifest(env, zid);
      man.wiadomosci = [...(man.wiadomosci || []), { od: "drukarnia", tekst, pliki, kiedy: new Date().toISOString() }].slice(-100);
      man.odDrukarniNowe = true;
      if (pliki.length) man.proofStatus = "czeka";
      man.drukarniaWaznyDo = new Date(Math.max(Date.parse(man.drukarniaWaznyDo || 0), Date.now() + DNI_LINKU_DRUKARNI * 864e5)).toISOString();
      await zapiszManifest(env, zid, man);
      const tytul = man.tytul || "zlecenie";
      await push(env, pliki.length ? `🖨 Drukarnia przesłała proof do akceptacji — ${tytul}` : `💬 Uwagi od drukarni — ${tytul}`,
        `${tekst || "(bez komentarza)"}${pliki.length ? "\n\nPliki: " + pliki.join(", ") : ""}\n\nSprawdź w tabeli zleceń (przycisk 📁).`);
      return json({ ok: true });
    }
    const w = await wgrywanie(req, env, url, p[2], zid, "proof", null);
    if (w) return w;
  }

  // --- akceptacja proofa przez klienta (link bez logowania; klient nie widzi drukarni)
  if (p[0] === "a" && p[1]) {
    const zid = await zidZTokenu(env, "akceptacja", p[1]);
    if (p.length === 2 && m === "GET") return html(stronaAkceptacji());
    const man = await manifest(env, zid);
    if (p[2] === "info" && m === "GET") {
      return json({ tytul: man.tytul || "", tekst: man.akceptacja.tekst || "", wyslano: man.akceptacja.wyslano, waznyDo: man.akceptacja.waznyDo,
        status: man.akceptacja.status, pliki: await proofyDlaKlienta(env, url, zid, man), odpowiedzi: (man.wiadomosciKlient || []).filter((w) => w.od === "klient" && w.kiedy > man.akceptacja.wyslano) });
    }
    if (p[2] === "odpowiedz" && m === "POST") {
      const dane = await req.json();
      const decyzja = dane.decyzja === "akceptuje" ? "akceptuje" : "poprawki";
      const tekst = String(dane.tekst || "").trim().slice(0, 4000);
      if (decyzja === "poprawki" && !tekst) throw blad(400, "Napisz, co trzeba poprawić.");
      man.wiadomosciKlient = [...(man.wiadomosciKlient || []), { od: "klient", decyzja, tekst, kiedy: new Date().toISOString() }].slice(-100);
      man.akceptacja.status = decyzja === "akceptuje" ? "zaakceptowany" : "poprawki";
      man.odKlientaNowe = true;
      await zapiszManifest(env, zid, man);
      const tytul = man.tytul || "zlecenie";
      await push(env, decyzja === "akceptuje" ? `✅ Klient zaakceptował proof — ${tytul}` : `✏️ Klient zgłosił uwagi do proofa — ${tytul}`,
        `${tekst || "(bez komentarza)"}\n\n${decyzja === "akceptuje" ? "Możesz dać drukarni zielone światło" : "Przekaż uwagi drukarni"} w tabeli zleceń (przycisk 📁).`);
      return json({ ok: true });
    }
  }

  // --- pobieranie pliku (podpisany link, ważny krótko)
  if (p[0] === "p" && m === "GET") {
    const klucz = url.searchParams.get("k"), exp = +url.searchParams.get("e"), sig = url.searchParams.get("s"), nazwa = url.searchParams.get("n");
    if (!klucz || exp < Date.now() / 1000 || sig !== (await podpisz(env, nazwa ? `${klucz}|${exp}|${nazwa}` : `${klucz}|${exp}`))) throw blad(403, "Link wygasł — odśwież stronę, z której pobierasz.");
    const obj = await env.PLIKI.get(klucz);
    if (!obj) throw blad(404, "Nie ma takiego pliku");
    const h = new Headers();
    obj.writeHttpMetadata(h);
    h.set("Content-Length", String(obj.size));
    // proof dla klienta: własna, neutralna nazwa i podgląd w przeglądarce (bez nazwy pliku z drukarni)
    h.set("Content-Disposition", `${nazwa ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(nazwa || klucz.split("/").pop())}`);
    return new Response(obj.body, { headers: h });
  }

  // --- API administratora (token Firebase z tabeli zleceń)
  if (p[0] === "admin") {
    const kto = await zalogowany(req, env);
    if (!admini(env).includes(kto.email)) throw blad(403, "Brak uprawnień");

    // Wgrywanie plików przez administratora (musi być PRZED odczytem body JSON poniżej).
    // /admin/wgraj/{start|czesc|koniec|przerwij}?zid=...  — bez powiadomień push
    if (p[1] === "wgraj" && p[2]) {
      const zid = wymagaj(url.searchParams.get("zid"));
      const w = await wgrywanie(req, env, url, p[2], zid, "pliki", null);
      if (w) return w;
      throw blad(404, "Nieznana akcja");
    }

    const dane = m === "POST" ? await req.json() : {};

    if (p[1] === "link" && m === "POST") {
      const zid = wymagaj(dane.zid);
      let man = await manifest(env, zid, true);
      const teraz = Date.now();
      if (!man.tokenKlienta || dane.odnow || Date.parse(man.waznyDo) < teraz) {
        if (!man.tokenKlienta) {
          man.tokenKlienta = losowy();
          await env.PLIKI.put(`tokeny/klient/${man.tokenKlienta}`, zid);
        }
        man.waznyDo = new Date(teraz + DNI_LINKU * 864e5).toISOString();
      }
      man = { ...man, zid, tytul: dane.tytul ?? man.tytul ?? "", klient: dane.klient ?? man.klient ?? "", zapytanieId: dane.zapytanieId ?? man.zapytanieId ?? "" };
      await zapiszManifest(env, zid, man);
      if (dane.wyslijDo) await mailLinkKlienta(env, url, zid, man, String(dane.wyslijDo).trim().toLowerCase(), dane);
      return json(await opisAdmina(env, url, zid, man));
    }
    if (p[1] === "stan" && m === "GET") {
      await sprzatanie(env).catch((e) => console.log("sprzątanie:", e.message));   // raz na dobę, przy okazji odświeżania tabeli
      const wynik = {};
      for (const zid of await wszystkieZlecenia(env)) {
        const man = await manifest(env, zid);
        const pliki = await plikiZlecenia(env, zid);
        const nowe = pliki.filter((f) => !man.zatwierdzono || f.wgrano > man.zatwierdzono);
        wynik[zid] = { pliki: pliki.length, nowe: nowe.length, zatwierdzono: man.zatwierdzono || null, waznyDo: man.waznyDo || null,
          odDrukarni: !!man.odDrukarniNowe, proofStatus: man.proofStatus || null, wiadomosci: (man.wiadomosci || []).length,
          odKlienta: !!man.odKlientaNowe, klientStatus: man.akceptacja ? man.akceptacja.status : null, wiadomosciKlient: (man.wiadomosciKlient || []).length };
      }
      return json(wynik);
    }
    if (p[1] === "pliki" && m === "GET") {
      const zid = wymagaj(url.searchParams.get("zid"));
      const man = await manifest(env, zid, true);
      if ((man.odDrukarniNowe || man.odKlientaNowe) && url.searchParams.get("przeczytane") === "1") { man.odDrukarniNowe = false; man.odKlientaNowe = false; await zapiszManifest(env, zid, man); }
      return json(await opisAdmina(env, url, zid, man));
    }
    if (p[1] === "zatwierdz" && m === "POST") {
      const zid = wymagaj(dane.zid);
      const man = await manifest(env, zid);
      if (dane.cofnij) {
        delete man.zatwierdzono;
      } else {
        if (!(await plikiZlecenia(env, zid)).length) throw blad(400, "Nie ma jeszcze żadnych plików.");
        man.zatwierdzono = new Date().toISOString();
        man.drukarnia = String(dane.drukarnia || man.drukarnia || "").trim().toLowerCase();
        if (!man.tokenDrukarni) {
          man.tokenDrukarni = losowy();
          await env.PLIKI.put(`tokeny/drukarnia/${man.tokenDrukarni}`, zid);
        }
        man.drukarniaWaznyDo = new Date(Date.now() + DNI_LINKU_DRUKARNI * 864e5).toISOString();
      }
      await zapiszManifest(env, zid, man);
      if (!dane.cofnij && dane.mail !== false) await mailDoDrukarni(env, url, zid, man);
      return json(await opisAdmina(env, url, zid, man));
    }
    if (p[1] === "odpowiedz" && m === "POST") {
      const zid = wymagaj(dane.zid);
      const man = await manifest(env, zid);
      const tekst = String(dane.tekst || "").trim().slice(0, 4000);
      const decyzja = ["akceptuje", "poprawki"].includes(dane.decyzja) ? dane.decyzja : null;
      if (!tekst && !decyzja) throw blad(400, "Napisz wiadomość.");
      if (dane.drukarnia) man.drukarnia = String(dane.drukarnia).trim().toLowerCase();
      man.wiadomosci = [...(man.wiadomosci || []), { od: "ib", tekst, decyzja, kiedy: new Date().toISOString() }].slice(-100);
      if (decyzja) man.proofStatus = decyzja === "akceptuje" ? "zaakceptowany" : "poprawki";
      man.odDrukarniNowe = false;
      if (!man.tokenDrukarni) { man.tokenDrukarni = losowy(); await env.PLIKI.put(`tokeny/drukarnia/${man.tokenDrukarni}`, zid); }
      man.drukarniaWaznyDo = new Date(Math.max(Date.parse(man.drukarniaWaznyDo || 0), Date.now() + DNI_LINKU_DRUKARNI * 864e5)).toISOString();
      await zapiszManifest(env, zid, man);
      await mailOdpowiedz(env, url, zid, man, tekst, decyzja);
      return json(await opisAdmina(env, url, zid, man));
    }
    if (p[1] === "proof-klient" && m === "POST") {
      const zid = wymagaj(dane.zid);
      const man = await manifest(env, zid);
      const email = String(dane.email || "").trim().toLowerCase();
      if (!EMAIL.test(email)) throw blad(400, "Uzupełnij w zleceniu poprawny e-mail klienta.");
      const istniejace = new Set((await plikiZlecenia(env, zid, "proof")).map((f) => f.nazwa));
      const pliki = (Array.isArray(dane.pliki) ? dane.pliki : []).filter((n) => istniejace.has(n)).slice(0, 30);
      if (!pliki.length) throw blad(400, "Zaznacz proof, który ma zobaczyć klient.");
      const token = (man.akceptacja && Date.parse(man.akceptacja.waznyDo) > Date.now()) ? man.akceptacja.token : losowy();
      if (!man.akceptacja || man.akceptacja.token !== token) await env.PLIKI.put(`tokeny/akceptacja/${token}`, zid);
      const tekst = String(dane.tekst || "").trim().slice(0, 4000);
      const teraz = new Date().toISOString();
      man.akceptacja = { token, email, pliki, tekst, wyslano: teraz, status: "czeka", waznyDo: new Date(Date.now() + DNI_AKCEPTACJI * 864e5).toISOString() };
      man.wiadomosciKlient = [...(man.wiadomosciKlient || []), { od: "ib", tekst, pliki, kiedy: teraz }].slice(-100);
      await zapiszManifest(env, zid, man);
      await mailProofKlient(env, url, zid, man);
      return json(await opisAdmina(env, url, zid, man));
    }
    // Mail z panelu wycen do drukarni (nowe zlecenie z parametrami, zmiana wymagająca kalkulacji) — wysyłany od razu.
    if (p[1] === "mail" && m === "POST") {
      const doKogo = String(dane.do || "").trim().toLowerCase();
      if (!EMAIL.test(doKogo)) throw blad(400, "Zły adres e-mail");
      const temat = String(dane.temat || "").slice(0, 200);
      if (!temat) throw blad(400, "Brak tematu");
      const wiersze = (Array.isArray(dane.wiersze) ? dane.wiersze : []).slice(0, 30).map((w) => [String(w[0] || "").slice(0, 80), String(w[1] || "").slice(0, 500)]);
      const lista = (Array.isArray(dane.lista) ? dane.lista : []).slice(0, 30).map((x) => String(x).slice(0, 300));
      const wstep = String(dane.wstep || "").slice(0, 3000), pre = String(dane.pre || "").slice(0, 20000), stopka = String(dane.stopka || "").slice(0, 2000);
      const przycisk = dane.przycisk && /^https:\/\//.test(dane.przycisk.url || "") ? { tekst: String(dane.przycisk.tekst || "Otwórz").slice(0, 60), url: String(dane.przycisk.url).slice(0, 500) } : null;
      const tekst = [`Dzień dobry,`, ``, wstep, ``, ...wiersze.map(([a, b]) => `${a}: ${b}`), ...(lista.length ? ["", ...lista.map((x) => "• " + x)] : []),
        ...(pre ? ["", pre] : []), ...(przycisk ? ["", `${przycisk.tekst}: ${przycisk.url}`] : []), ...(stopka ? ["", stopka] : []),
        ``, `Pozdrawiam`, `Bartosz Zając`, `IB Projekt Printing`, `tel. 792 331 442 · bz@ibprojekt.eu`, ``].join("\n");
      const html = `<div style="font-family:Georgia,serif;font-size:16px;line-height:1.5;color:#111;max-width:640px">
<div style="border-bottom:3px double #111;padding-bottom:6px;margin-bottom:14px;letter-spacing:.12em;font-variant:small-caps">IB Projekt Printing · Panel wycen</div>
<p>Dzień dobry,</p><p>${esc(wstep).replace(/\n/g, "<br>")}</p>
${wiersze.length ? `<table style="border-collapse:collapse;margin:10px 0;font-size:15px">${wiersze.map(([a, b]) => `<tr><td style="padding:5px 14px 5px 0;color:#555;vertical-align:top;white-space:nowrap">${esc(a)}</td><td style="padding:5px 0;font-weight:bold">${esc(b).replace(/\n/g, "<br>")}</td></tr>`).join("")}</table>` : ""}
${lista.length ? `<ul>${lista.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
${pre ? `<div style="white-space:pre-wrap;border:1px solid #ccc;padding:10px 12px;background:#fafafa;font-size:15px">${esc(pre)}</div>` : ""}
${przycisk ? `<p style="margin:22px 0"><a href="${esc(przycisk.url)}" style="background:#111;color:#fff;padding:12px 22px;text-decoration:none;display:inline-block">${esc(przycisk.tekst)}</a></p>` : ""}
${stopka ? `<p style="font-size:14px;color:#555">${esc(stopka).replace(/\n/g, "<br>")}</p>` : ""}
<p>Pozdrawiam<br><b>Bartosz Zając</b><br>IB Projekt Printing<br>tel. 792 331 442 · bz@ibprojekt.eu</p></div>`;
      if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return json({ ok: false, blad: "Poczta nie jest ustawiona w Workerze." });
      const zalaczniki = [];
      if (dane.zalacznik && dane.zalacznik.dane) {
        if (String(dane.zalacznik.dane).length > 10e6) throw blad(413, "Załącznik za duży (limit ok. 7 MB).");
        zalaczniki.push({ nazwa: bezpiecznaNazwa(dane.zalacznik.nazwa || "plik.pdf"), typ: /^[\w.+-]+\/[\w.+-]+$/.test(dane.zalacznik.typ || "") ? dane.zalacznik.typ : "application/pdf", dane: dane.zalacznik.dane });
      }
      const bcc = dane.kopiaDoMnie ? [kto.email] : [];
      try { await wyslijMail(env, { do: doKogo, temat, tekst, html, zalaczniki, bcc }); return json({ ok: true }); }
      catch (e) { return json({ ok: false, blad: String(e.message || e).slice(0, 300) }); }
    }
    if (p[1] === "mail-drukarnia" && m === "POST") {
      const zid = wymagaj(dane.zid);
      const man = await manifest(env, zid);
      if (!man.zatwierdzono) throw blad(400, "Najpierw zatwierdź pliki.");
      if (dane.drukarnia) man.drukarnia = String(dane.drukarnia).trim().toLowerCase();
      await mailDoDrukarni(env, url, zid, man);
      return json(await opisAdmina(env, url, zid, man));
    }
    // Strona przekazuje tu terminy i statusy zleceń (Worker sam ich nie zna) — potrzebne do automatycznych przypomnień.
    if (p[1] === "przyp-dane" && m === "POST") {
      let zapisane = 0;
      for (const z of (Array.isArray(dane.zlecenia) ? dane.zlecenia : []).slice(0, 12)) {
        const zid = wymagaj(z.zid);
        const man = await manifest(env, zid, true);
        if (!man.tokenKlienta && !man.zatwierdzono) continue;
        const nowe = { termin: /^\d{4}-\d{2}-\d{2}$/.test(z.termin || "") ? z.termin : "", email: String(z.email || "").trim().toLowerCase().slice(0, 200),
          status: String(z.status || "oczekujące").slice(0, 40), pomin: !!z.pomin };
        if (man.baza !== url.origin || JSON.stringify(man.przyp || {}) !== JSON.stringify(nowe)) {
          await zapiszManifest(env, zid, { ...man, przyp: nowe, baza: url.origin });
          zapisane++;
        }
      }
      return json({ ok: true, zapisane });
    }
    // Ręczne uruchomienie (test): { "suchy": true } tylko pokazuje, co by poszło
    if (p[1] === "przypomnienia" && m === "POST") return json(await przypomnienia(env, { suchy: !!dane.suchy, ignorujGodziny: true }));
    // Ręczne przypomnienie z tabeli zleceń (kto: "klient" | "drukarnia") — wysyła od razu, niezależnie od terminów
    if (p[1] === "przypomnij" && m === "POST") {
      const zid = wymagaj(dane.zid);
      const man = await manifest(env, zid);
      if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) throw blad(400, "Poczta nie jest ustawiona w Workerze.");
      const baza = { origin: url.origin };
      if (dane.kto === "klient") {
        if (!man.tokenKlienta) throw blad(400, "Najpierw utwórz link dla klienta.");
        const email = String(dane.email || man.przyp?.email || man.mailLink?.do || "").trim().toLowerCase();
        if (!EMAIL.test(email)) throw blad(400, "Uzupełnij w zleceniu poprawny e-mail klienta.");
        if (Date.parse(man.waznyDo || 0) < Date.now() + 7 * 864e5) man.waznyDo = new Date(Date.now() + DNI_LINKU * 864e5).toISOString();
        const ok = await mailPrzypomnienieKlient(env, baza, man, { email, termin: dane.termin || man.przyp?.termin || "" });
        const st = man.przypKlient || { liczba: 0 };
        man.przypKlient = { ...st, reczne: (st.reczne || 0) + 1, ostatnio: new Date().toISOString(), do: email, ok: ok === true, blad: ok === true ? undefined : ok };
      } else if (dane.kto === "drukarnia") {
        if (!man.zatwierdzono || !man.tokenDrukarni) throw blad(400, "Najpierw zatwierdź pliki i przekaż je drukarni.");
        if (dane.drukarnia) man.drukarnia = String(dane.drukarnia).trim().toLowerCase();
        if (!EMAIL.test(man.drukarnia || "")) throw blad(400, "Brak poprawnego e-maila drukarni w zleceniu.");
        const ok = await mailPrzypomnienieDrukarni(env, baza, man);
        const st = man.przypDrukarnia && man.przypDrukarnia.dla === man.zatwierdzono ? man.przypDrukarnia : { liczba: 0 };
        man.przypDrukarnia = { ...st, dla: man.zatwierdzono, reczne: (st.reczne || 0) + 1, ostatnio: new Date().toISOString(), do: man.drukarnia, ok: ok === true, blad: ok === true ? undefined : ok };
      } else throw blad(400, "Nieznany adresat");
      man.baza = url.origin;
      await zapiszManifest(env, zid, man);
      return json(await opisAdmina(env, url, zid, man));
    }
    if (p[1] === "usun" && m === "POST") {
      const zid = wymagaj(dane.zid);
      await env.PLIKI.delete(`zlecenia/${zid}/pliki/${bezpiecznaNazwa(dane.nazwa)}`);
      return json(await opisAdmina(env, url, zid, await manifest(env, zid)));
    }
  }

  // --- API drukarni (token Firebase z panelu wycen)
  if (p[0] === "drukarnia" && p[1] === "pliki" && m === "GET") {
    const kto = await zalogowany(req, env);
    const zapytanie = wymagaj(url.searchParams.get("zapytanie"));
    for (const zid of await wszystkieZlecenia(env)) {
      const man = await manifest(env, zid);
      if (man.zapytanieId !== zapytanie) continue;
      if (!man.zatwierdzono || man.drukarnia !== kto.email) return json({ pliki: [], czeka: true });
      const wiad = man.wiadomosci || [];
      return json({ pliki: await zLinkami(env, await plikiPrzekazane(env, zid, man), url.origin), zatwierdzono: man.zatwierdzono, linkDrukarni: `${url.origin}/d/${man.tokenDrukarni}`,
        proofStatus: man.proofStatus || null, proofWyslany: wiad.some((w) => w.od === "drukarnia" && (w.pliki || []).length),
        ostatniaOdIB: [...wiad].reverse().find((w) => w.od === "ib")?.kiedy || null });
    }
    return json({ pliki: [], czeka: true });
  }

  // Drukarnia z panelu wycen: potwierdzenie przyjęcia zlecenia albo nowa kalkulacja → powiadomienie dla Ciebie.
  // Sprawdzamy w bazie panelu (tokenem samej drukarni), czy naprawdę jest wykonawcą tego zapytania.
  if (p[0] === "drukarnia" && p[1] === "powiadom" && m === "POST") {
    const kto = await zalogowany(req, env);
    const dane = await req.json();
    const id = wymagaj(dane.zapytanie);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw blad(400, "Złe zapytanie");
    const typ = ["potwierdzenie", "kalkulacja", "oferta"].includes(dane.typ) ? dane.typ : null;
    if (!typ) throw blad(400, "Nieznany typ");
    const r = await fetch(`https://firestore.googleapis.com/v1/projects/${env.PROJEKT}/databases/(default)/documents/zapytania/${id}`,
      { headers: { Authorization: req.headers.get("Authorization") } });
    if (!r.ok) throw blad(403, "Brak dostępu do zapytania");
    const pola = (await r.json()).fields || {};
    const tytul = pola.tytul?.stringValue || "zlecenie";
    const nazwa = String(dane.nazwa || kto.email).slice(0, 100);
    const panel = String(dane.panel || "").startsWith("https://") ? dane.panel : "";
    if (typ === "oferta") {
      // nowa / zmieniona oferta w licytacji — tylko drukarnia zaproszona; treść oferty czytamy z bazy, nie z żądania
      const zaproszeni = (pola.zaproszeni?.arrayValue?.values || []).map((v) => String(v.stringValue || "").toLowerCase());
      if (!zaproszeni.includes(kto.email)) throw blad(403, "Brak zaproszenia do tego zapytania.");
      const ro = await fetch(`https://firestore.googleapis.com/v1/projects/${env.PROJEKT}/databases/(default)/documents/zapytania/${id}/oferty/${encodeURIComponent(kto.email)}`,
        { headers: { Authorization: req.headers.get("Authorization") } });
      if (!ro.ok) throw blad(404, "Nie znaleziono oferty");
      const of = (await ro.json()).fields || {};
      const liczba = (v) => +(v?.doubleValue ?? v?.integerValue ?? 0);
      const zlote = (v) => v.toLocaleString("pl-PL", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " zł";
      const pozycje = (of.pozycje?.arrayValue?.values || []).map((x) => x.mapValue?.fields || {}).filter((f) => liczba(f.cena) > 0)
        .map((f) => `• ${liczba(f.naklad)} egz. — ${zlote(liczba(f.cena) + liczba(f.transport))} netto z transportem, ${liczba(f.termin)} dni rob.`);
      const uwagi = of.uwagi?.stringValue ? `\nUwagi: ${of.uwagi.stringValue.slice(0, 500)}` : "";
      const plik = of.plik?.mapValue?.fields?.nazwa?.stringValue ? `\nPlik: ${of.plik.mapValue.fields.nazwa.stringValue}` : "";
      await push(env, `💰 ${dane.nowa ? "Nowa oferta" : "Zmiana oferty"}: ${tytul} — ${of.drukarnia?.stringValue || nazwa}`, `${pozycje.join("\n") || "(bez cen)"}${uwagi}${plik}${panel ? "\n\n" + panel : ""}`);
      return json({ ok: true });
    }
    if ((pola.wykonawca?.stringValue || "").toLowerCase() !== kto.email) throw blad(403, "To zlecenie nie jest przypisane do Państwa.");
    if (typ === "potwierdzenie") await push(env, `✅ Drukarnia potwierdziła przyjęcie zlecenia — ${tytul}`, `${nazwa} potwierdziła przyjęcie zlecenia do realizacji.${panel ? "\n" + panel : ""}`);
    else await push(env, `🧮 Nowa kalkulacja od drukarni — ${tytul}`, `${nazwa} przesłała nową kalkulację po zmianie zlecenia. Sprawdź i przyjmij ją w panelu wycen.${panel ? "\n" + panel : ""}`);
    return json({ ok: true });
  }

  if (p.length === 0) return html(`<!doctype html><meta charset="utf-8"><title>IB Projekt Printing</title><p style="font-family:Georgia;padding:40px">IB Projekt Printing — serwer plików.</p>`);
  throw blad(404, "Nie znaleziono");
}

// Kasuje pliki do druku i proofy starsze niż DNI_PRZECHOWANIA dni (od wgrania). Linki, manifesty i korespondencja zostają.
// Działa najwyżej raz na dobę (znacznik w R2), wywoływane z zegara Cloudflare albo przy odświeżaniu tabeli zleceń.
async function sprzatanie(env, wymus = false) {
  const znacznik = await env.PLIKI.get("system/sprzatanie");
  const ostatnio = znacznik ? Date.parse(await znacznik.text()) : 0;
  if (!wymus && Date.now() - ostatnio < 864e5) return { pominieto: true };
  await env.PLIKI.put("system/sprzatanie", new Date().toISOString());
  const granica = Date.now() - DNI_PRZECHOWANIA * 864e5;
  let cursor, usuniete = 0;
  do {
    const l = await env.PLIKI.list({ prefix: "zlecenia/", cursor, include: ["customMetadata"] });
    const stare = l.objects.filter((o) => /\/(pliki|proof)\//.test(o.key)
      && new Date(o.customMetadata?.wgrano || o.uploaded).getTime() < granica).map((o) => o.key);
    for (let k = 0; k < stare.length; k += 500) { await env.PLIKI.delete(stare.slice(k, k + 500)); usuniete += stare.slice(k, k + 500).length; }
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  if (usuniete) console.log(`sprzątanie: usunięto ${usuniete} plików starszych niż ${DNI_PRZECHOWANIA} dni`);
  return { usuniete };
}

// Wgrywanie w częściach — wspólne dla klienta (folder „pliki”) i drukarni (folder „proof”).
async function wgrywanie(req, env, url, akcja, zid, folder, poKoncu) {
  const m = req.method, prefiks = `zlecenia/${zid}/${folder}/`;
  if (akcja === "start" && m === "POST") {
    const { nazwa, typ } = await req.json();
    const klucz = prefiks + bezpiecznaNazwa(nazwa);
    const mp = await env.PLIKI.createMultipartUpload(klucz, {
      httpMetadata: { contentType: typ || "application/octet-stream" },
      customMetadata: { wgrano: new Date().toISOString(), nazwa: String(nazwa).slice(0, 200) },
    });
    return json({ klucz, uploadId: mp.uploadId, nazwa: klucz.slice(prefiks.length) });
  }
  if (akcja === "czesc" && m === "PUT") {
    const klucz = url.searchParams.get("klucz") || "", uploadId = url.searchParams.get("uploadId"), nr = +url.searchParams.get("nr");
    if (!klucz.startsWith(prefiks)) throw blad(403, "Zły plik");
    if (+(req.headers.get("content-length") || 0) > MAX_CZESC + 1024) throw blad(413, "Za duża część");
    const czesc = await env.PLIKI.resumeMultipartUpload(klucz, uploadId).uploadPart(nr, req.body);
    return json({ partNumber: czesc.partNumber, etag: czesc.etag });
  }
  if (akcja === "koniec" && m === "POST") {
    const { klucz, uploadId, czesci } = await req.json();
    if (!String(klucz).startsWith(prefiks)) throw blad(403, "Zły plik");
    const obj = await env.PLIKI.resumeMultipartUpload(klucz, uploadId).complete(czesci);
    if (poKoncu) await poKoncu(await manifest(env, zid), klucz.split("/").pop(), obj.size);
    return json({ ok: true });
  }
  if (akcja === "przerwij" && m === "POST") {
    const { klucz, uploadId } = await req.json();
    if (String(klucz).startsWith(prefiks)) await env.PLIKI.resumeMultipartUpload(klucz, uploadId).abort().catch(() => {});
    return json({ ok: true });
  }
  return null;
}

// Proofy pokazywane klientowi: neutralne nazwy („Proof <tytuł> — 1 z 2.pdf”) zamiast nazw plików z drukarni.
async function proofyDlaKlienta(env, url, zid, man) {
  const wszystkie = Object.fromEntries((await plikiZlecenia(env, zid, "proof")).map((f) => [f.nazwa, f]));
  const wybrane = (man.akceptacja?.pliki || []).map((n) => wszystkie[n]).filter(Boolean);
  const exp = Math.floor(Date.now() / 1000) + 24 * 3600;
  const tytul = String(man.tytul || "zlecenie").replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 80);
  return Promise.all(wybrane.map(async (f, i) => {
    const roz = (f.nazwa.match(/\.[A-Za-z0-9]{1,5}$/) || [".pdf"])[0].toLowerCase();
    const nazwa = `Proof ${tytul}${wybrane.length > 1 ? ` — ${i + 1} z ${wybrane.length}` : ""}${roz}`;
    return { nazwa, rozmiar: f.rozmiar,
      url: `${url.origin}/p?k=${encodeURIComponent(f.klucz)}&e=${exp}&n=${encodeURIComponent(nazwa)}&s=${await podpisz(env, `${f.klucz}|${exp}|${nazwa}`)}` };
  }));
}

async function mailProofKlient(env, url, zid, man) {
  const a = man.akceptacja;
  const wynik = { do: a.email, kiedy: new Date().toISOString(), ok: false };
  try {
    if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) throw new Error("Poczta nie jest ustawiona w Workerze.");
    const tytul = man.tytul || "zamówienie", link = `${url.origin}/a/${a.token}`;
    const wazny = new Date(a.waznyDo).toLocaleDateString("pl-PL", { timeZone: "Europe/Warsaw" });
    const tresc = `Dzień dobry,\n\nprzesyłam proof (wydruk próbny) do zamówienia „${tytul}” do akceptacji przed drukiem.\n${a.tekst ? "\n" + a.tekst + "\n" : ""}\nProof można obejrzeć i zaakceptować albo zgłosić uwagi tutaj (bez logowania):\n${link}\n\nProszę sprawdzić zwłaszcza teksty, kolory, spady i kolejność stron. Druk ruszy po akceptacji.\nLink jest ważny do ${wazny}.\n\nPozdrawiam\nBartosz Zając\nIB Projekt Printing\ntel. 792 331 442 · bz@ibprojekt.eu\n`;
    const html = `<div style="font-family:Georgia,serif;font-size:16px;line-height:1.5;color:#111;max-width:600px">
<p>Dzień dobry,</p><p>przesyłam <b>proof (wydruk próbny)</b> do zamówienia „${esc(tytul)}” do akceptacji przed drukiem.</p>
${a.tekst ? `<p style="border-left:3px solid #111;padding-left:12px">${esc(a.tekst).replace(/\n/g, "<br>")}</p>` : ""}
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#111;color:#fff;padding:12px 22px;text-decoration:none;display:inline-block">Zobacz proof i zaakceptuj</a></p>
<p style="font-size:14px;color:#555">lub skopiuj adres: <a href="${esc(link)}">${esc(link)}</a></p>
<p>Proszę sprawdzić zwłaszcza teksty, kolory, spady i kolejność stron. Druk ruszy po akceptacji. Link jest ważny do ${esc(wazny)}.</p>
<p>Pozdrawiam<br><b>Bartosz Zając</b><br>IB Projekt Printing<br>tel. 792 331 442 · bz@ibprojekt.eu</p></div>`;
    await wyslijMail(env, { do: a.email, temat: `Proof do akceptacji — ${tytul}`, tekst: tresc, html });
    wynik.ok = true;
  } catch (e) { wynik.blad = String(e.message || e).slice(0, 300); console.log("mail do klienta:", wynik.blad); }
  man.mailKlient = wynik;
  await zapiszManifest(env, zid, man);
}

// Mail do klienta z linkiem do wgrania plików (po przyjęciu zlecenia albo na żądanie z tabeli).
async function mailLinkKlienta(env, url, zid, man, email, dane = {}) {
  const wynik = { do: email, kiedy: new Date().toISOString(), ok: false };
  try {
    if (!EMAIL.test(email)) throw new Error("Brak poprawnego e-maila klienta.");
    if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) throw new Error("Poczta nie jest ustawiona w Workerze.");
    const tytul = man.tytul || "zamówienie", link = `${url.origin}/u/${man.tokenKlienta}`;
    const dzien = (d) => new Date(d).toLocaleDateString("pl-PL", { timeZone: "Europe/Warsaw" });
    const termin = /^\d{4}-\d{2}-\d{2}$/.test(dane.terminPlikow || "") ? dzien(dane.terminPlikow + "T12:00:00") : "";
    const osoba = String(dane.osoba || "").trim().slice(0, 80);
    const wstep = dane.przyjete ? `dziękuję za zlecenie „${tytul}” — przyjąłem je do realizacji.` : `przesyłam link do zamówienia „${tytul}”.`;
    const tresc = `Dzień dobry${osoba ? ", " + osoba : ""},\n\n${wstep}\nPliki do druku można przesłać bezpiecznie przez ten link (bez logowania — można go też przekazać grafikowi):\n${link}\n\n`
      + (termin ? `Pliki prosimy przesłać do: ${termin}.\n` : "") + `Link jest ważny do ${dzien(man.waznyDo)}. Można wgrać kilka plików, także duże (kilka GB).\nPo wgraniu sprawdzimy pliki i damy znać, jeśli coś trzeba poprawić.\n\nPozdrawiam\nBartosz Zając\nIB Projekt Printing\ntel. 792 331 442 · bz@ibprojekt.eu\n`;
    const html = `<div style="font-family:Georgia,serif;font-size:16px;line-height:1.5;color:#111;max-width:600px">
<p>Dzień dobry${osoba ? ", " + esc(osoba) : ""},</p><p>${esc(wstep)}<br>Pliki do druku można przesłać bezpiecznie przez ten link — bez logowania, można go też przekazać grafikowi.</p>
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#111;color:#fff;padding:12px 22px;text-decoration:none;display:inline-block">Wgraj pliki do druku</a></p>
<p style="font-size:14px;color:#555">lub skopiuj adres: <a href="${esc(link)}">${esc(link)}</a></p>
${termin ? `<p><b>Pliki prosimy przesłać do: ${esc(termin)}.</b></p>` : ""}
<p>Link jest ważny do ${esc(dzien(man.waznyDo))}. Można wgrać kilka plików, także duże (kilka GB). Po wgraniu sprawdzimy pliki i damy znać, jeśli coś trzeba poprawić.</p>
<p>Pozdrawiam<br><b>Bartosz Zając</b><br>IB Projekt Printing<br>tel. 792 331 442 · bz@ibprojekt.eu</p></div>`;
    await wyslijMail(env, { do: email, temat: `Link do przesłania plików do druku — ${tytul}`, tekst: tresc, html });
    wynik.ok = true;
  } catch (e) { wynik.blad = String(e.message || e).slice(0, 300); console.log("mail z linkiem:", wynik.blad); }
  man.mailLink = wynik;
  await zapiszManifest(env, zid, man);
  return wynik;
}

// Twoja odpowiedź do drukarni (akceptacja proofa, uwagi albo zwykła wiadomość) — mailem z linkiem do strony zlecenia.
async function mailOdpowiedz(env, url, zid, man, tekst, decyzja) {
  const wynik = { do: man.drukarnia || "", kiedy: new Date().toISOString(), ok: false };
  try {
    if (!EMAIL.test(wynik.do)) throw new Error("Brak poprawnego e-maila drukarni w zleceniu.");
    if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) throw new Error("Poczta nie jest ustawiona w Workerze.");
    const tytul = man.tytul || "zlecenie", link = `${url.origin}/d/${man.tokenDrukarni}`;
    const naglowek = decyzja === "akceptuje" ? `Proof do zlecenia „${tytul}” jest zaakceptowany — można drukować.`
      : decyzja === "poprawki" ? `Do proofa zlecenia „${tytul}” mamy uwagi — proszę o poprawki.`
      : `Nowa wiadomość do zlecenia „${tytul}”.`;
    const temat = (decyzja === "akceptuje" ? "Akceptacja proofa" : decyzja === "poprawki" ? "Uwagi do proofa" : "Wiadomość") + ` — ${tytul}`;
    const tresc = `Dzień dobry,\n\n${naglowek}\n${tekst ? "\n" + tekst + "\n" : ""}\nPliki, proofy i całą korespondencję do zlecenia znajdziesz tutaj (bez logowania):\n${link}\n${man.zapytanieId ? "To samo jest w panelu wycen przy tym zleceniu.\n" : ""}\nPozdrawiam\nBartosz Zając\nIB Projekt Printing\ntel. 792 331 442 · bz@ibprojekt.eu\n`;
    const html = `<div style="font-family:Georgia,serif;font-size:16px;line-height:1.5;color:#111;max-width:600px">
<p>Dzień dobry,</p><p><b>${esc(naglowek)}</b></p>${tekst ? `<p style="border-left:3px solid #111;padding-left:12px">${esc(tekst).replace(/\n/g, "<br>")}</p>` : ""}
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#111;color:#fff;padding:12px 22px;text-decoration:none;display:inline-block">Otwórz zlecenie</a></p>
<p style="font-size:14px;color:#555">Pliki, proofy i korespondencja do zlecenia, bez logowania${man.zapytanieId ? " — to samo jest w panelu wycen" : ""}.</p>
<p>Pozdrawiam<br><b>Bartosz Zając</b><br>IB Projekt Printing<br>tel. 792 331 442 · bz@ibprojekt.eu</p></div>`;
    await wyslijMail(env, { do: wynik.do, temat, tekst: tresc, html });
    wynik.ok = true;
  } catch (e) { wynik.blad = String(e.message || e).slice(0, 300); console.log("mail odpowiedzi:", wynik.blad); }
  man.mailOdpowiedz = wynik;
  await zapiszManifest(env, zid, man);
}


// ---------------------------------------------------------------------------- automatyczne przypomnienia
// Uruchamiane z zegara Cloudflare (Triggers → Cron). Wysyłają się same, bez potwierdzenia; po każdym dostajesz powiadomienie.
//  • klient/grafik: termin przekazania plików minął, a pliki nie wpłynęły → mail w dniu po terminie, potem co 3 dni (łącznie do 3 razy)
//  • drukarnia: minęły 24 h od przekazania plików, a proof nie przyszedł → mail, potem jeszcze raz po kolejnych 24 h
// Wysyłka tylko w dni robocze, 8:00–19:59 czasu polskiego.
const PRZYP_KLIENT_CO_DNI = 3, PRZYP_KLIENT_MAX = 3, PRZYP_DRUKARNIA_GODZ = 24, PRZYP_DRUKARNIA_MAX = 2, PRZYP_MAX_ZLECEN = 40;

function terazPL() {
  const d = new Date();
  const g = +new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", hour: "numeric", hour12: false }).format(d) % 24;
  const dzien = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", weekday: "short" }).format(d);
  return { data: d.toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" }), godzina: g, roboczy: !["Sat", "Sun"].includes(dzien) };
}

async function przypomnienia(env, { suchy = false, ignorujGodziny = false } = {}) {
  const t = terazPL();
  if (!ignorujGodziny && (!t.roboczy || t.godzina < 8 || t.godzina >= 20)) return { pominieto: "poza godzinami wysyłki" };
  if (!suchy && (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS)) return { pominieto: "poczta nie jest ustawiona" };
  const wynik = [];
  for (const zid of (await wszystkieZlecenia(env)).slice(0, PRZYP_MAX_ZLECEN)) {
    const man = await manifest(env, zid, true);
    const url = { origin: man.baza || "" };
    if (!url.origin) continue;
    const p = man.przyp || {};
    if (p.pomin) continue;
    const teraz = Date.now();

    // --- klient / grafik
    const stanKl = man.przypKlient || { liczba: 0 };
    if (man.tokenKlienta && p.termin && p.termin < t.data && EMAIL.test(p.email || "") && ["oczekujące", ""].includes(p.status || "")
        && !man.ostatnieWgranie && stanKl.liczba < PRZYP_KLIENT_MAX
        && (!stanKl.ostatnio || teraz - Date.parse(stanKl.ostatnio) >= PRZYP_KLIENT_CO_DNI * 864e5 - 36e5)) {
      wynik.push({ zid, kto: "klient", do: p.email, numer: stanKl.liczba + 1 });
      if (!suchy) {
        if (Date.parse(man.waznyDo || 0) < teraz + 7 * 864e5) man.waznyDo = new Date(teraz + DNI_LINKU * 864e5).toISOString();   // link ma działać, gdy klient kliknie
        const ok = await mailPrzypomnienieKlient(env, url, man, p, stanKl.liczba + 1);
        man.przypKlient = { liczba: stanKl.liczba + 1, ostatnio: new Date().toISOString(), do: p.email, ok: ok === true, blad: ok === true ? undefined : ok };
        await zapiszManifest(env, zid, man);
        await push(env, `⏰ Przypomnienie wysłane do klienta — ${man.tytul || "zlecenie"}`, `Termin przekazania plików (${p.termin}) minął. Wysłałem automatyczne przypomnienie (${man.przypKlient.liczba}. z ${PRZYP_KLIENT_MAX}) na ${p.email}${ok === true ? "" : "\nUWAGA: mail nie wyszedł — " + ok}`).catch(() => {});
      }
    }

    // --- drukarnia: proof po 24 h
    const stanDr = man.przypDrukarnia && man.przypDrukarnia.dla === man.zatwierdzono ? man.przypDrukarnia : { liczba: 0 };
    const mamProof = (man.wiadomosci || []).some((w) => w.od === "drukarnia" && (w.pliki || []).length && w.kiedy > man.zatwierdzono);
    if (man.zatwierdzono && man.tokenDrukarni && EMAIL.test(man.drukarnia || "") && !mamProof && !["zaakceptowany", "czeka"].includes(man.proofStatus || "")
        && stanDr.liczba < PRZYP_DRUKARNIA_MAX
        && teraz - Date.parse(stanDr.ostatnio || man.zatwierdzono) >= PRZYP_DRUKARNIA_GODZ * 36e5 - 6e5) {
      wynik.push({ zid, kto: "drukarnia", do: man.drukarnia, numer: stanDr.liczba + 1 });
      if (!suchy) {
        const ok = await mailPrzypomnienieDrukarni(env, url, man, stanDr.liczba + 1);
        man.przypDrukarnia = { dla: man.zatwierdzono, liczba: stanDr.liczba + 1, ostatnio: new Date().toISOString(), do: man.drukarnia, ok: ok === true, blad: ok === true ? undefined : ok };
        await zapiszManifest(env, zid, man);
        await push(env, `⏰ Przypomnienie wysłane do drukarni — ${man.tytul || "zlecenie"}`, `Minęło 24 h od przekazania plików, a proofu nie ma. Wysłałem automatyczne przypomnienie (${man.przypDrukarnia.liczba}. z ${PRZYP_DRUKARNIA_MAX}) na ${man.drukarnia}${ok === true ? "" : "\nUWAGA: mail nie wyszedł — " + ok}`).catch(() => {});
      }
    }
  }
  return { wyslano: wynik, suchy };
}

const PODPIS_HTML = `<p>Pozdrawiam<br><b>Bartosz Zając</b><br>IB Projekt Printing<br>tel. 792 331 442 · bz@ibprojekt.eu</p></div>`;
const PODPIS_TXT = `\nPozdrawiam\nBartosz Zając\nIB Projekt Printing\ntel. 792 331 442 · bz@ibprojekt.eu\n`;

async function mailPrzypomnienieKlient(env, url, man, p, numer) {
  try {
    const tytul = man.tytul || "zamówienie", link = `${url.origin}/u/${man.tokenKlienta}`;
    const dzien = (d) => new Date(d).toLocaleDateString("pl-PL", { timeZone: "Europe/Warsaw" });
    const wazny = dzien(man.waznyDo), minal = /^\d{4}-\d{2}-\d{2}$/.test(p.termin || "") && p.termin < new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" });
    const termin = minal ? dzien(p.termin + "T12:00:00") : "";
    const zdanie = minal ? `termin ich przekazania (${termin}) już minął, a nie dotarły do nas jeszcze żadne pliki. Bez nich nie możemy ruszyć z drukiem, a każdy dzień opóźnienia może przesunąć termin realizacji.`
      : `nie dotarły do nas jeszcze pliki do druku. Bez nich nie możemy ruszyć z drukiem, a każdy dzień opóźnienia może przesunąć termin realizacji.`;
    const tekst = `Dzień dobry,\n\nprzypominam o plikach do druku do zamówienia „${tytul}” — ${zdanie}\n\nPliki można wgrać tutaj (bez logowania, można też przekazać link grafikowi):\n${link}\n\nLink jest ważny do ${wazny}. Jeśli pliki wysłano już inną drogą albo termin się zmienił, proszę o krótką odpowiedź na tego maila.\n${PODPIS_TXT}`;
    const html = `<div style="font-family:Georgia,serif;font-size:16px;line-height:1.5;color:#111;max-width:600px">
<p>Dzień dobry,</p><p>przypominam o plikach do druku do zamówienia „${esc(tytul)}” — ${esc(zdanie)}</p>
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#111;color:#fff;padding:12px 22px;text-decoration:none;display:inline-block">Wgraj pliki do druku</a></p>
<p style="font-size:14px;color:#555">lub skopiuj adres: <a href="${esc(link)}">${esc(link)}</a></p>
<p>Link jest ważny do ${esc(wazny)}. Jeśli pliki wysłano już inną drogą albo termin się zmienił, proszę o krótką odpowiedź na tego maila.</p>
${PODPIS_HTML}`;
    await wyslijMail(env, { do: p.email, temat: `Przypomnienie: pliki do druku — ${tytul}`, tekst, html });
    return true;
  } catch (e) { console.log("przypomnienie klienta:", e.message); return String(e.message || e).slice(0, 200); }
}

async function mailPrzypomnienieDrukarni(env, url, man, numer) {
  try {
    const tytul = man.tytul || "zlecenie", link = `${url.origin}/d/${man.tokenDrukarni}`;
    const tekst = `Dzień dobry,\n\nprzekazaliśmy pliki do zlecenia „${tytul}” ponad dobę temu, a nie dostaliśmy jeszcze proofu do akceptacji ani uwag do plików.\nProszę o przesłanie proofu albo o informację, jeśli coś wymaga poprawy lub jest potrzebne od nas.\n\nPliki i miejsce na wysłanie proofu (bez logowania):\n${link}\n${man.zapytanieId ? "To samo jest w panelu wycen przy tym zleceniu.\n" : ""}${PODPIS_TXT}`;
    const html = `<div style="font-family:Georgia,serif;font-size:16px;line-height:1.5;color:#111;max-width:600px">
<p>Dzień dobry,</p><p>przekazaliśmy pliki do zlecenia „${esc(tytul)}” ponad dobę temu, a nie dostaliśmy jeszcze <b>proofu do akceptacji</b> ani uwag do plików. Proszę o przesłanie proofu albo o informację, jeśli coś wymaga poprawy lub jest potrzebne od nas.</p>
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#111;color:#fff;padding:12px 22px;text-decoration:none;display:inline-block">Otwórz zlecenie i wyślij proof</a></p>
<p style="font-size:14px;color:#555">Pliki i miejsce na proof, bez logowania${man.zapytanieId ? " — to samo jest w panelu wycen" : ""}.</p>
${PODPIS_HTML}`;
    await wyslijMail(env, { do: man.drukarnia, temat: `Przypomnienie: proof do zlecenia — ${tytul}`, tekst, html });
    return true;
  } catch (e) { console.log("przypomnienie drukarni:", e.message); return String(e.message || e).slice(0, 200); }
}

// ---------------------------------------------------------------------------- dane

async function manifest(env, zid, mozeNie = false) {
  const o = await env.PLIKI.get(`zlecenia/${zid}/_manifest.json`);
  if (!o) { if (mozeNie) return {}; throw blad(404, "Nie ma takiego zlecenia"); }
  return o.json();
}
const zapiszManifest = (env, zid, man) =>
  env.PLIKI.put(`zlecenia/${zid}/_manifest.json`, JSON.stringify(man), { httpMetadata: { contentType: "application/json" } });

async function zidZTokenu(env, rodzaj, token) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw blad(404, "Nieprawidłowy link");
  const o = await env.PLIKI.get(`tokeny/${rodzaj}/${token}`);
  if (!o) throw blad(404, "Ten link nie istnieje albo został wyłączony.");
  const zid = await o.text();
  const man = await manifest(env, zid);
  if (rodzaj === "akceptacja") {
    if (!man.akceptacja || man.akceptacja.token !== token) throw blad(410, "Ten link został zastąpiony nowym — sprawdź najnowszego maila.");
    if (Date.parse(man.akceptacja.waznyDo) < Date.now()) throw blad(410, "Link wygasł. Poproś IB Projekt Printing o nowy.");
    return zid;
  }
  const waznosc = rodzaj === "klient" ? man.waznyDo : man.drukarniaWaznyDo;
  if (!waznosc || Date.parse(waznosc) < Date.now()) throw blad(410, "Link wygasł. Poproś IB Projekt Printing o nowy.");
  if (rodzaj === "klient" && man.tokenKlienta !== token) throw blad(410, "Link został zastąpiony nowym.");
  return zid;
}

async function plikiZlecenia(env, zid, folder = "pliki") {
  const wynik = [];
  let cursor;
  do {
    const lista = await env.PLIKI.list({ prefix: `zlecenia/${zid}/${folder}/`, cursor, include: ["customMetadata"] });
    for (const o of lista.objects) {
      wynik.push({ klucz: o.key, nazwa: o.key.split("/").pop(), rozmiar: o.size, wgrano: o.customMetadata?.wgrano || o.uploaded.toISOString() });
    }
    cursor = lista.truncated ? lista.cursor : undefined;
  } while (cursor);
  return wynik.sort((a, b) => a.wgrano.localeCompare(b.wgrano));
}
const plikiPrzekazane = async (env, zid, man) =>
  man.zatwierdzono ? (await plikiZlecenia(env, zid)).filter((f) => f.wgrano <= man.zatwierdzono) : [];

async function wszystkieZlecenia(env) {
  const zidy = [];
  let cursor;
  do {
    const lista = await env.PLIKI.list({ prefix: "zlecenia/", delimiter: "/", cursor });
    lista.delimitedPrefixes.forEach((x) => zidy.push(x.split("/")[1]));
    cursor = lista.truncated ? lista.cursor : undefined;
  } while (cursor);
  return zidy;
}

async function zLinkami(env, pliki, baza) {
  const exp = Math.floor(Date.now() / 1000) + 24 * 3600;   // link do pobrania ważny dobę
  return Promise.all(pliki.map(async (f) => ({
    nazwa: f.nazwa, rozmiar: f.rozmiar, wgrano: f.wgrano,
    url: `${baza}/p?k=${encodeURIComponent(f.klucz)}&e=${exp}&s=${await podpisz(env, `${f.klucz}|${exp}`)}`,
  })));
}

async function opisAdmina(env, url, zid, man) {
  const pliki = await zLinkami(env, await plikiZlecenia(env, zid), url.origin);
  return {
    zid, tytul: man.tytul || "", waznyDo: man.waznyDo || null,
    linkKlienta: man.tokenKlienta ? `${url.origin}/u/${man.tokenKlienta}` : null,
    linkDrukarni: man.tokenDrukarni && man.zatwierdzono ? `${url.origin}/d/${man.tokenDrukarni}` : null,
    zatwierdzono: man.zatwierdzono || null, drukarnia: man.drukarnia || "",
    mailDrukarni: man.mailDrukarni || null,
    mailOdpowiedz: man.mailOdpowiedz || null, mailLink: man.mailLink || null,
    proofy: await zLinkami(env, await plikiZlecenia(env, zid, "proof"), url.origin),
    wiadomosci: man.wiadomosci || [], proofStatus: man.proofStatus || null, odDrukarni: !!man.odDrukarniNowe,
    przypKlient: man.przypKlient || null, przypDrukarnia: man.przypDrukarnia || null,
    akceptacja: man.akceptacja ? { ...man.akceptacja, token: undefined, link: `${url.origin}/a/${man.akceptacja.token}` } : null,
    wiadomosciKlient: man.wiadomosciKlient || [], odKlienta: !!man.odKlientaNowe, mailKlient: man.mailKlient || null,
    pliki: pliki.map((f) => ({ ...f, nowy: !man.zatwierdzono || f.wgrano > man.zatwierdzono })),
  };
}

// ---------------------------------------------------------------------------- bezpieczeństwo

let jwksCache = { czas: 0, klucze: [] };
async function zalogowany(req, env) {
  const t = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const czesci = t.split(".");
  if (czesci.length !== 3) throw blad(401, "Zaloguj się ponownie.");
  const [h64, p64, s64] = czesci;
  const naglowek = JSON.parse(tekstB64(h64)), dane = JSON.parse(tekstB64(p64));
  if (Date.now() - jwksCache.czas > 3600e3) {
    const r = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
    jwksCache = { czas: Date.now(), klucze: (await r.json()).keys || [] };
  }
  const jwk = jwksCache.klucze.find((k) => k.kid === naglowek.kid);
  if (!jwk) throw blad(401, "Zaloguj się ponownie.");
  const klucz = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", klucz, bajtyB64(s64), new TextEncoder().encode(`${h64}.${p64}`));
  const projekt = env.PROJEKT || "panel-wycen-ibprojekt";
  const teraz = Date.now() / 1000;
  if (!ok || dane.aud !== projekt || dane.iss !== `https://securetoken.google.com/${projekt}` || dane.exp < teraz || !dane.email_verified)
    throw blad(401, "Zaloguj się ponownie.");
  return { uid: dane.sub, email: String(dane.email || "").toLowerCase() };
}
const admini = (env) => String(env.ADMINI || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

async function podpisz(env, tekst) {
  if (!env.SEKRET) throw blad(500, "Brak SEKRET w ustawieniach Workera");
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SEKRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const s = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(tekst)));
  return btoa(String.fromCharCode(...s)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function naglowkiCors(req, env) {
  const origin = req.headers.get("Origin") || "";
  const dozwolone = String(env.ORIGINS || "https://108bart108.github.io").split(",").map((x) => x.trim());
  return dozwolone.includes(origin)
    ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS", "Vary": "Origin" }
    : {};
}

// ---------------------------------------------------------------------------- pomocnicze

const json = (d, status = 200, h = {}) => new Response(JSON.stringify(d), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...h } });
const html = (t) => new Response(t, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
const blad = (status, message) => Object.assign(new Error(message), { status });
const wymagaj = (x) => { if (!x || !/^[A-Za-z0-9_-]{1,80}$/.test(String(x))) throw blad(400, "Brak lub zły identyfikator zlecenia"); return String(x); };
const losowy = () => { const b = crypto.getRandomValues(new Uint8Array(24)); return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const tekstB64 = (s) => new TextDecoder().decode(bajtyB64(s));
function bajtyB64(s) { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }
const mb = (b) => (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + " MB";
function bezpiecznaNazwa(n) {
  const czysta = String(n || "plik").normalize("NFC").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+/, "").trim().slice(0, 150);
  return czysta || "plik";
}
// ---------------------------------------------------------------------------- mail do drukarni

const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

// Wysyła drukarni link do zatwierdzonych plików; wynik zapisuje w manifeście (widać go w tabeli).
async function mailDoDrukarni(env, url, zid, man) {
  const doKogo = man.drukarnia || "";
  const wynik = { do: doKogo, kiedy: new Date().toISOString(), ok: false };
  try {
    if (!EMAIL.test(doKogo)) throw new Error("Brak poprawnego e-maila drukarni w zleceniu.");
    if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) throw new Error("Poczta nie jest jeszcze ustawiona w Workerze (SMTP_HOST, SMTP_USER, SMTP_PASS).");
    const pliki = await plikiPrzekazane(env, zid, man);
    if (!pliki.length) throw new Error("Brak zatwierdzonych plików — drukarnia dostałaby pusty link. Wgraj pliki i zatwierdź je ponownie.");
    const kolejny = !!(man.mailDrukarni && man.mailDrukarni.ok);
    const link = `${url.origin}/d/${man.tokenDrukarni}`;
    const tytul = man.tytul || "zlecenie";
    const wazny = new Date(man.drukarniaWaznyDo).toLocaleDateString("pl-PL", { timeZone: "Europe/Warsaw" });
    const nowe = (f) => kolejny && man.poprzednieZatwierdzenie && f.wgrano > man.poprzednieZatwierdzenie;
    const lista = pliki.map((f) => `• ${f.nazwa} (${rozmiarTekst(f.rozmiar)})${nowe(f) ? " — NOWY" : ""}`).join("\n");
    const wstep = kolejny
      ? `do zlecenia „${tytul}” zostały wgrane nowe lub poprawione pliki do druku. Prosimy drukować z aktualnej wersji.`
      : `pliki do druku do zlecenia „${tytul}” zostały wgrane.`;
    const panel = man.zapytanieId ? "\nPliki są też widoczne w panelu wycen przy tym zleceniu.\n" : "";
    const tekst = `Dzień dobry,\n\n${wstep}\nMożna je pobrać pod linkiem (bez logowania):\n${link}\n\nPliki:\n${lista}\n\nLink jest ważny do ${wazny}.${panel}\nProszę o potwierdzenie odbioru plików i terminu wysyłki.\n\nPozdrawiam\nBartosz Zając\nIB Projekt Printing\ntel. 792 331 442 · bz@ibprojekt.eu\n`;
    const html = `<div style="font-family:Georgia,serif;font-size:16px;line-height:1.5;color:#111;max-width:600px">
<p>Dzień dobry,</p><p>${esc(wstep)}<br>Można je pobrać pod linkiem (bez logowania):</p>
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#111;color:#fff;padding:12px 22px;text-decoration:none;display:inline-block">Pobierz pliki do druku</a></p>
<p style="font-size:14px;color:#555">lub skopiuj adres: <a href="${esc(link)}">${esc(link)}</a></p>
<p><b>Pliki:</b><br>${pliki.map((f) => `${esc(f.nazwa)} <span style="color:#666">(${rozmiarTekst(f.rozmiar)})</span>${nowe(f) ? ' <b style="color:#b00">NOWY</b>' : ""}`).join("<br>")}</p>
<p>Link jest ważny do ${esc(wazny)}.${man.zapytanieId ? " Pliki są też widoczne w panelu wycen przy tym zleceniu." : ""}</p>
<p>Proszę o potwierdzenie odbioru plików i terminu wysyłki.</p>
<p>Pozdrawiam<br><b>Bartosz Zając</b><br>IB Projekt Printing<br>tel. 792 331 442 · bz@ibprojekt.eu</p></div>`;
    await wyslijMail(env, { do: doKogo, temat: `${kolejny ? "Nowe pliki do druku" : "Pliki do druku"} — ${tytul}`, tekst, html });
    wynik.ok = true;
  } catch (e) {
    wynik.blad = String(e.message || e).slice(0, 300);
    console.log("mail do drukarni:", wynik.blad);
  }
  man.mailDrukarni = wynik;
  if (wynik.ok) man.poprzednieZatwierdzenie = man.zatwierdzono;
  await zapiszManifest(env, zid, man);
  return wynik;
}

function rozmiarTekst(b) {
  return b >= 1e9 ? (b / 1e9).toFixed(2).replace(".", ",") + " GB" : b >= 1e6 ? (b / 1e6).toFixed(1).replace(".", ",") + " MB" : Math.max(1, Math.round(b / 1e3)) + " kB";
}

// Prosty klient SMTP na gniazdach Cloudflare: port 465 (SSL od początku) albo 587 (STARTTLS).
async function wyslijMail(env, { do: odbiorca, temat, tekst, html, zalaczniki = [], bcc = [] }) {
  const port = Number(env.SMTP_PORT || 465);
  const login = String(env.SMTP_USER).trim();
  const nadawca = String(env.MAIL_FROM || `IB Projekt Printing <${login}>`).trim();
  const adresNadawcy = (nadawca.match(/<([^>]+)>/) || [, nadawca])[1];
  const kopia = [...String(env.MAIL_KOPIA || "").split(","), ...bcc].map((x) => String(x).trim().toLowerCase()).filter((x, i, a) => EMAIL.test(x) && x !== odbiorca && a.indexOf(x) === i);
  const domena = adresNadawcy.split("@")[1] || "ibprojekt.eu";

  let gniazdo = connect({ hostname: env.SMTP_HOST, port }, { secureTransport: port === 465 ? "on" : "starttls", allowHalfOpen: false });
  let czytnik, pisarz, bufor = "";
  const dek = new TextDecoder(), kod = new TextEncoder();
  const podlacz = () => { czytnik = gniazdo.readable.getReader(); pisarz = gniazdo.writable.getWriter(); bufor = ""; };
  const odpowiedz = async () => {
    for (;;) {
      const linie = bufor.split("\r\n");
      for (let i = 0; i < linie.length - 1; i++) {
        if (/^\d{3} /.test(linie[i])) { const t = linie.slice(0, i + 1).join("\n"); bufor = linie.slice(i + 1).join("\r\n"); return { kod: +linie[i].slice(0, 3), t }; }
      }
      const { value, done } = await czytnik.read();
      if (done) throw new Error("Serwer poczty zamknął połączenie.");
      bufor += dek.decode(value, { stream: true });
    }
  };
  const komenda = async (linia, oczekiwane, ukryj) => {
    if (linia != null) await pisarz.write(kod.encode(linia + "\r\n"));
    const r = await odpowiedz();
    if (!oczekiwane.includes(r.kod)) throw new Error(`Serwer poczty: ${ukryj ? "(logowanie)" : (linia || "powitanie").split(" ")[0]} → ${r.t.slice(0, 200)}`);
    return r;
  };
  const b64 = (t) => { const b = kod.encode(t); let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  const b64linie = (t) => b64(t).replace(/.{1,76}/g, "$&\r\n");
  const naglowek = (t) => /^[\x20-\x7e]*$/.test(t) ? t : `=?UTF-8?B?${b64(t)}?=`;
  const wNadawcy = nadawca.match(/^(.*?)\s*<([^>]+)>$/);

  const limit = new Promise((_, nie) => setTimeout(() => nie(new Error("Serwer poczty nie odpowiada (limit 20 s).")), 20000));
  const praca = (async () => {
    podlacz();
    await komenda(null, [220]);
    await komenda(`EHLO ${domena}`, [250]);
    if (port !== 465) {
      await komenda("STARTTLS", [220]);
      czytnik.releaseLock(); pisarz.releaseLock();
      gniazdo = gniazdo.startTls();
      podlacz();
      await komenda(`EHLO ${domena}`, [250]);
    }
    await komenda("AUTH LOGIN", [334]);
    await komenda(b64(login), [334], true);
    await komenda(b64(String(env.SMTP_PASS)), [235], true);
    await komenda(`MAIL FROM:<${adresNadawcy}>`, [250]);
    for (const r of [odbiorca, ...kopia]) await komenda(`RCPT TO:<${r}>`, [250, 251]);
    await komenda("DATA", [354]);
    const granica = "=_ib" + losowy().slice(0, 16), granicaZew = "=_ibz" + losowy().slice(0, 16);
    const tresc = [
      `--${granica}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64linie(tekst.replace(/\r?\n/g, "\r\n")),
      `--${granica}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64linie(html),
      `--${granica}--`, "",
    ];
    // z załącznikami: multipart/mixed (treść + pliki); dane załącznika już w base64
    const czesci = zalaczniki.length ? [
      `Content-Type: multipart/mixed; boundary="${granicaZew}"`, "", `--${granicaZew}`, `Content-Type: multipart/alternative; boundary="${granica}"`, "", ...tresc,
      ...zalaczniki.flatMap((z) => [`--${granicaZew}`, `Content-Type: ${z.typ || "application/octet-stream"}; name="${naglowek(z.nazwa)}"`, "Content-Transfer-Encoding: base64",
        `Content-Disposition: attachment; filename="${naglowek(z.nazwa)}"`, "", String(z.dane).replace(/[^A-Za-z0-9+/=]/g, "").replace(/.{1,76}/g, "$&\r\n")]),
      `--${granicaZew}--`, "",
    ] : [`Content-Type: multipart/alternative; boundary="${granica}"`, "", ...tresc];
    const wiad = [
      `From: ${wNadawcy ? `${naglowek(wNadawcy[1].replace(/^"|"$/g, ""))} <${wNadawcy[2]}>` : adresNadawcy}`,
      `To: <${odbiorca}>`,
      `Subject: ${naglowek(temat)}`,
      `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
      `Message-ID: <${losowy().slice(0, 24)}@${domena}>`,
      "MIME-Version: 1.0",
      ...czesci,
    ].join("\r\n");
    await komenda(wiad + "\r\n.", [250]);
    try { await komenda("QUIT", [221]); } catch {}
  })();
  try { await Promise.race([praca, limit]); }
  finally { try { await gniazdo.close(); } catch {} }
}

async function push(env, tytul, tresc) {
  let ok = false;
  if (env.NTFY_TOPIC) {
    try {
      // tytuł w adresie, bo nagłówki HTTP w Workerze nie przyjmą polskich znaków ani emoji
      const temat = String(env.NTFY_TOPIC).trim();
      const naglowki = { "Content-Type": "text/plain; charset=utf-8" };
      // z tokenem konta ntfy limit liczy się na konto, a nie na wspólny adres serwerów Cloudflare
      if (env.NTFY_TOKEN) naglowki.Authorization = `Bearer ${String(env.NTFY_TOKEN).trim()}`;
      const r = await fetch(`https://ntfy.sh/${encodeURIComponent(temat)}?title=${encodeURIComponent(tytul)}&tags=file_folder`, { method: "POST", body: tresc, headers: naglowki });
      ok = r.ok;
      console.log(`ntfy: ${r.status} ${env.NTFY_TOKEN ? "(z tokenem)" : "(bez tokenu)"} ${ok ? "OK" : (await r.text()).slice(0, 300)}`);
    } catch (e) { console.log("ntfy błąd:", e.message); }
  }
  // powiadomienie zawsze idzie też mailem na skrzynkę admina (ntfy z serwerów Cloudflare bywa zablokowany limitem)
  if (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) {
    const doKogo = String(env.POWIADOMIENIA_MAIL || env.SMTP_USER).trim();
    try {
      await wyslijMail({ ...env, MAIL_KOPIA: "" }, { do: doKogo, temat: tytul, tekst: tresc + "\n", html: `<p style="font:16px Georgia,serif">${esc(tresc).replace(/\n/g, "<br>")}</p>` });
      console.log("powiadomienie mailem:", doKogo);
    } catch (e) { console.log("powiadomienie mailem — błąd:", e.message); }
  }
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------------------------------------------------------------------------- strony

const STYL = `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Cormorant+SC:wght@600&family=EB+Garamond:wght@400;600&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;background:#faf9f6;color:#111;font:18px/1.55 'EB Garamond',Georgia,serif}
.w{max-width:760px;margin:0 auto;padding:28px 18px 60px}header{border-bottom:4px double #111;padding-bottom:12px;margin-bottom:26px}
.logo{font:600 24px 'Cormorant SC',Georgia,serif;letter-spacing:.12em}.small{font-size:15px;color:#555}
h1{font:600 30px 'Cormorant SC',Georgia,serif;letter-spacing:.04em;margin:0 0 6px}
.drop{border:2px dashed #111;background:#fff;padding:34px 18px;text-align:center;cursor:pointer;margin:18px 0}
.drop.nad{background:#f1efe8}.btn{display:inline-block;font:600 17px 'Cormorant SC',Georgia,serif;letter-spacing:.08em;background:#111;color:#fff;border:0;padding:12px 26px;cursor:pointer;text-decoration:none}
.btn:hover{background:#991a15}table{width:100%;border-collapse:collapse;background:#fff}td,th{text-align:left;padding:9px 8px;border-bottom:1px solid #ddd;vertical-align:middle}
.bar{height:6px;background:#e6e3da;margin-top:5px}.bar i{display:block;height:100%;width:0;background:#111}.ok{color:#2e6b2e}.err{color:#991a15}
</style>`;

function stronaWgrywania(token) {
  return `<!doctype html><html lang="pl"><head><meta charset="utf-8"><title>Wgraj pliki do druku — IB Projekt Printing</title>${STYL}</head><body><div class="w">
<header><div class="logo">IB Projekt Printing</div><div class="small">Bezpieczne przesyłanie plików do druku</div></header>
<h1 id="tytul">Pliki do druku</h1><p class="small" id="info">Ładowanie…</p>
<div class="drop" id="drop"><strong>Przeciągnij tutaj pliki</strong><br><span class="small">albo kliknij, aby wybrać z dysku · PDF, ZIP, TIFF i inne · nawet kilka GB</span>
<input type="file" id="plik" multiple hidden></div>
<table id="lista"></table>
<p class="small" style="margin-top:22px">Pliki trafiają wyłącznie do IB Projekt Printing. Po sprawdzeniu przekażemy je do produkcji.
Pytania: bz@ibprojekt.eu · tel. 792 331 442. Instrukcja przygotowania plików: <a href="https://ibprojekt.eu" target="_blank">ibprojekt.eu</a>.</p>
</div><script>
const API = location.pathname.replace(/\\/$/, "");
const CZESC = 20 * 1024 * 1024;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const mb = (b) => (b / 1048576).toFixed(1).replace(".", ",") + " MB";
async function info() {
  const r = await fetch(API + "/info"); const d = await r.json();
  if (!r.ok) { $("info").innerHTML = '<span class="err">' + esc(d.blad) + '</span>'; $("drop").style.display = "none"; return; }
  $("tytul").textContent = d.tytul ? "Pliki do druku: " + d.tytul : "Pliki do druku";
  $("info").textContent = "Link ważny do " + new Date(d.waznyDo).toLocaleDateString("pl-PL") + ". Już wgrane: " + (d.pliki.length ? d.pliki.map((f) => f.nazwa).join(", ") : "brak") + ".";
}
function wyslijCzesc(url, blob, postep) {
  return new Promise((ok, nie) => {
    const x = new XMLHttpRequest(); x.open("PUT", url);
    x.upload.onprogress = (e) => { if (e.lengthComputable) postep(e.loaded); };
    x.onload = () => { let d = {}; try { d = JSON.parse(x.responseText); } catch (e) {} if (x.status >= 200 && x.status < 300) ok(d); else nie(new Error(d.blad || ("błąd " + x.status))); };
    x.onerror = () => nie(new Error("brak połączenia")); x.send(blob);
  });
}
async function wgraj(f) {
  const w = document.createElement("tr");
  w.innerHTML = '<td>' + esc(f.name) + '<div class="bar"><i></i></div></td><td class="small" style="width:150px">' + mb(f.size) + '</td>';
  $("lista").appendChild(w);
  const pasek = w.querySelector("i"), st = w.children[1];
  let start;
  try {
    start = await (await fetch(API + "/start", { method: "POST", body: JSON.stringify({ nazwa: f.name, rozmiar: f.size, typ: f.type }) })).json();
    if (start.blad) throw new Error(start.blad);
    const czesci = [];
    for (let i = 0, nr = 1; i < Math.max(f.size, 1); i += CZESC, nr++) {
      let proba = 0, d;
      const pokaz = (bajty) => { const pr = Math.min(99, Math.floor(((i + bajty) / Math.max(f.size, 1)) * 100)); pasek.style.width = pr + "%"; st.textContent = pr + "% z " + mb(f.size); };
      while (true) {
        try {
          d = await wyslijCzesc(API + "/czesc?klucz=" + encodeURIComponent(start.klucz) + "&uploadId=" + encodeURIComponent(start.uploadId) + "&nr=" + nr, f.slice(i, i + CZESC), pokaz);
          break;
        } catch (e) { if (++proba >= 4) throw e; await new Promise((ok) => setTimeout(ok, 2000 * proba)); }
      }
      czesci.push(d);
    }
    const k = await fetch(API + "/koniec", { method: "POST", body: JSON.stringify({ klucz: start.klucz, uploadId: start.uploadId, czesci }) });
    if (!k.ok) throw new Error((await k.json()).blad);
    pasek.style.width = "100%"; st.innerHTML = '<span class="ok">✓ wgrano</span>';
  } catch (e) {
    st.innerHTML = '<span class="err">błąd: ' + esc(e.message) + ' — spróbuj ponownie</span>';
    if (start && start.uploadId) fetch(API + "/przerwij", { method: "POST", body: JSON.stringify({ klucz: start.klucz, uploadId: start.uploadId }) });
  }
}
async function wgrajWszystkie(lista) { for (const f of lista) await wgraj(f); info(); }
$("drop").onclick = () => $("plik").click();
$("plik").onchange = (e) => wgrajWszystkie([...e.target.files]);
["dragenter", "dragover"].forEach((t) => $("drop").addEventListener(t, (e) => { e.preventDefault(); $("drop").classList.add("nad"); }));
["dragleave", "drop"].forEach((t) => $("drop").addEventListener(t, (e) => { e.preventDefault(); $("drop").classList.remove("nad"); }));
$("drop").addEventListener("drop", (e) => wgrajWszystkie([...e.dataTransfer.files]));
info();
</script></body></html>`;
}

function stronaAkceptacji() {
  return `<!doctype html><html lang="pl"><head><meta charset="utf-8"><title>Proof do akceptacji — IB Projekt Printing</title>${STYL}
<style>
.st{padding:14px 16px;margin:16px 0;border-left:4px solid}.st.ok{background:#eef6ee;border-color:#2e6b2e}.st.zle{background:#fbeeee;border-color:#991a15}
.notka{border-left:3px solid #111;padding:4px 12px;white-space:pre-wrap;margin:14px 0}
textarea{width:100%;min-height:110px;font:inherit;padding:10px;border:1px solid #bbb;background:#fff}
.przyciski{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px}.btn.zle{background:#991a15}
.lista li{margin:6px 0}
</style></head><body><div class="w">
<header><div class="logo">IB Projekt Printing</div><div class="small">Akceptacja proofa przed drukiem</div></header>
<h1 id="tytul">Proof do akceptacji</h1>
<p class="small" id="info">Ładowanie…</p>
<div id="tresc" style="display:none">
<div id="notka"></div>
<h2 style="font:600 19px 'Cormorant SC',Georgia,serif;letter-spacing:.06em;border-bottom:1px solid #111;padding-bottom:4px">Proof</h2>
<table id="pliki"></table>
<p class="small">Proszę sprawdzić zwłaszcza teksty, kolory, spady i kolejność stron. Druk ruszy po akceptacji.</p>
<div id="status"></div>
<div id="formularz">
<textarea id="tekst" placeholder="Uwagi (wymagane, jeśli coś trzeba poprawić) — np. „str. 4: literówka w nazwisku”"></textarea>
<div class="przyciski"><button class="btn" id="akc" type="button">✓ Akceptuję do druku</button><button class="btn zle" id="uw" type="button">Zgłaszam uwagi</button></div>
<p class="small" id="wynik"></p>
</div></div>
<p class="small" style="margin-top:26px">Pytania: bz@ibprojekt.eu · tel. 792 331 442</p>
</div><script>
const API = location.pathname.replace(/\\/$/, "");
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const mb = (b) => (b / 1048576).toFixed(1).replace(".", ",") + " MB";
async function info() {
  const r = await fetch(API + "/info"); const d = await r.json();
  if (!r.ok) { $("info").innerHTML = '<span class="err">' + esc(d.blad) + '</span>'; return; }
  $("tytul").textContent = "Proof do akceptacji: " + d.tytul;
  $("info").textContent = "Przesłano " + new Date(d.wyslano).toLocaleDateString("pl-PL") + " · link ważny do " + new Date(d.waznyDo).toLocaleDateString("pl-PL") + ".";
  $("notka").innerHTML = d.tekst ? '<div class="notka">' + esc(d.tekst) + '</div>' : "";
  $("pliki").innerHTML = d.pliki.map((f) => '<tr><td>' + esc(f.nazwa) + '</td><td class="small">' + mb(f.rozmiar) + '</td><td><a class="btn" href="' + esc(f.url) + '" target="_blank" rel="noopener">Otwórz</a></td></tr>').join("");
  const o = d.odpowiedzi.at(-1);
  $("status").innerHTML = !o ? "" : o.decyzja === "akceptuje"
    ? '<div class="st ok"><b>✓ Dziękujemy — proof zaakceptowany ' + new Date(o.kiedy).toLocaleString("pl-PL") + '.</b><br>Przekazujemy go do druku.' + (o.tekst ? '<br>Komentarz: ' + esc(o.tekst) : '') + '</div>'
    : '<div class="st zle"><b>Uwagi wysłane ' + new Date(o.kiedy).toLocaleString("pl-PL") + '.</b><br>' + esc(o.tekst) + '<br>Prześlemy poprawiony proof.</div>';
  $("formularz").style.display = o ? "none" : "";
  $("tresc").style.display = "";
}
async function wyslij(decyzja) {
  const tekst = $("tekst").value.trim();
  if (decyzja === "poprawki" && !tekst) { $("wynik").innerHTML = '<span class="err">Napisz, co trzeba poprawić.</span>'; $("tekst").focus(); return; }
  if (decyzja === "akceptuje" && !confirm("Akceptuję proof i zlecam druk. Kontynuować?")) return;
  $("akc").disabled = $("uw").disabled = true; $("wynik").textContent = "Wysyłanie…";
  try {
    const r = await fetch(API + "/odpowiedz", { method: "POST", body: JSON.stringify({ decyzja, tekst }) });
    if (!r.ok) throw new Error((await r.json()).blad);
    $("wynik").textContent = ""; await info();
  } catch (e) { $("wynik").innerHTML = '<span class="err">Błąd: ' + esc(e.message) + '</span>'; }
  $("akc").disabled = $("uw").disabled = false;
}
$("akc").onclick = () => wyslij("akceptuje");
$("uw").onclick = () => wyslij("poprawki");
info();
</script></body></html>`;
}

function stronaDrukarni(wPanelu) {
  return `<!doctype html><html lang="pl"><head><meta charset="utf-8"><title>Zlecenie — IB Projekt Printing</title>${STYL}
<style>
${wPanelu ? "body{background:transparent;font-size:16px}.w{padding:0;max-width:none}header{display:none}h1{display:none}" : ""}
h2{font:600 19px 'Cormorant SC',Georgia,serif;letter-spacing:.06em;margin:30px 0 10px;border-bottom:1px solid #111;padding-bottom:4px}
.st{padding:12px 16px;margin:14px 0;border-left:4px solid}.st.ok{background:#eef6ee;border-color:#2e6b2e}.st.zle{background:#fbeeee;border-color:#991a15}.st.czeka{background:#f4f1e8;border-color:#8a7a3a}
.msg{border:1px solid #ddd;background:#fff;padding:10px 14px;margin:10px 0}.msg.ib{border-left:4px solid #111}.msg.dr{border-left:4px solid #8a7a3a}
.msg .kto{font-size:14px;color:#555}.msg .tx{white-space:pre-wrap;margin:6px 0}.msg a{margin-right:12px}
.tag{display:inline-block;font-size:13px;padding:1px 8px;margin-left:6px;color:#fff}.tag.ok{background:#2e6b2e}.tag.zle{background:#991a15}
textarea{width:100%;min-height:110px;font:inherit;padding:10px;border:1px solid #bbb;background:#fff}
.drop{padding:22px}
</style></head><body><div class="w">
<header><div class="logo">IB Projekt Printing</div><div class="small">Zlecenie dla drukarni</div></header>
<h1 id="tytul">Zlecenie</h1>
<div id="status"></div>
<p class="small" id="info">Ładowanie…</p>
<div id="tresc" style="display:none">
<h2>Pliki do druku</h2><div id="pliki"></div>
<h2>Proofy i uwagi</h2><div id="watek"></div>
<h2>Wyślij proof do akceptacji lub uwagi do plików</h2>
<div class="drop" id="drop"><strong>Przeciągnij tutaj proof</strong><br><span class="small">albo kliknij, aby wybrać pliki (PDF, JPG…) — wgrywanie rusza od razu; można też wysłać sam komentarz</span><input type="file" id="plik" multiple hidden></div>
<table id="lista"></table>
<textarea id="tekst" placeholder="Komentarz, np. „Proof do akceptacji” albo uwagi do plików: brak spadów, niska rozdzielczość, kolory RGB…"></textarea>
<p><button class="btn" id="wyslij" type="button">Wyślij do IB Projekt Printing</button> <span class="small" id="wynik"></span></p>
</div>
<p class="small" style="margin-top:22px">Pytania: bz@ibprojekt.eu · tel. 792 331 442</p>
</div><script>
const API = location.pathname.replace(/\\/$/, "");
const CZESC = 20 * 1024 * 1024;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const mb = (b) => (b / 1048576).toFixed(1).replace(".", ",") + " MB";
const data = (t) => new Date(t).toLocaleString("pl-PL", { dateStyle: "short", timeStyle: "short" });
let wybrane = [];
function zajety(t) { try { parent.postMessage({ ibProjektZajety: t }, "*"); } catch (e) {} }
function wysokosc() { try { parent.postMessage({ ibProjektWysokosc: document.documentElement.scrollHeight }, "*"); } catch (e) {} }
new ResizeObserver(wysokosc).observe(document.body);
async function info() {
  const r = await fetch(API + "/info"); const d = await r.json();
  if (!r.ok) { $("info").innerHTML = '<span class="err">' + esc(d.blad) + '</span>'; return; }
  $("tytul").textContent = d.tytul || "Zlecenie";
  $("info").textContent = "Strona ważna do " + new Date(d.waznyDo).toLocaleDateString("pl-PL") + ".";
  $("tresc").style.display = "";
  const S = { zaakceptowany: ["ok", "✓ Proof zaakceptowany przez IB Projekt Printing — można drukować."],
    poprawki: ["zle", "Do proofa są uwagi — zobacz ostatnią wiadomość poniżej i prześlij poprawiony proof."],
    czeka: ["czeka", "Proof wysłany — czeka na akceptację IB Projekt Printing."] }[d.proofStatus];
  $("status").innerHTML = S ? '<div class="st ' + S[0] + '">' + S[1] + '</div>' : "";
  $("pliki").innerHTML = d.pliki.length ? "<table>" + d.pliki.map((f) => '<tr><td>' + esc(f.nazwa) + '</td><td class="small">' + mb(f.rozmiar) + '</td><td><a class="btn" href="' + esc(f.url) + '">Pobierz</a></td></tr>').join("") + "</table>"
    : "<p class='small'>Pliki pojawią się tutaj po akceptacji przez IB Projekt Printing.</p>";
  const url = Object.fromEntries(d.proofy.map((f) => [f.nazwa, f]));
  $("watek").innerHTML = d.wiadomosci.length ? d.wiadomosci.map((w) => {
    const tag = w.decyzja === "akceptuje" ? '<span class="tag ok">AKCEPTACJA</span>' : w.decyzja === "poprawki" ? '<span class="tag zle">POPRAWKI</span>' : "";
    return '<div class="msg ' + (w.od === "ib" ? "ib" : "dr") + '"><div class="kto"><b>' + (w.od === "ib" ? "IB Projekt Printing" : "Drukarnia") + "</b> · " + data(w.kiedy) + tag + "</div>"
      + (w.tekst ? '<div class="tx">' + esc(w.tekst) + "</div>" : "")
      + (w.pliki && w.pliki.length ? "<div>" + w.pliki.map((n) => url[n] ? '📎 <a href="' + esc(url[n].url) + '">' + esc(n) + "</a>" : "📎 " + esc(n) + " (usunięty)").join(" ") + "</div>" : "") + "</div>";
  }).join("") : "<p class='small'>Na razie brak. Tutaj pojawią się wysłane proofy, uwagi i odpowiedzi IB Projekt Printing.</p>";
  wysokosc();
}
let kolejka = Promise.resolve(), wTrakcie = 0;
function rysujWybrane() {
  $("lista").innerHTML = wybrane.map((x, i) => '<tr><td>' + esc(x.f.name) + '<div class="bar"><i style="width:' + x.post + '%"></i></div></td><td class="small" style="width:190px">'
    + (x.stan === "ok" ? '<span class="ok">✓ wgrano</span> · ' + mb(x.f.size) + ' · <a href="#" data-i="' + i + '" class="usun">usuń</a>'
      : x.stan === "blad" ? '<span class="err">błąd: ' + esc(x.blad) + '</span> · <a href="#" data-i="' + i + '" class="usun">usuń</a>'
      : x.stan === "wgrywa" ? x.post + "% z " + mb(x.f.size) : "czeka · " + mb(x.f.size)) + '</td></tr>').join("")
    + (wybrane.length ? '<tr><td colspan="2" class="small">' + (wTrakcie ? "Trwa wgrywanie — możesz już pisać komentarz. Wiadomość wyślesz po zakończeniu." : "Pliki wgrane. Dopisz komentarz i kliknij „Wyślij do IB Projekt Printing”.") + '</td></tr>' : "");
  document.querySelectorAll(".usun").forEach((a) => a.onclick = (e) => { e.preventDefault(); wybrane.splice(+a.dataset.i, 1); rysujWybrane(); });
  wysokosc();
}
function dodaj(lista) {
  for (const f of lista) {
    const x = { f, post: 0, stan: "czeka" };
    wybrane.push(x); wTrakcie++; zajety(true);
    kolejka = kolejka.then(() => wgraj(x)).catch(() => {}).then(() => { if (--wTrakcie === 0) zajety(false); rysujWybrane(); });
  }
  rysujWybrane();
}
async function wgraj(x) {
  const f = x.f;
  x.stan = "wgrywa"; rysujWybrane();
  let start;
  try {
    start = await (await fetch(API + "/start", { method: "POST", body: JSON.stringify({ nazwa: f.name, typ: f.type }) })).json();
    if (start.blad) throw new Error(start.blad);
    const czesci = [];
    for (let i = 0, nr = 1; i < Math.max(f.size, 1); i += CZESC, nr++) {
      let proba = 0, d;
      const pokaz = (bajty) => { const pr = Math.min(99, Math.floor(((i + bajty) / Math.max(f.size, 1)) * 100)); if (pr !== x.post) { x.post = pr; rysujWybrane(); } };
      while (true) {
        try { d = await wyslijCzesc(API + "/czesc?klucz=" + encodeURIComponent(start.klucz) + "&uploadId=" + encodeURIComponent(start.uploadId) + "&nr=" + nr, f.slice(i, i + CZESC), pokaz); break; }
        catch (e) { if (++proba >= 4) throw e; await new Promise((ok) => setTimeout(ok, 2000 * proba)); }
      }
      czesci.push(d);
    }
    const k = await fetch(API + "/koniec", { method: "POST", body: JSON.stringify({ klucz: start.klucz, uploadId: start.uploadId, czesci }) });
    if (!k.ok) throw new Error((await k.json()).blad);
    x.post = 100; x.stan = "ok"; x.nazwa = start.nazwa;
  } catch (e) {
    x.stan = "blad"; x.blad = e.message;
    if (start && start.uploadId) fetch(API + "/przerwij", { method: "POST", body: JSON.stringify({ klucz: start.klucz, uploadId: start.uploadId }) });
  }
  rysujWybrane();
}
function wyslijCzesc(url, blob, postep) {
  return new Promise((ok, nie) => {
    const x = new XMLHttpRequest(); x.open("PUT", url);
    x.upload.onprogress = (e) => { if (e.lengthComputable) postep(e.loaded); };
    x.onload = () => { let d = {}; try { d = JSON.parse(x.responseText); } catch (e) {} if (x.status >= 200 && x.status < 300) ok(d); else nie(new Error(d.blad || ("błąd " + x.status))); };
    x.onerror = () => nie(new Error("brak połączenia")); x.send(blob);
  });
}
$("wyslij").onclick = async () => {
  const tekst = $("tekst").value.trim();
  if (!tekst && !wybrane.length) { $("wynik").innerHTML = '<span class="err">Dodaj plik albo napisz komentarz.</span>'; return; }
  $("wyslij").disabled = true; zajety(true);
  try {
    if (wTrakcie) { $("wynik").textContent = "Czekam, aż pliki się wgrają…"; await kolejka; }
    if (wybrane.some((x) => x.stan === "blad")) throw new Error("część plików nie wgrała się — usuń je z listy albo dodaj jeszcze raz");
    $("wynik").textContent = "Wysyłanie…";
    const nazwy = wybrane.filter((x) => x.stan === "ok").map((x) => x.nazwa);
    const r = await fetch(API + "/wiadomosc", { method: "POST", body: JSON.stringify({ tekst, pliki: nazwy }) });
    if (!r.ok) throw new Error((await r.json()).blad);
    wybrane = []; rysujWybrane(); $("tekst").value = "";
    $("wynik").innerHTML = '<span class="ok">✓ Wysłano. IB Projekt Printing dostał powiadomienie.</span>';
    await info();
  } catch (e) { $("wynik").innerHTML = '<span class="err">Błąd: ' + esc(e.message) + '</span>'; }
  $("wyslij").disabled = false; zajety(wTrakcie > 0);
};
$("drop").onclick = () => $("plik").click();
$("plik").onchange = (e) => { dodaj([...e.target.files]); e.target.value = ""; };
["dragenter", "dragover"].forEach((t) => $("drop").addEventListener(t, (e) => { e.preventDefault(); $("drop").classList.add("nad"); }));
["dragleave", "drop"].forEach((t) => $("drop").addEventListener(t, (e) => { e.preventDefault(); $("drop").classList.remove("nad"); }));
$("drop").addEventListener("drop", (e) => dodaj([...e.dataTransfer.files]));
info();
</script></body></html>`;
}

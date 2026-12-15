// Pilotage de Spotify depuis la page animateur + envoi des paroles synchronisées à l'écran TV.
// - Connexion OAuth "PKCE" (aucun secret dans le code, seulement le Client ID de l'appli Spotify).
// - Lecture : Spotify Web API (compte Premium requis), sur l'appareil Spotify actif.
// - Paroles : LRCLIB (lrclib.net), synchronisées avec la position de lecture.
// - L'écran TV (même navigateur) reçoit position + paroles via BroadcastChannel.
window.BTSpotify = (() => {
  const LS = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
  };
  const K = { client: "blindtest_sp_client", tok: "blindtest_sp_token", ver: "blindtest_sp_verifier" };
  const SCOPES = "user-modify-playback-state user-read-playback-state";
  const REDIRECT = location.origin + location.pathname;
  const tv = "BroadcastChannel" in window ? new BroadcastChannel("blindtest-tv") : null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let panel, getState, rpc, opener;
  let tok = (() => { try { return JSON.parse(LS.get(K.tok)); } catch { return null; } })();
  let device = null, deviceName = "", playing = false, msg = "", lastSent = null;
  let lyricsQid = null, lyricsCur = null, polling = false, clock = null;
  let shift = 0, shiftBase = null, shiftSave = null;
  const lyricsCache = {}, coverCache = {};

  const clientId = () => QUIZ_CONFIG.spotifyClientId || LS.get(K.client) || "";
  const send = (m) => tv && tv.postMessage(m);
  const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const trackId = (q) => q.spotify_url.split("/").pop().split("?")[0];
  const uriOf = (q) => "spotify:track:" + trackId(q);

  // ---------- Connexion ----------
  async function login() {
    const ver = b64url(crypto.getRandomValues(new Uint8Array(48)));
    LS.set(K.ver, ver);
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ver)));
    location.href = "https://accounts.spotify.com/authorize?" + new URLSearchParams({
      response_type: "code", client_id: clientId(), scope: SCOPES, redirect_uri: REDIRECT,
      code_challenge_method: "S256", code_challenge: challenge,
    });
  }

  async function tokenRequest(params) {
    const r = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId(), ...params }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error_description || j.error || "HTTP " + r.status);
    tok = { access: j.access_token, refresh: j.refresh_token || tok?.refresh, exp: Date.now() + (j.expires_in - 60) * 1000 };
    LS.set(K.tok, JSON.stringify(tok));
  }

  async function handleRedirect() {
    const p = new URLSearchParams(location.search);
    if (!p.has("code") && !p.has("error")) return;
    history.replaceState(null, "", REDIRECT);
    if (p.get("error")) { msg = "Connexion Spotify annulée."; return; }
    try {
      await tokenRequest({ grant_type: "authorization_code", code: p.get("code"), redirect_uri: REDIRECT, code_verifier: LS.get(K.ver) || "" });
      msg = "";
    } catch (e) { msg = "Connexion Spotify impossible : " + e.message; }
  }

  function disconnect(why) {
    tok = null; device = null; LS.set(K.tok, null); msg = why || ""; render();
  }

  async function access() {
    if (!tok) return null;
    if (Date.now() > tok.exp) {
      try { await tokenRequest({ grant_type: "refresh_token", refresh_token: tok.refresh }); }
      catch { disconnect("Session Spotify expirée : reconnecte-toi."); return null; }
    }
    return tok.access;
  }

  async function api(method, path, body, retried) {
    const a = await access();
    if (!a) throw Object.assign(new Error("Spotify non connecté"), { status: 0 });
    const r = await fetch("https://api.spotify.com/v1" + path, {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: "Bearer " + a, ...(body ? { "Content-Type": "application/json" } : {}) },
    });
    if (r.status === 401 && !retried) { tok.exp = 0; return api(method, path, body, true); }
    const txt = await r.text();
    let j = null; try { j = txt ? JSON.parse(txt) : null; } catch {}
    if (!r.ok) throw Object.assign(new Error(j?.error?.message || "HTTP " + r.status), { status: r.status, reason: j?.error?.reason });
    return j;
  }

  // ---------- Lecture ----------
  // Message lisible + détail brut de Spotify (utile pour diagnostiquer).
  function explain(e) {
    console.warn("Spotify", e.status, e.reason, e.message);
    const raw = ` [${e.status}${e.reason ? " " + e.reason : ""} : ${e.message}]`;
    if (e.status === 404 || e.reason === "NO_ACTIVE_DEVICE") return "Aucun appareil Spotify actif : ouvre l'appli Spotify sur l'ordinateur et lance n'importe quel titre une fois." + raw;
    if (e.reason === "PREMIUM_REQUIRED") return "Spotify indique que ce compte n'est pas Premium." + raw;
    if (e.status === 403 && /not registered|developer dashboard|user may not/i.test(e.message))
      return "Ce compte Spotify n'est pas autorisé sur ton appli développeur (ajoute-le dans User Management)." + raw;
    if (e.status === 403) return "Spotify a refusé la commande." + raw;
    if (e.status === 429) return "Spotify demande de ralentir, réessaie dans quelques secondes." + raw;
    return "Spotify :" + raw;
  }

  async function devices() {
    const d = await api("GET", "/me/player/devices");
    return (d?.devices || []).filter((x) => !x.is_restricted);
  }

  async function pickDevice() {
    const list = await devices();
    const dev = list.find((x) => x.is_active) || list.find((x) => x.type === "Computer") || list[0];
    if (dev) { device = dev.id; deviceName = dev.name; }
    return dev;
  }

  // Lance un titre : 1) sur l'appareil connu, 2) sinon on (ré)active l'appareil puis on relance.
  async function play(q, positionMs = 0) {
    if (!tok || !q) return;
    // Question sans musique (image seule) : on coupe la chanson précédente.
    if (!q.spotify_url) {
      try { await api("PUT", "/me/player/pause"); } catch {}
      playing = false; render(); return;
    }
    const body = { uris: [uriOf(q)], position_ms: positionMs };
    let ok = false;
    try {
      await api("PUT", "/me/player/play" + (device ? "?device_id=" + device : ""), body);
      msg = ""; playing = ok = true;
    } catch (e) {
      try {
        if (e.status !== 404 && e.status !== 403 && e.status !== 502) throw e;
        if (!(await pickDevice())) throw Object.assign(new Error("aucun appareil"), { status: 404, reason: "NO_ACTIVE_DEVICE" });
        await api("PUT", "/me/player", { device_ids: [device], play: false });
        await sleep(600);
        await api("PUT", "/me/player/play?device_id=" + device, body);
        msg = ""; playing = ok = true;
      } catch (e2) { msg = explain(e2); }
    }
    render();
    return ok;
  }

  // ---------- Mode « Retrouver les paroles » ----------
  // La question donne les mots à trouver (bonne réponse) et le moment approximatif de leur ligne (lyric_t).
  // On retrouve la ligne exacte dans les paroles synchronisées : la chanson démarre un peu avant
  // et s'arrête juste avant cette ligne ; les propositions et le chrono s'ouvrent à l'arrêt.
  const PREROLL = { easy: 15, medium: 12, hard: 10 }; // secondes de musique avant l'arrêt
  const STOP_MARGIN = 1.0;   // on coupe une seconde avant le début de la ligne (le chanteur attaque parfois en avance)
  const PAUSE_LEAD = 150;    // temps moyen (ms) pour que Spotify exécute la pause
  const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[’`]/g, "'").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();
  let stopJob = null, lyricQ = null;

  // Prépare la question : ligne visée, moments de départ et d'arrêt, ligne à trous.
  function lyricPlan(q, lines) {
    const answer = q.choices[q.correct_index], ans = norm(answer), k = answer.trim().split(/\s+/).length;
    let idx = -1;
    (lines || []).forEach((l, i) => {
      const n = norm(l.text);
      if (i > 0 && (n === ans || n.startsWith(ans + " "))
          && (idx < 0 || Math.abs(l.t - q.lyric_t) < Math.abs(lines[idx].t - q.lyric_t))) idx = i;
    });
    if (idx >= 0 && Math.abs(lines[idx].t - q.lyric_t) > 15) idx = -1; // trop loin : autre passage de la chanson
    const stop = Math.max(1, (idx >= 0 ? lines[idx].t : +q.lyric_t) - STOP_MARGIN);
    // Départ au début d'une ligne, environ PREROLL secondes avant l'arrêt (ou au tout début de la chanson).
    const want = stop - (PREROLL[q.level] || 12);
    let start = 0;
    if (want > 4) {
      start = want;
      if (lines) for (const l of lines) if (l.t <= want) start = l.t; else break;
      start = Math.max(0, start - 0.8);
    }
    // Ligne à trous : facile = toute la suite de la ligne, moyen = le mot suivant, difficile = rien.
    let prompt = Array(k).fill("___").join(" ");
    if (idx >= 0) {
      const rest = lines[idx].text.trim().split(/\s+/).slice(k);
      if (rest.length) prompt += q.level === "easy" ? " " + rest.join(" ")
        : q.level === "medium" ? " " + rest[0] + (rest.length > 1 ? " …" : "") : " …";
    }
    return { idx, found: idx >= 0, start_ms: Math.round(start * 1000), stop_ms: Math.round(stop * 1000), prompt,
             before: idx >= 0 ? lines.slice(0, idx) : (lines || []).filter((l) => l.t < stop) };
  }

  // Lance une question « paroles » : départ un peu avant, puis arrêt automatique juste avant les mots.
  async function startLyricQuestion(q) {
    const pos = getState?.()?.current_q;
    stopJob = null;
    const l = await fetchLyrics(q).catch(() => null);
    const plan = lyricPlan(q, l?.lines);
    lyricQ = { qid: q.id, pos, plan };
    sendLyricQ();
    renderStatus();
    if (!tok) return; // sans Spotify : l'animateur arrête et ouvre les réponses à la main
    const ok = await play(q, plan.start_ms);
    const playAt = Date.now();
    if (!plan.found) msg = "⚠️ Ligne introuvable dans les paroles synchronisées : arrêt calculé sur le minutage prévu.";
    if (ok && lyricQ?.qid === q.id) armStop(q, plan, playAt);
    renderStatus();
  }

  // Écran TV : les lignes déjà chantées défilent ; la ligne à compléter et la suite restent cachées.
  function sendLyricQ() {
    if (!lyricQ) return;
    send({ type: "lyricq", qid: lyricQ.pos, lines: lyricQ.plan.before.slice(-12), stop: lyricQ.plan.stop_ms / 1000 });
  }

  // Surveille la position de lecture et met en pause pile au bon moment (réglage affiné à chaque relevé).
  // Sécurité : juste après le lancement, Spotify renvoie parfois une position fausse (celle de la chanson
  // précédente) ; on n'arrête donc jamais avant la durée d'écoute prévue moins 1,5 s, mesurée à l'horloge.
  async function armStop(q, plan, playAt = Date.now()) {
    const job = stopJob = { qid: q.id };
    const id = trackId(q);
    const minWall = playAt + (plan.stop_ms - plan.start_ms) - 1500;
    let misses = 0, shared = false;
    await sleep(1000);
    while (stopJob === job) {
      let p = null;
      const t0 = Date.now();
      try { p = await api("GET", "/me/player"); } catch {}
      const t1 = Date.now();
      if (stopJob !== job) return;
      if (!p?.item || !p.is_playing) {
        if (++misses > 40) { stopJob = null; msg = "Arrêt automatique abandonné : la chanson ne joue pas. Utilise le bouton ⏸ Arrêter et ouvrir."; renderStatus(); return; }
        await sleep(300); continue;
      }
      misses = 0;
      // Spotify remplace parfois la piste demandée par une autre version du même titre (identifiant différent,
      // ancien identifiant dans linked_from). Si l'identifiant ne correspond pas, on ne se fie pas à la position
      // renvoyée : on compte le temps écoulé depuis le lancement, la chanson est quand même arrêtée à l'heure.
      const same = p.item.id === id || p.item.linked_from?.id === id;
      const posNow = same ? p.progress_ms + (t1 - t0) / 2 + (Date.now() - t1)
                          : plan.start_ms + (Date.now() - playAt);
      // Karaoké des téléphones (et de l'écran TV s'il est sur un autre appareil) : position de lecture partagée.
      if (!shared && posNow >= plan.start_ms - 2000 && posNow < plan.stop_ms) {
        shared = true;
        rpc?.("admin_listen", { p_listen: { lines: plan.before.slice(-12), pos_ms: Math.round(posNow) } });
      }
      const left = Math.max(plan.stop_ms - posNow, minWall - Date.now());
      if (left > 2500) { await sleep(Math.min(left - 1800, 5000)); continue; }
      await sleep(Math.max(0, left - PAUSE_LEAD));
      if (stopJob !== job) return;
      return stopAndOpen(true);
    }
  }

  // Pause + ouverture des réponses (automatique, ou bouton de secours de l'animateur).
  async function stopAndOpen(auto) {
    stopJob = null;
    if (tok) {
      try { await api("PUT", "/me/player/pause" + (device ? "?device_id=" + device : "")); } catch {}
      playing = false;
    }
    const plan = lyricQ?.plan;
    if (!auto) renderStatus();
    send({ type: "lyricstop", qid: lyricQ?.pos });
    await opener?.(plan?.prompt || "___");
  }

  // Pause / reprise selon l'état réel du lecteur (évite les refus « commande inutile » de Spotify).
  async function toggle() {
    try {
      const p = await api("GET", "/me/player");
      if (p?.is_playing) await api("PUT", "/me/player/pause");
      else if (p?.item) await api("PUT", "/me/player/play" + (p.device?.id ? "?device_id=" + p.device.id : ""));
      else { const s = getState(); if (s?.question) return play(s.question); }
      playing = !p?.is_playing; msg = "";
    } catch (e) { msg = explain(e); }
    render();
  }

  // Position de lecture → écran TV (karaoké)
  async function poll() {
    const s = getState?.();
    if (polling || !tok || !s || (s.status !== "question" && s.status !== "reveal")) return;
    polling = true;
    const t0 = Date.now();
    let p;
    try { p = await api("GET", "/me/player"); } catch { return; } finally { polling = false; }
    if (!p || !p.item) return;
    const t1 = Date.now();
    playing = p.is_playing;
    if (p.device) { device = p.device.id; deviceName = p.device.name; }
    // Spotify a mesuré la position à peu près au milieu de la requête : on en déduit l'heure de début de la chanson.
    // Cette heure est lissée d'un relevé à l'autre pour que les paroles ne sautent pas au gré du réseau.
    const start = (t0 + t1) / 2 - p.progress_ms;
    if (!p.is_playing) clock = null;
    else if (!clock || clock.track !== p.item.id || Math.abs(start - clock.start) > 1000) clock = { track: p.item.id, start };
    else if (t1 - t0 < 1000) clock.start += (start - clock.start) * 0.2;
    const at = Date.now();
    lastSent = { type: "now", qid: s.current_q, trackId: p.item.id, progress_ms: clock ? at - clock.start : p.progress_ms, duration_ms: p.item.duration_ms, is_playing: p.is_playing, at };
    send(lastSent);
    renderStatus();
  }

  // ---------- Paroles ----------
  function parseLrc(lrc) {
    const out = [];
    for (const row of lrc.split(/\r?\n/)) {
      const m = row.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
      if (m) out.push({ t: +m[1] * 60 + +m[2], text: m[3].trim() });
    }
    return out.length ? out : null;
  }

  // Une seule recherche par chanson (la promesse est mise en cache ; en cas d'échec réseau, nouvel essai après 20 s).
  function fetchLyrics(q) {
    if (!lyricsCache[q.id]) lyricsCache[q.id] = searchLyrics(q).then((res) => {
      if (!res.found) setTimeout(() => delete lyricsCache[q.id], 20000);
      return res;
    });
    return lyricsCache[q.id];
  }

  // Durée Spotify de la piste, pour choisir les paroles calées sur la bonne version (facultatif).
  async function trackDuration(q) {
    if (!tok) return null;
    try { return (await api("GET", "/tracks/" + trackId(q)))?.duration_ms / 1000 || null; } catch { return null; }
  }

  // Paroles synchronisées uniquement : d'abord la sauvegarde Supabase, sinon LRCLIB (et on sauvegarde la réponse).
  async function searchLyrics(q) {
    const res = { type: "lyrics", qid: q.id, title: q.track_title, artist: q.track_artist, lines: null, found: false };
    if (!q.spotify_url) return { ...res, found: true }; // question image sans musique : pas de paroles
    const saved = await rpc?.("admin_lyrics_get", { p_track_id: trackId(q) });
    // Liste vide : chanson marquée « sans paroles » par l'animateur, on ne cherche pas ailleurs.
    if (saved) return { ...res, lines: saved.length ? saved : null, found: true };

    const params = new URLSearchParams({
      track_name: q.track_title.replace(/\s*\(.*?\)/g, ""),
      artist_name: q.track_artist.split(/\s*(?:&|,|feat\.?)\s*/i)[0],
    });
    // Candidats : la correspondance exacte de LRCLIB (titre + artiste + durée Spotify à 2 s près), qui départage
    // deux chansons du même nom (« Maman » 2015 et « maman » 2025 de Louane), puis les résultats de la recherche.
    const dur = await trackDuration(q);
    let exact = null, list = null;
    if (dur) {
      try { const r = await fetch("https://lrclib.net/api/get?" + params + "&duration=" + Math.round(dur)); if (r.ok) exact = await r.json(); } catch {}
    }
    for (let i = 0; i < 3 && !list; i++) {
      try { const r = await fetch("https://lrclib.net/api/search?" + params); if (r.ok) list = await r.json(); } catch {}
      if (!list) await sleep(1500);
    }
    if (!list && !exact) return res; // service indisponible : on ne conclut rien pour cette chanson
    res.found = true;
    // Une version dont la durée s'écarte de plus de 10 s de celle de Spotify serait décalée : mieux vaut aucune parole.
    const cands = [exact, ...(list || [])]
      .filter((x) => x?.syncedLyrics && (!dur || Math.abs(x.duration - dur) <= 10))
      .map((x) => ({ x, lines: parseLrc(x.syncedLyrics) })).filter((c) => c.lines);
    let best = cands[0];
    if (dur && cands.length) {
      const end = (c) => c.lines[c.lines.length - 1].t;
      // Sans correspondance exacte : la version dont la durée est la plus proche.
      if (best.x !== exact) best = cands.slice().sort((a, b) => Math.abs(a.x.duration - dur) - Math.abs(b.x.duration - dur))[0];
      // Plusieurs fiches ont parfois la même durée et LRCLIB en renvoie une au hasard, parfois décalée
      // (ex. Mon mec à moi : première ligne 11 s trop tard). Si la plupart des versions démarrent
      // à un autre moment (plus de 3 s d'écart), on suit la majorité.
      const t0 = (c) => c.lines[0].t, near = (c) => cands.filter((o) => Math.abs(t0(o) - t0(c)) <= 1.5).length;
      const top = cands.reduce((a, c) => near(c) > near(a) ? c : a, best);
      if (Math.abs(t0(top) - t0(best)) > 3 && near(top) >= 2 * near(best)) best = top;
      // Certaines fiches portent la bonne durée mais les paroles d'une version plus courte (ex. La tribu de Dana) :
      // si d'autres vont nettement plus loin dans la chanson (30 s de plus, sans dépasser la fin),
      // on prend la version la plus répandue parmi elles (même heure de première ligne).
      const later = cands.filter((c) => end(c) <= dur + 1 && end(c) - end(best) > 30);
      if (later.length) {
        const groups = {};
        later.forEach((c) => (groups[Math.round(c.lines[0].t)] ||= []).push(c));
        best = Object.values(groups).sort((a, b) => b.length - a.length)[0][0];
      }
    }
    res.lines = best?.lines || null;
    await rpc?.("admin_lyrics_put", { p_track_id: trackId(q), p_lines: res.lines });
    return res;
  }

  // Boutons de décalage : avance ou retarde toutes les lignes de la chanson en cours, puis sauvegarde le réglage.
  function shiftLyrics(delta) {
    const q = getState?.()?.question;
    if (!q || !lyricsCur?.lines) return;
    shiftBase ||= lyricsCur.lines;
    shift = Math.round((shift + delta) * 10) / 10;
    const lines = shiftBase.map((l) => ({ ...l, t: Math.max(0, Math.round((l.t + shift) * 100) / 100) }));
    lyricsCur = { ...lyricsCur, lines };
    lyricsCache[q.id] = Promise.resolve({ ...lyricsCur, found: true });
    send(lyricsCur);
    renderStatus();
    clearTimeout(shiftSave);
    shiftSave = setTimeout(() => rpc("admin_lyrics_put", { p_track_id: trackId(q), p_lines: lines }), 800);
  }

  // Bouton « Paroles fausses » : retire les paroles de la chanson en cours (pochette ou image à la place)
  // et la marque « sans paroles » pour qu'elles ne reviennent pas.
  async function blockLyrics() {
    const q = getState?.()?.question;
    if (!q?.spotify_url || !lyricsCur?.lines) return;
    if (!confirm("Retirer les paroles de cette chanson ? Elles ne seront plus cherchées (la pochette ou l'image s'affiche à la place).")) return;
    clearTimeout(shiftSave);
    await rpc("admin_lyrics_block", { p_track_id: trackId(q) });
    lyricsCur = { ...lyricsCur, lines: null };
    lyricsCache[q.id] = Promise.resolve({ ...lyricsCur, found: true });
    send(lyricsCur);
    renderStatus();
  }

  // Bouton « Préparer les paroles » : sauvegarde à l'avance tout un blind test.
  async function prepareLyrics(quizId, onProgress) {
    // Sans Spotify, pas de durée : on risquerait de prendre les paroles d'une autre version (live, remix…).
    if (!tok) return { needSpotify: true };
    const rows = await rpc("admin_lyrics_status", { p_quiz_id: quizId });
    if (!rows) return { error: true };
    let synced = rows.filter((q) => q.lyrics === "synced").length, none = 0, failures = 0, failed = 0, done = 0;
    const todo = rows.filter((q) => q.lyrics !== "synced" && q.lyrics !== "off" && q.spotify_url);
    none = rows.filter((q) => !q.spotify_url || q.lyrics === "off").length; // sans musique ou marquées « sans paroles »
    for (const q of todo) {
      onProgress({ done, todo: todo.length, synced, total: rows.length });
      const res = await searchLyrics(q);
      done++;
      if (res.lines) synced++; else if (res.found) none++; else failed++;
      failures = res.found ? 0 : failures + 1;
      if (failures >= 3) return { outage: true, synced, none, total: rows.length };
      await sleep(400);
    }
    return { synced, none, failed, total: rows.length };
  }

  // Pochette : l'image de révélation ou celle de la question si elle en a une (ex. photo de la série),
  // sinon celle de l'album, via le service public de Spotify, sans connexion (image 640 px si possible).
  function fetchCover(q) {
    const own = q.cover_url || q.image_url;
    if (own || !q.spotify_url) return Promise.resolve(own || null);
    if (!coverCache[q.id]) coverCache[q.id] = (async () => {
      try {
        const r = await fetch("https://open.spotify.com/oembed?url=" + encodeURIComponent("https://open.spotify.com/track/" + trackId(q)));
        if (r.ok) return (await r.json()).thumbnail_url?.replace("/ab67616d00001e02", "/ab67616d0000b273") || null;
      } catch {}
      setTimeout(() => delete coverCache[q.id], 20000);
      return null;
    })();
    return coverCache[q.id];
  }

  // ---------- Branchement sur la partie ----------
  // Appelé à chaque nouvel état reçu (rafraîchissement ou action).
  function onState(s) {
    // Mode paroles : les paroles de la question suivante sont chargées d'avance (le départ doit être immédiat).
    if (tok && s.next_question?.kind === "lyrics") fetchLyrics(s.next_question);
    if (lyricQ && (s.status !== "question" || s.question?.id !== lyricQ.qid)) {
      if (s.status !== "reveal" || s.question?.id !== lyricQ.qid) lyricQ = null;
      stopJob = null;
    }
    if (stopJob && s.answers_open) stopJob = null; // ouvert entre-temps (bouton de secours)
    if ((s.status === "question" || s.status === "reveal") && s.question) {
      fetchLyrics(s.question); // préchargement
      fetchCover(s.question);
      if (s.status === "reveal" && lyricsQid !== s.current_q) {
        // L'écran TV repère la question par sa position (current_q), pas par l'id de la question.
        // Titre et artiste partent tout de suite ; pochette et paroles suivent dès qu'elles arrivent.
        const pos = lyricsQid = s.current_q, q = s.question;
        shift = 0; shiftBase = null;
        lyricsCur = { type: "lyrics", qid: pos, title: q.track_title, artist: q.track_artist, lines: null, cover: null, pending: true };
        send(lyricsCur);
        const update = (patch) => { if (lyricsQid === pos) { lyricsCur = { ...lyricsCur, ...patch }; send(lyricsCur); renderStatus(); } };
        fetchCover(q).then((cover) => update({ cover }));
        fetchLyrics(q).then((l) => update({ lines: l.lines, pending: false }));
      }
    }
    if (s.status !== "reveal") { lyricsQid = null; lyricsCur = null; }
    renderStatus();
  }

  // Appelé après un clic de l'animateur (Démarrer / Suivante…) : on change de chanson.
  function afterAction(prev, s) {
    const q = s.question;
    if (s.status === "question" && q && (prev?.status !== "question" || prev?.current_q !== s.current_q)) {
      if (q.kind === "lyrics" && !s.answers_open) startLyricQuestion(q); else play(q);
    }
    // Révélation d'une question « paroles » : la chanson reprend là où elle s'était arrêtée et chante la réponse.
    if (s.status === "reveal" && prev?.status === "question" && q?.kind === "lyrics" && tok) {
      stopJob = null;
      api("PUT", "/me/player/play" + (device ? "?device_id=" + device : "")).then(() => { playing = true; renderStatus(); }).catch(() => {});
    }
  }

  // Bouton « Relancer » : une question « paroles » encore fermée repart de son point de départ.
  function restart() {
    const s = getState(); const q = s?.question || s?.next_question;
    if (!q) return;
    if (s.status === "question" && q.kind === "lyrics" && !s.answers_open) startLyricQuestion(q); else play(q);
  }

  // ---------- Panneau ----------
  function render() {
    if (!panel) return;
    if (!clientId()) {
      panel.innerHTML = `
        <h3>🎧 Spotify</h3>
        <p class="small muted">Pour que la chanson change toute seule, crée une appli Spotify (une seule fois) :</p>
        <ol class="small muted" style="padding-left:18px;margin:6px 0 10px">
          <li>Va sur <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener" style="color:var(--accent2)">developer.spotify.com/dashboard</a> → <b>Create app</b></li>
          <li>Redirect URI : <code style="color:var(--accent2);word-break:break-all">${esc(REDIRECT)}</code></li>
          <li>Coche <b>Web API</b>, enregistre, puis copie le <b>Client ID</b> ici :</li>
        </ol>
        <div style="display:flex;gap:8px"><input type="text" id="spClient" placeholder="Client ID" style="font-size:.95rem;padding:10px">
        <button class="btn" id="spSave">OK</button></div>
        <div class="err small">${esc(msg)}</div>`;
      panel.querySelector("#spSave").onclick = () => {
        const v = panel.querySelector("#spClient").value.trim();
        if (/^[0-9a-f]{32}$/i.test(v)) { LS.set(K.client, v); msg = ""; } else msg = "Ce Client ID ne ressemble pas à celui de Spotify (32 caractères).";
        render();
      };
      return;
    }
    if (!tok) {
      panel.innerHTML = `
        <h3>🎧 Spotify</h3>
        <button class="btn spotify block" id="spLogin">Connecter mon Spotify</button>
        <div class="err small">${esc(msg)}</div>
        <p class="hint">Compte Premium nécessaire. <a href="#" id="spForget" style="color:var(--muted)">Changer de Client ID</a></p>`;
      panel.querySelector("#spLogin").onclick = login;
      panel.querySelector("#spForget").onclick = (e) => { e.preventDefault(); LS.set(K.client, null); render(); };
      return;
    }
    panel.innerHTML = `
      <h3>🎧 Spotify <span class="small" style="color:var(--ok)">● connecté</span></h3>
      <div class="small muted" id="spStatus"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="btn ghost" id="spToggle" style="padding:10px 14px"></button>
        <button class="btn ghost" id="spRestart" style="padding:10px 14px" title="Relancer la chanson de la question en cours">↺ Relancer</button>
      </div>
      <div id="spShift" hidden style="margin-top:10px">
        <div class="small muted">Paroles en avance sur la musique : <b>+</b>. En retard : <b>−</b>. Réglage gardé pour cette chanson (<span id="spShiftVal"></span>).</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
          ${[-5, -0.5, 0.5, 5].map((d) => `<button class="btn ghost" data-shift="${d}" style="padding:8px 12px">${d > 0 ? "+" : "−"}${String(Math.abs(d)).replace(".", ",")} s</button>`).join("")}
          <button class="btn ghost" id="spBlock" style="padding:8px 12px" title="Paroles d'une autre version : les retirer">🚫 Paroles fausses</button>
        </div>
      </div>
      <div class="err small" id="spMsg"></div>
      <p class="hint">La chanson se lance toute seule à chaque nouvelle question. <a href="#" id="spOut" style="color:var(--muted)">Déconnecter</a></p>`;
    panel.querySelector("#spToggle").onclick = toggle;
    // Relance la chanson en cours, ou à l'accueil la première chanson (pratique pour tester).
    panel.querySelector("#spRestart").onclick = restart;
    panel.querySelector("#spOut").onclick = (e) => { e.preventDefault(); disconnect(); };
    panel.querySelectorAll("[data-shift]").forEach((b) => b.onclick = () => shiftLyrics(+b.dataset.shift));
    panel.querySelector("#spBlock").onclick = blockLyrics;
    renderStatus();
  }

  function renderStatus() {
    if (!panel || !tok) return;
    const st = panel.querySelector("#spStatus"); if (!st) return;
    const s = getState?.();
    let lyr = "";
    if (s?.status === "reveal") lyr = lyricsCur && !lyricsCur.pending ? (lyricsCur.lines ? " · 🎤 paroles sur l'écran TV" : " · pas de paroles synchronisées") : " · recherche des paroles…";
    if (s?.status === "question" && s.question?.kind === "lyrics" && !s.answers_open)
      lyr = stopJob ? ` · ⏸ arrêt automatique à ${fmtTime(lyricQ?.plan.stop_ms)}` : lyricQ ? " · arrêt automatique en attente de la lecture" : " · préparation de la question…";
    st.textContent = (deviceName ? "Appareil : " + deviceName : "Appareil : celui où Spotify est ouvert") + lyr;
    panel.querySelector("#spToggle").textContent = playing ? "⏸ Pause" : "▶ Reprendre";
    panel.querySelector("#spMsg").textContent = msg;
    panel.querySelector("#spShift").hidden = !(s?.status === "reveal" && lyricsCur?.lines);
    panel.querySelector("#spShiftVal").textContent = (shift > 0 ? "+" : shift < 0 ? "−" : "") + String(Math.abs(shift)).replace(".", ",") + " s";
  }

  const fmtTime = (ms) => { const s = Math.max(0, Math.round((ms || 0) / 1000)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };

  async function init(el, stateGetter, rpcCall, opts = {}) {
    panel = el; getState = stateGetter; rpc = rpcCall; opener = opts.onOpen;
    await handleRedirect();
    render();
    setInterval(poll, 1000);
    if (tv) tv.onmessage = (e) => {
      if (e.data?.type !== "hello") return;
      if (lyricsCur) send(lyricsCur);
      if (lastSent) send(lastSent);
      sendLyricQ();
    };
  }

  // Infos pour la page animateur (question « paroles » en cours).
  const lyricInfo = () => lyricQ && { found: lyricQ.plan.found, start: fmtTime(lyricQ.plan.start_ms), stop: fmtTime(lyricQ.plan.stop_ms), armed: !!stopJob };

  return { init, onState, afterAction, play, prepareLyrics, stopAndOpen, startLyricQuestion, lyricInfo, connected: () => !!tok,
           countdown: (n) => send({ type: "countdown", n }), revealCountdown: (n) => send({ type: "revealcd", n }) };
})();

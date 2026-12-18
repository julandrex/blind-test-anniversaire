// Connexion au projet Supabase "blind-test-anniversaire".
// La clé "anon" est publique par conception : la sécurité est assurée côté base
// (RLS + fonctions, et le code PIN pour l'animateur).
window.QUIZ_CONFIG = {
  supabaseUrl: "https://eebmedpowzrpccbfijje.supabase.co",
  supabaseKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVlYm1lZHBvd3pycGNjYmZpamplIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTMyOTAwNTEsImV4cCI6MjEwODg2NjA1MX0.GO_QU0KOfOonxv3aJ4iZs-DiD0FF1cM7elR15kyvCnE",
  // Durée (s) du chrono : les points baissent de 500 à 100 pendant ce temps — doit correspondre à private.score_for
  bonusSeconds: 30,
  // Bouton « Révéler avec chrono » : durée (s) du compte à rebours affiché sur l'écran TV avant la révélation
  revealCountdown: 5,
  // Adresse publique de la page invités (utilisée pour le QR code). Vide = déduite de l'adresse actuelle.
  publicUrl: "https://julandrex.github.io/blind-test-anniversaire/"
};

window.playerUrl = QUIZ_CONFIG.publicUrl || new URL("./", location.href).href;
window.isLocalUrl = !/^https?:/.test(playerUrl) || /\/\/(localhost|127\.0\.0\.1)/.test(playerUrl);

window.quizDb = supabase.createClient(QUIZ_CONFIG.supabaseUrl, QUIZ_CONFIG.supabaseKey, {
  auth: { persistSession: false }
});

// Intitulé de la question selon son type (artist, title ou movie pour les chansons de film).
window.askLabel = (kind) => ({
  artist: "🎤 Qui chante ?", movie: "🎬 De quel film ?", series: "📺 De quelle série ?",
  original: "🎙️ Qui chantait l'original ?", year: "📅 En quelle année est sortie l'original ?",
  lyrics: "📝 Retrouve les paroles !", actor: "🎭 Qui est la vedette du film ?", dj: "🎧 Qui mixe ?", release: "📅 En quelle année est sortie cette chanson ?",
}[kind] || "🎶 Quel est le titre ?");

// Mode « Retrouver les paroles » : niveau de la question (facile, moyen, difficile).
window.LEVELS = {
  easy: { label: "Facile", icon: "🟢", color: "#2fd47e" },
  medium: { label: "Moyen", icon: "🟠", color: "#ff9f1c" },
  hard: { label: "Difficile", icon: "🔴", color: "#ff4d6d" },
};
// Ligne à compléter : chaque « ___ » devient une case vide.
// Temps limite pour répondre (s) selon le niveau — doit correspondre à private.answer_limit. null = jusqu'à la révélation.
window.answerLimit = (q) => (q?.level === "easy" ? 10 : null);
// Durée de la barre de temps : le temps limite, sinon la durée du bonus de rapidité.
window.timeWindow = (q) => answerLimit(q) || QUIZ_CONFIG.bonusSeconds;
// Points d'une bonne réponse donnée après `secs` secondes : 500 pendant 2 s, puis baisse régulière
// jusqu'à 100 à la fin du chrono, 100 ensuite. Doit correspondre à private.score_for (bareme_points.sql).
window.pointsAt = (secs, q) => Math.max(100, 500 - Math.floor(Math.max(0, secs - 2) * 400 / Math.max(timeWindow(q) - 2, 1)));
// Karaoké d'écoute partagé par la base : position de lecture (s) d'après l'horloge du serveur.
window.listenPos = (s, clockOffset) => s?.listen?.at
  ? (s.listen.pos_ms + Date.now() + clockOffset - new Date(s.listen.at).getTime()) / 1000 : null;
// Indice de la ligne en cours (-1 avant la première).
window.lineAt = (lines, pos) => { let i = -1; if (pos != null) while (i + 1 < lines.length && lines[i + 1].t <= pos + 0.15) i++; return i; };
window.promptHtml = (text) => esc(text || "___").replace(/_{3,}/g, '<span class="gap"></span>');
window.levelTag = (level) => {
  const l = LEVELS[level];
  return l ? `<span class="pill lvl" style="color:${l.color};border-color:${l.color}88">${l.icon} ${l.label}</span>` : "";
};

window.esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Empêche l'écran de se mettre en veille tant que la page est ouverte (téléphones des invités, écran TV, animateur).
// Le navigateur relâche ce verrou quand la page passe en arrière-plan : on le redemande au retour,
// et au premier toucher (certains navigateurs l'exigent).
(() => {
  if (!("wakeLock" in navigator)) return;
  let lock = null;
  const keep = async () => {
    if (document.hidden || (lock && !lock.released)) return;
    try { lock = await navigator.wakeLock.request("screen"); } catch {}
  };
  document.addEventListener("visibilitychange", keep);
  ["pointerdown", "keydown"].forEach((ev) => document.addEventListener(ev, keep, { passive: true }));
  keep();
})();

// Rafraîchit `refresh` à chaque changement de la partie (temps réel) + filet de sécurité par polling.
// Une seule demande à la fois par page : si le serveur est lent, on attend la réponse avant de redemander
// (sinon les demandes s'empilent et le serveur s'écroule), et on espace les demandes tant qu'il peine.
window.watchGame = (refresh, pollMs) => {
  let busy = false, again = false, slow = 0, timer = null;
  const run = async () => {
    clearTimeout(timer);
    if (busy) { again = true; return; }
    busy = true;
    const t0 = Date.now();
    try { await refresh(); } catch {}
    const took = Date.now() - t0;
    slow = took > 3000 ? Math.min(slow + 1, 4) : Math.max(slow - 1, 0);
    busy = false;
    if (again) { again = false; timer = setTimeout(run, 300); return; }
    timer = setTimeout(run, pollMs * (1 + slow) + Math.random() * 500);
  };
  quizDb.channel("game").on("postgres_changes", { event: "*", schema: "public", table: "game" }, () => run()).subscribe();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) run(); });
  run();
};

// Avatars : petite pastille (photo si le joueur en a mis une, sinon initiale).
// Les photos sont chargées à part et une seule fois, dès qu'une pastille apparaît dans la page.
const avatarCache = {};
window.avatarTag = (id, name) => `<i class="av" data-av="${esc(id)}">${esc((name || "?").trim().charAt(0).toUpperCase())}</i>`;

function paintAvatars() {
  document.querySelectorAll(".av[data-av]:not([data-done])").forEach((el) => {
    const id = el.dataset.av;
    if (!(id in avatarCache)) return;
    el.dataset.done = "1";
    if (avatarCache[id]) { const img = new Image(); img.alt = ""; img.src = avatarCache[id]; el.replaceChildren(img); }
  });
}

let avatarTimer = null;
async function loadAvatars() {
  avatarTimer = null;
  const ids = [...new Set([...document.querySelectorAll(".av[data-av]")].map((el) => el.dataset.av))].filter((id) => !(id in avatarCache));
  if (ids.length) {
    const { data, error } = await quizDb.rpc("get_avatars", { p_ids: ids.slice(0, 100) });
    if (error) return;
    ids.slice(0, 100).forEach((id) => { avatarCache[id] = data?.[id] || null; });
  }
  paintAvatars();
}
new MutationObserver(() => {
  paintAvatars();
  if (!avatarTimer && document.querySelector(".av[data-av]:not([data-done])")) avatarTimer = setTimeout(loadAvatars, 150);
}).observe(document.body, { childList: true, subtree: true });

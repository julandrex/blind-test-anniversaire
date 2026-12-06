// Écrans de fin de blind test, communs aux trois pages (téléphones, écran TV, animateur).
//  - renderRound : fin d'UN blind test (la partie peut continuer) : les points cumulés grimpent dans le classement.
//  - renderFinale : clôture finale : 3 barres de points qui montent et forment le podium, puis l'annonce, puis les autres résultats.
// Dépend de config.js (esc, avatarTag).
(function () {
  const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fmt = (n) => Math.round(n).toLocaleString("fr-FR");
  let stopCurrent = null;

  const chips = (played, label) => (played && played.length)
    ? `<div class="fin-chips" aria-label="${esc(label)}">${played.map((z) => `<span>🎵 ${esc(z.name)}</span>`).join("")}</div>` : "";

  const restRow = (p, mine, withGain) => `
    <li class="${p.id === mine ? "me" : ""}"><span class="rk">${p.rank}</span>${avatarTag(p.id, p.name)}<span class="nm">${esc(p.name)}</span>
      ${withGain && p.gain > 0 ? `<span class="gain">+${fmt(p.gain)}</span>` : ""}<span class="sc" data-to="${p.score}" data-from="${Math.max(0, p.score - (withGain ? p.gain : 0))}">${fmt(p.score)}</span></li>`;

  function countUp(box, ms) {
    const els = [...box.querySelectorAll(".sc[data-from]")].filter((el) => +el.dataset.from !== +el.dataset.to);
    if (!els.length || reduced()) return () => {};
    els.forEach((el) => el.textContent = fmt(+el.dataset.from));
    const t0 = performance.now(); let raf = 0, dead = false;
    const step = (now) => {
      if (dead) return;
      const p = Math.min(1, (now - t0) / ms), e = 1 - Math.pow(1 - p, 3);
      els.forEach((el) => el.textContent = fmt(+el.dataset.from + (+el.dataset.to - +el.dataset.from) * e));
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => { dead = true; cancelAnimationFrame(raf); };
  }

  // Fin d'un blind test : classement cumulé, avec les points gagnés sur ce blind test.
  window.renderRound = function (box, lb, o = {}) {
    if (stopCurrent) stopCurrent();
    const rows = lb.slice(0, o.max || 15);
    box.innerHTML = `
      <div class="fin round">
        <h1 class="fin-title">🏁 Fin du blind test</h1>
        <div class="fin-sub">« ${esc(o.quizName || "")} »</div>
        ${chips(o.played, "Blind tests joués")}
        <ol class="lb fin-list ${o.cols ? "cols" : ""}">${rows.map((p) => restRow(p, o.mine, true)).join("")}</ol>
        ${o.hint ? `<p class="fin-hint">${o.hint}</p>` : ""}
      </div>`;
    stopCurrent = countUp(box, 2600);
    return stopCurrent;
  };

  // Clôture finale : les barres montent ensemble ; la 3e s'arrête la première, puis la 2e, puis la 1re.
  // Ensuite : annonce 3e, 2e, 1re, puis le reste du classement sous le podium.
  window.renderFinale = function (box, lb, o = {}) {
    if (stopCurrent) stopCurrent();
    const top = [lb[1], lb[0], lb[2]], pos = [1, 0, 2]; // colonnes : 2e, 1re, 3e
    const ratio = [1, 0.74, 0.52];
    const instant = o.instant || reduced();
    box.innerHTML = `
      <div class="fin">
        <h1 class="fin-title">🏆 Classement final</h1>
        ${chips(o.played, "Blind tests joués")}
        ${o.mineText ? `<p class="fin-mine">${o.mineText}</p>` : ""}
        <div class="fin-stage">${top.map((p, k) => `
          <div class="fin-col" data-k="${k}" ${p ? "" : "style=\"visibility:hidden\""}>
            <div class="fin-who"></div>
            <div class="fin-pts">0</div>
            <div class="fin-bar r${pos[k] + 1}" style="height:0"></div>
          </div>`).join("")}</div>
        <ol class="lb fin-rest ${o.cols ? "cols" : ""}">${lb.slice(3, 3 + (o.restMax || 30)).map((p) => restRow(p, o.mine, false)).join("")}</ol>
      </div>`;
    const cols = [...box.querySelectorAll(".fin-col")];
    const rest = box.querySelector(".fin-rest");
    const max = Math.max(1, ...top.map((p) => p?.score || 0));
    const timers = []; let raf = 0, dead = false;
    const later = (fn, ms) => timers.push(setTimeout(fn, ms));
    const setBar = (k, h) => { // h : 0..1 de la hauteur finale de la barre
      const p = top[k]; if (!p) return;
      cols[k].querySelector(".fin-bar").style.height = `calc(var(--fh) * ${(ratio[pos[k]] * h).toFixed(4)})`;
      cols[k].querySelector(".fin-pts").textContent = fmt(p.score * h);
    };
    const announce = (k) => {
      const p = top[k]; if (!p) return;
      const who = cols[k].querySelector(".fin-who");
      who.innerHTML = `${avatarTag(p.id, p.name)}<b>${["🥇", "🥈", "🥉"][pos[k]]} ${esc(p.name)}</b><small>${p.good} ✓</small>`;
      who.classList.add("in");
      cols[k].classList.add("shown", "s" + (pos[k] + 1));
    };
    const showAll = () => { top.forEach((_, k) => { setBar(k, 1); announce(k); }); rest.classList.add("in"); };
    if (instant) { showAll(); stopCurrent = () => {}; return stopCurrent; }

    const D = o.climbMs || 7500, t0 = performance.now();
    const step = (now) => {
      if (dead) return;
      const t = Math.min(1, (now - t0) / D);
      const u = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // départ et arrivée en douceur
      // Hauteur « commune » : chaque barre monte à la même vitesse et s'arrête à sa propre hauteur.
      top.forEach((p, k) => { if (p) setBar(k, Math.min(1, u / ratio[pos[k]])); });
      if (t < 1) raf = requestAnimationFrame(step);
      else {
        later(() => announce(2), 700);   // 3e place
        later(() => announce(0), 2300);  // 2e place
        later(() => announce(1), 4200);  // 1re place
        later(() => rest.classList.add("in"), 6200);
      }
    };
    raf = requestAnimationFrame(step);
    stopCurrent = () => { dead = true; cancelAnimationFrame(raf); timers.forEach(clearTimeout); };
    return stopCurrent;
  };
})();

(function () {
  try {
    var legacy = { dark: 'obsidian', slate: 'tokyo', light: 'alabaster', warm: 'rose' };
    var valid = { obsidian: 0, tokyo: 0, catppuccin: 0, alabaster: 1, rose: 1, sage: 1 };
    var t = localStorage.getItem('servicedeck-theme') || 'obsidian';
    if (legacy[t]) t = legacy[t];
    if (!(t in valid)) t = 'obsidian';
    document.documentElement.dataset.theme = t;
    document.documentElement.classList.toggle('dark', valid[t] === 0);
    var rawTypo = localStorage.getItem('servicedeck-typography');
    if (rawTypo) {
      var typo = JSON.parse(rawTypo);
      var sc = Number(typo && typo.uiScale);
      if (isFinite(sc) && sc >= 0.85 && sc <= 1.55) {
        document.documentElement.style.setProperty('--ui-font-scale', String(sc));
      }
      var lfs = Number(typo && typo.logFontSize);
      if (isFinite(lfs) && lfs >= 10.5 && lfs <= 22) {
        document.documentElement.style.setProperty('--log-font-size', lfs + 'px');
      }
      document.documentElement.dataset.crispText = typo && typo.crispText ? 'true' : 'false';
    }
    var motion = localStorage.getItem('servicedeck-motion');
    if (motion === 'reduced' || motion === 'fluid') {
      document.documentElement.dataset.motion = motion;
    } else if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      document.documentElement.dataset.motion = 'reduced';
    } else {
      document.documentElement.dataset.motion = 'fluid';
    }
    var seed = localStorage.getItem('servicedeck-accent-seed');
    if (seed && { indigo: 1, violet: 1, teal: 1, amber: 1, rose: 1 }[seed]) {
      document.documentElement.dataset.accentSeed = seed;
    }
  } catch (e) {}
})();

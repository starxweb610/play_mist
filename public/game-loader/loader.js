/*
 * The loading screen of every game played on the website. It runs in
 * playmist.html, a small page stored beside each build (utils/webLoader.js), so
 * the game keeps its own origin and saves, and a change here reaches every game
 * with a website deploy.
 *
 * The app has the same loader in playmist_app/public/game-loader. unity.js,
 * godot.js, loading.json and vendor/ are copies of the app's; keep them equal.
 *
 * window.PLAYMIST_BUILD is { engine: 'unity' | 'godot' | 'other', files: [path],
 * page: the build's index.html }.
 */
(function () {
  const ASSETS = new URL('.', document.currentScript.src).href;
  const build = window.PLAYMIST_BUILD;
  const names = build.files;
  // The build's own page, minus line comments: its engine settings are read from it.
  const page = build.page.replace(/^\s*\/\/.*$/gm, '');

  const style = document.createElement('style');
  style.textContent = `
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
      overscroll-behavior: none; touch-action: none; background: #0d0d0d;
    }
    #game-canvas-holder canvas { position: fixed; top: 0; left: 0; display: block; outline: none; touch-action: none; }
    #own-page { position: fixed; inset: 0; width: 100%; height: 100%; border: 0; display: block; }
    #custom-loader {
      position: fixed; inset: 0; display: flex; flex-direction: column;
      justify-content: center; align-items: center; z-index: 9999; transition: opacity 0.6s ease;
      background: radial-gradient(ellipse at center, #1a1a2e 0%, #0d0d1a 60%, #000000 100%);
    }
    #custom-loader.is-done { opacity: 0; pointer-events: none; }
    #custom-loader::before {
      content: ''; position: absolute; width: min(340px, 80vmin); height: min(340px, 80vmin);
      border-radius: 50%; border: 2px solid rgba(255, 255, 255, 0.06);
      box-shadow: 0 0 60px rgba(99, 102, 241, 0.25), inset 0 0 60px rgba(99, 102, 241, 0.1);
      animation: pulse-ring 2.4s ease-in-out infinite;
    }
    @keyframes pulse-ring { 0%, 100% { transform: scale(1); opacity: 0.6; } 50% { transform: scale(1.08); opacity: 1; } }
    #loader-logo {
      position: relative; width: min(300px, 70vmin); height: min(300px, 70vmin);
      filter: drop-shadow(0 0 24px rgba(99, 102, 241, 0.45));
    }
    #loader-text {
      position: relative; margin-top: 28px; padding: 0 1.5rem; color: rgba(255, 255, 255, 0.85);
      font: 400 1.05em 'Segoe UI', system-ui, -apple-system, sans-serif;
      letter-spacing: 0.18em; text-align: center; text-transform: uppercase;
      animation: fade-text 1.8s ease-in-out infinite alternate;
    }
    @keyframes fade-text { from { opacity: 0.45; } to { opacity: 1; } }
    #loader-text.is-error {
      max-width: 32rem; margin: 28px 1.5rem 0; padding: 1rem; border: 1px solid #9b3943;
      border-radius: 0.5rem; background: #5b3943; color: #e0e0e0; letter-spacing: 0.02em;
      line-height: 1.4; text-transform: none; white-space: pre-line; animation: none;
    }
    #loader-progress-track { position: absolute; inset: auto 0 0 0; height: 3px; background: rgba(255, 255, 255, 0.08); overflow: hidden; }
    #loader-progress-bar {
      width: 0; height: 100%; background: linear-gradient(90deg, #6366f1, #a855f7, #ec4899);
      background-size: 200% 100%; box-shadow: 0 0 12px rgba(99, 102, 241, 0.8);
      transition: width 0.4s ease; animation: shimmer 1.6s linear infinite;
    }
    @keyframes shimmer { 0% { background-position: -200% 0; } 100% { background-position: 200% 0; } }
  `;
  document.head.appendChild(style);

  document.body.insertAdjacentHTML('beforeend', `
    <div id="game-canvas-holder"><canvas tabindex="-1"></canvas></div>
    <div id="custom-loader">
      <div id="loader-logo"></div>
      <div id="loader-text">Loading your game&hellip;</div>
      <div id="loader-progress-track"><div id="loader-progress-bar"></div></div>
    </div>`);

  const el = (id) => document.getElementById(id);
  const overlay = el('custom-loader');
  const text = el('loader-text');
  const bar = el('loader-progress-bar');

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.onload = resolve;
      script.onerror = () => reject(new Error(`Could not load ${src}`));
      document.body.appendChild(script);
    });
  }

  // ── Progress ──────────────────────────────────────────────
  // The bar ramps by itself (fast, then slower towards 90 %) so it never looks
  // stuck; the engine's real progress takes over whenever it is ahead.
  let shown = 0;
  let ramped = 0;
  function show(percent) {
    if (percent <= shown) return;
    shown = percent;
    bar.style.width = `${percent}%`;
  }
  const ramp = setInterval(() => {
    ramped += (90 - ramped) * 0.04;
    show(ramped);
  }, 120);

  function done() {
    clearInterval(ramp);
    show(100);
    overlay.classList.add('is-done');
    setTimeout(() => {
      logo?.destroy();
      overlay.remove();
    }, 700);
  }

  function fail(error) {
    console.error(error);
    clearInterval(ramp);
    text.classList.add('is-error');
    text.textContent = (error && error.message) || String(error || 'An unknown error occurred.');
  }

  /**
   * Runs the build's own index.html in a frame under the loading screen. For
   * anything that isn't a Unity or Godot build, or that this loader can't start.
   */
  function useOwnPage(reason) {
    console.info(`Playmist loader: using the game's own page (${reason})`);
    el('game-canvas-holder').remove();
    const frame = document.createElement('iframe');
    frame.id = 'own-page';
    frame.allow = 'autoplay; fullscreen; gamepad; accelerometer; gyroscope; pointer-lock';
    frame.addEventListener('load', () => {
      done();
      frame.focus();
    });
    frame.src = 'index.html';
    document.body.prepend(frame);
  }

  // ── Animation ─────────────────────────────────────────────
  let logo = null;
  loadScript(`${ASSETS}vendor/lottie_light.min.js`).then(() => {
    if (!overlay.isConnected) return;
    logo = window.lottie.loadAnimation({
      container: el('loader-logo'), renderer: 'svg', loop: true, autoplay: true, path: `${ASSETS}loading.json`,
    });
  }).catch((error) => console.warn('Playmist loader: no animation', error));

  // ── Start ─────────────────────────────────────────────────
  window.PlaymistLoader = {
    canvas: document.querySelector('#game-canvas-holder canvas'),
    files: names,
    page,
    loadScript,
    useOwnPage,
    progress: (fraction) => show(Math.min(95, fraction * 95)),
    done,
    fail,
  };

  // A page that brings scripts of its own (an ad SDK, a custom bridge) needs them
  // to run, and only its own page knows how.
  const isKnownScript = (src) => {
    const name = src.split(/[?#]/)[0].split('/').pop();
    return name.startsWith('dotlottie-wc') || name.endsWith('.loader.js')
      || (build.engine === 'godot' && names.includes(name.replace(/\.js$/, '.pck')));
  };
  // Quoted values may hold spaces ("Build/Dunk Master.loader.js").
  const extra = [...page.matchAll(/<script\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)]
    .map((match) => match[1] || match[2] || match[3] || '').find((src) => src && !isKnownScript(src));

  if (build.engine !== 'unity' && build.engine !== 'godot') {
    useOwnPage('not a Unity or Godot build');
  } else if (/<meta\s[^>]*name\s*=\s*["']?playmist-loader["']?\s[^>]*content\s*=\s*["']?off\b/i.test(page)) {
    useOwnPage('it opts out');
  } else if (extra) {
    useOwnPage(`it loads ${extra}`);
  } else {
    // The page's own choice between stopping at a notch and drawing under it.
    if (/viewport-fit\s*=\s*cover/i.test(page)) {
      document.querySelector('meta[name=viewport]').content += ', viewport-fit=cover';
    }
    loadScript(`${ASSETS}${build.engine}.js`).catch(fail);
  }
})();

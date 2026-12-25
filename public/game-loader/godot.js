/* Starts a Godot web export, with the settings its own page was exported with. */
(function () {
  const { canvas, files, page, loadScript, useOwnPage, progress, done, fail } = window.PlaymistLoader;

  let config = null;
  try {
    config = JSON.parse(page.match(/\bGODOT_CONFIG\s*=\s*(\{.*\})\s*;/)[1]);
  } catch { /* not a page this loader knows */ }
  if (!config) return useOwnPage('no GODOT_CONFIG in it');
  const engineScript = `${config.executable}.js`;
  if (!files.includes(engineScript)) return useOwnPage(`no ${engineScript}`);

  canvas.id = 'canvas';
  config.canvas = canvas;
  // Only works around hosts that can't send isolation headers. The app does.
  delete config.serviceWorker;

  // Pages made with the Playmist export template size the canvas themselves;
  // the others leave it to the engine (canvasResizePolicy).
  if (/\bMIST_CONFIG\s*=/.test(page)) {
    config.canvasResizePolicy = 0;
    const hidpi = !/"hidpi"\s*:\s*false/.test(page);
    const fitCanvas = () => {
      const ratio = hidpi ? window.devicePixelRatio || 1 : 1;
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      canvas.width = Math.floor(window.innerWidth * ratio);
      canvas.height = Math.floor(window.innerHeight * ratio);
    };
    fitCanvas();
    window.addEventListener('resize', fitCanvas);
  }

  loadScript(encodeURIComponent(engineScript))
    .then(() => {
      const { Engine } = window;
      const missing = Engine.getMissingFeatures
        ? Engine.getMissingFeatures({ threads: /\bGODOT_THREADS_ENABLED\s*=\s*true/.test(page) })
        : [];
      if (missing.length) throw new Error(`This game needs features missing on this device:\n${missing.join('\n')}`);
      return new Engine(config).startGame({
        onProgress: (current, total) => {
          if (current > 0 && total > 0) progress(current / total);
        },
      });
    })
    .then(done)
    .catch(fail);
})();

/* Starts a Unity WebGL build: the files in Build/, whatever they are called. */
(function () {
  const { canvas, files, page, loadScript, useOwnPage, progress, done, fail } = window.PlaymistLoader;

  // Build/<name>.<kind>, possibly with a compression suffix. The names differ
  // when the build uses "Name Files As Hashes". If an upload left two sets
  // behind, the build's own page says which one is current.
  const buildFile = (kind) => {
    const pattern = new RegExp(`^Build/(.+\\.${kind.replace(/\./g, '\\.')})(\\.unityweb|\\.gz|\\.br)?$`);
    const found = files.map((file) => file.match(pattern)).filter(Boolean);
    const match = found.find(([, name]) => page.includes(name)) || found[0];
    return match && match[0].split('/').map(encodeURIComponent).join('/');
  };

  const urls = {
    loader: buildFile('loader.js'),
    data: buildFile('data'),
    framework: buildFile('framework.js'),
    code: buildFile('wasm'),
  };
  const missing = Object.keys(urls).find((kind) => !urls[kind]);
  if (missing) return useOwnPage(`no ${missing} file in Build/`);

  // Settings only the build's page knows, as `key: value` in its config object.
  const setting = (key) => {
    const match = page.match(new RegExp(`\\b${key}\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|true\\b|false\\b)`));
    if (!match) return undefined;
    const value = match[1];
    if (value[0] === "'") return value.slice(1, -1).replace(/\\(.)/g, '$1');
    try { return JSON.parse(value); } catch { return undefined; }
  };

  const config = {
    arguments: [],
    dataUrl: urls.data,
    frameworkUrl: urls.framework,
    codeUrl: urls.code,
    streamingAssetsUrl: 'StreamingAssets',
    companyName: setting('companyName') || 'DefaultCompany',
    productName: setting('productName') || 'Game',
    productVersion: setting('productVersion') || '1.0',
  };
  const symbols = buildFile('symbols.json');
  const worker = buildFile('worker.js');
  if (symbols) config.symbolsUrl = symbols;
  if (worker) config.workerUrl = worker;
  for (const key of ['matchWebGLToCanvasSize', 'autoSyncPersistentDataPath']) {
    const value = setting(key);
    if (value !== undefined) config[key] = value;
  }

  // Unity's own pages use this id, and browser plugins in games look it up.
  canvas.id = 'unity-canvas';
  canvas.style.width = '100%';
  canvas.style.height = '100%';

  // Games lay out their UI from the canvas size on the first frame, so it has to
  // be right before Unity starts. Once running, Unity follows the element itself.
  const fitCanvas = () => {
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * ratio));
  };
  fitCanvas();
  window.addEventListener('resize', fitCanvas);

  loadScript(urls.loader)
    .then(() => window.createUnityInstance(canvas, config, progress))
    .then((instance) => {
      window.unityInstance = instance;
      window.removeEventListener('resize', fitCanvas);
      done();
    })
    .catch(fail);
})();

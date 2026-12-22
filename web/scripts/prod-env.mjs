import fs from 'node:fs';
import path from 'node:path';

export const REQUIRED_PRODUCTION_ENV = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_APP_ID',
  'VITE_FIREBASE_APP_CHECK_KEY',
];

export function parseEnv(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const equals = line.indexOf('=');
    if (equals < 1) continue;
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    values[key] = value;
  }
  return values;
}

export function validateProductionEnv(values) {
  return REQUIRED_PRODUCTION_ENV.filter((key) => {
    const value = String(values[key] ?? '').trim();
    return !value || /YOUR_|CHANGEME|PLACEHOLDER/i.test(value);
  });
}

export function loadProductionEnv(cwd = process.cwd()) {
  const file = path.join(cwd, '.env.production');
  const fromFile = fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {};
  return { ...fromFile, ...process.env };
}

export function validateBuiltBundle(values, cwd = process.cwd()) {
  const assets = path.join(cwd, 'dist', 'assets');
  if (!fs.existsSync(assets)) return ['dist/assets'];
  const bundle = fs.readdirSync(assets)
    .filter((name) => name.endsWith('.js'))
    .map((name) => fs.readFileSync(path.join(assets, name), 'utf8'))
    .join('\n');
  return REQUIRED_PRODUCTION_ENV.filter((key) => !bundle.includes(String(values[key])));
}

export function validateReleaseAssets(cwd = process.cwd()) {
  const dist = path.join(cwd, 'dist');
  if (!fs.existsSync(dist)) return ['missing dist'];
  const fileNames = fs.readdirSync(dist, { recursive: true });
  const errors = [];
  if (fileNames.some((name) => name.endsWith('.map'))) errors.push('source map emitted');

  const testOrEmulatorMarker = /reset(?:InMemory|HistorySessions)ForTests|resetFirebaseAuthForTests|127\.0\.0\.1:(?:8080|9099)/;
  for (const name of fileNames.filter((name) => name.endsWith('.js'))) {
    const script = fs.readFileSync(path.join(dist, name), 'utf8');
    if (testOrEmulatorMarker.test(script)) errors.push('test or emulator marker in ' + name);
    if (/\/\/[#@]\s*sourceMappingURL=/.test(script)) errors.push('source map directive in ' + name);
  }

  const worker = path.join(dist, 'sw.js');
  const source = fs.existsSync(worker) ? fs.readFileSync(worker, 'utf8') : '';
  const urls = [...source.matchAll(/\burl:\s*"([^"]+)"/g)].map((match) => match[1]);
  const shellAsset = /^(?:index\.html|manifest\.webmanifest|favicon(?:-32\.png|\.ico)|icons\/(?:icon\.svg|(?:apple-touch-icon|icon-192|icon-512|icon-maskable-512)\.png)|assets\/[\w.-]+\.(?:js|css|woff2))$/;
  // Generated Workbox navigation falls back to the public HTML shell.
  const runtimeRoutes = source.replace(/\.registerRoute\(new \w+\.NavigationRoute\(\w+\.createHandlerBoundToURL\("index\.html"\)\)\)/g, '');
  if (!urls.includes('index.html') || !urls.every((url) => shellAsset.test(url)) || /\.registerRoute\(/.test(runtimeRoutes)) {
    errors.push('service worker routes differ from the static shell allowlist');
  }
  return errors;
}

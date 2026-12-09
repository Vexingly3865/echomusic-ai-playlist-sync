import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'plugin');
const manifest = JSON.parse(fs.readFileSync(path.join(SRC_DIR, 'manifest.json'), 'utf8'));

const appData = process.env.APPDATA;
if (!appData) {
  throw new Error('APPDATA environment variable is not set.');
}

const TARGET_DIR = path.join(appData, 'echo-music', 'plugins', manifest.id);
fs.mkdirSync(TARGET_DIR, { recursive: true });

for (const file of ['manifest.json', 'index.js', 'style.css']) {
  const src = path.join(SRC_DIR, file);
  const dst = path.join(TARGET_DIR, file);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing build output: ${src}. Run "npm run build" first.`);
  }
  fs.copyFileSync(src, dst);
}

console.log(`Deployed plugin "${manifest.id}" v${manifest.version} -> ${TARGET_DIR}`);

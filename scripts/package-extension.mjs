import { createPublicKey } from "node:crypto";
import { cp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("extension/manifest.json", root), "utf8"));
if (manifest.manifest_version !== 3) throw new Error("The browser extension must use Manifest V3.");
// Host approval mode is opt-in. Ordinary branded builds keep local approvals.
const approvalApp = process.env.BROWSER_APPROVAL_APP?.trim() || '';
if (approvalApp.length > 64 || /[\u0000-\u001f\u007f]/u.test(approvalApp)) throw new Error('Invalid BROWSER_APPROVAL_APP.');
const displayName = process.env.BROWSER_DISPLAY_NAME?.trim() || manifest.name;
if (displayName.length > 45 || /[\r\n\u0000-\u001f]/u.test(displayName)) throw new Error("BROWSER_DISPLAY_NAME must be a single line of at most 45 characters.");
const brandColor = process.env.BROWSER_BRAND_COLOR || '#b94b16';
if (!/^#[0-9a-f]{6}$/iu.test(brandColor)) throw new Error('BROWSER_BRAND_COLOR must be a six-digit hex color.');
const rawPort = process.env.BROWSER_DEFAULT_PORT?.trim();
let defaultPort = 43187;
if (rawPort) {
  if (!/^\d+$/u.test(rawPort)) throw new Error('BROWSER_DEFAULT_PORT must be an integer between 1024 and 65535.');
  defaultPort = Number(rawPort);
  if (!Number.isInteger(defaultPort) || defaultPort < 1024 || defaultPort > 65535) {
    throw new Error('BROWSER_DEFAULT_PORT must be an integer between 1024 and 65535.');
  }
}
const nativeHostName = process.env.BROWSER_NATIVE_HOST_NAME?.trim() || '';
if (nativeHostName && (nativeHostName.length > 255 || !/^[a-z0-9_]+(\.[a-z0-9_]+)*$/u.test(nativeHostName))) {
  throw new Error('BROWSER_NATIVE_HOST_NAME must use lowercase letters, digits, underscores, and dot separators.');
}
const packageTarget = process.env.BROWSER_PACKAGE_TARGET?.trim() || 'unpacked';
if (packageTarget !== 'unpacked' && packageTarget !== 'store') {
  throw new Error('BROWSER_PACKAGE_TARGET must be "unpacked" or "store".');
}
const manifestKey = process.env.BROWSER_MANIFEST_KEY?.trim() || '';
if (manifestKey) {
  if (packageTarget === 'store') {
    throw new Error('BROWSER_MANIFEST_KEY cannot be included in a store build.');
  }
  const normalizedKey = manifestKey.replace(/\s+/gu, '');
  const der = Buffer.from(normalizedKey, 'base64');
  if (!der.length || der.toString('base64') !== normalizedKey) {
    throw new Error('BROWSER_MANIFEST_KEY must be a base64-encoded DER SubjectPublicKeyInfo public key.');
  }
  try {
    createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    throw new Error('BROWSER_MANIFEST_KEY must be a valid DER SubjectPublicKeyInfo public key.');
  }
  manifest.key = normalizedKey;
} else if (packageTarget === 'store' && 'key' in manifest) {
  delete manifest.key;
}
const extensionVersion = process.env.BROWSER_EXTENSION_VERSION?.trim();
if (extensionVersion) {
  if (!/^\d{1,5}(?:\.\d{1,5}){0,3}$/u.test(extensionVersion) || extensionVersion.split('.').some(part => Number(part) > 65535)) {
    throw new Error('BROWSER_EXTENSION_VERSION must contain 1 to 4 dot-separated integers between 0 and 65535.');
  }
  manifest.version = extensionVersion;
}
manifest.name = displayName;
manifest.action.default_title = displayName;
manifest.description = `Connect your Chrome tabs to a local ${displayName} bridge.`;
if (nativeHostName) {
  const permissions = Array.isArray(manifest.permissions) ? [...manifest.permissions] : [];
  if (!permissions.includes('nativeMessaging')) permissions.push('nativeMessaging');
  manifest.permissions = permissions;
}
const defaultPrivacyUrl = 'https://github.com/dbalders/agent-browser-extension/blob/main/docs/privacy.md';
let privacyUrl;
try {
  privacyUrl = new URL(process.env.BROWSER_PRIVACY_URL ?? defaultPrivacyUrl);
  if (privacyUrl.protocol !== 'https:' || privacyUrl.username || privacyUrl.password) throw new Error();
} catch {
  throw new Error('BROWSER_PRIVACY_URL must be an absolute HTTPS URL without embedded credentials.');
}
const iconPath = process.env.BROWSER_ICON_PATH;
let icon;
if (iconPath) {
  icon = await readFile(iconPath);
  if (icon.length < 24 || icon.length > 1024 * 1024 || icon.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || icon.readUInt32BE(16) !== 128 || icon.readUInt32BE(20) !== 128) throw new Error('BROWSER_ICON_PATH must point to a 128×128 PNG under 1 MB.');
}
// Validate replacements before discarding the previous build; always rebuild from the source templates.
await rm(new URL("dist/extension/", root), { recursive: true, force: true });
await mkdir(new URL("dist/extension/", root), { recursive: true });
await cp(fileURLToPath(new URL("extension/", root)), fileURLToPath(new URL("dist/extension/", root)), { recursive: true });
for (const file of ['LICENSE', 'NOTICE']) await cp(new URL(file, root), new URL(`dist/extension/${file}`, root));
if (icon) {
  await rm(new URL('dist/extension/icons/', root), { recursive: true, force: true });
  await writeFile(new URL('dist/extension/brand-icon.png', root), icon);
  manifest.icons = { '128': 'brand-icon.png' };
  manifest.action.default_icon = { '128': 'brand-icon.png' };
}
await writeFile(new URL("dist/extension/manifest.json", root), `${JSON.stringify(manifest, null, 2)}\n`);
if (approvalApp) {
  await writeFile(new URL('dist/extension/task-ui.js', root), 'export function installTaskUi() { return () => {}; }\n');
}
const buildConfig = [
  `export const APPROVAL_APP = ${JSON.stringify(approvalApp)};`,
  `export const DISPLAY_NAME = ${JSON.stringify(displayName)};`,
  `export const DEFAULT_PORT = ${defaultPort};`,
  `export const BRAND_COLOR = ${JSON.stringify(brandColor)};`,
  `export const NATIVE_HOST_NAME = ${JSON.stringify(nativeHostName)};`,
  '',
].join('\n');
await writeFile(new URL('dist/extension/build-config.js', root), buildConfig);
const escapeHtml = value => value.replace(/[&<>"']/gu, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
for (const file of ['options.html', 'popup.html']) {
  const target = new URL(`dist/extension/${file}`, root);
  let html = (await readFile(target, 'utf8'))
    .replaceAll('<title>agent-browser-extension', `<title>${escapeHtml(displayName)}`)
    .replaceAll('<h1>agent-browser-extension</h1>', `<h1>${escapeHtml(displayName)}</h1>`)
    .replaceAll(defaultPrivacyUrl, escapeHtml(privacyUrl.href))
    .replaceAll('value="43187"', `value="${defaultPort}"`);
  if (approvalApp) {
    const local = /<!-- local-tasks:start -->[\s\S]*?<!-- local-tasks:end -->/u;
    if (!local.test(html)) throw new Error('Missing task template.');
    html = html.replace('Stop releases your tabs', () => 'Stop in ' + escapeHtml(approvalApp) + ' releases your tabs');
    html = html.replace(local, () => '<p class="hint">Manage tasks and website access in ' + escapeHtml(approvalApp) + '.</p>');
  }
  await writeFile(target, iconPath ? html.replace('src="icons/icon128.png"', 'src="brand-icon.png"') : html);
}
const stylesheet = new URL('dist/extension/ui.css', root);
await writeFile(stylesheet, (await readFile(stylesheet, 'utf8')).replaceAll('#b94b16', brandColor));
process.stdout.write("Extension packaged in dist/extension\n");

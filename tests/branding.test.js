import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const temporary = [];
const source = fileURLToPath(new URL('../', import.meta.url));
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'browser-branding-test-'));
  temporary.push(root);
  await cp(join(source, 'extension'), join(root, 'extension'), { recursive: true });
  await mkdir(join(root, 'scripts'));
  for (const file of ['scripts/package-extension.mjs', 'LICENSE', 'NOTICE']) await cp(join(source, file), join(root, file));
  return root;
}
function build(root, overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('BROWSER_')));
  return spawnSync(process.execPath, ['scripts/package-extension.mjs'], { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8' });
}
const read = (root, path) => readFile(join(root, 'dist/extension', path), 'utf8');

describe('white-label extension builds', () => {
  it('replaces visible branding, links, and icons without changing source templates; a default rebuild restores the upstream brand', async () => {
    const root = await fixture();
    const before = await readFile(join(root, 'extension/popup.html'), 'utf8');
    const icon = join(source, 'extension/icons/icon128.png');
    const result = build(root, {
      BROWSER_DISPLAY_NAME: 'Example & "Co" Browser', BROWSER_BRAND_COLOR: '#123456', BROWSER_ICON_PATH: icon,
      BROWSER_PRIVACY_URL: 'https://example.com/privacy?product=browser&language=en',
    });
    expect(result.status, result.stderr).toBe(0);
    const manifest = JSON.parse(await read(root, 'manifest.json'));
    expect(manifest.name).toBe('Example & "Co" Browser');
    expect(manifest.action.default_title).toBe(manifest.name);
    expect(manifest.description).toContain(manifest.name);
    expect(manifest.description).not.toContain('agent-browser-extension');
    expect(manifest.permissions).not.toContain('nativeMessaging');
    expect(manifest.key).toBeUndefined();
    expect(manifest.icons).toEqual({ 128: 'brand-icon.png' });
    expect(manifest.action.default_icon).toEqual(manifest.icons);
    expect(await readFile(join(root, 'dist/extension/brand-icon.png'))).toEqual(await readFile(icon));
    expect(await readdir(join(root, 'dist/extension'))).not.toContain('icons');
    for (const page of ['popup.html', 'options.html']) {
      const html = await read(root, page);
      expect(html).toContain('<h1>Example &amp; &quot;Co&quot; Browser</h1>');
      expect(html).toContain('<title>Example &amp; &quot;Co&quot; Browser');
      expect(html).toContain('src="brand-icon.png"');
      expect(html).not.toContain('icons/icon128.png');
      expect(html).toContain('href="https://example.com/privacy?product=browser&amp;language=en"');
      expect(html).not.toContain('github.com/dbalders');
    }
    expect(await read(root, 'ui.css')).toContain('#123456');
    expect(await read(root, 'build-config.js')).toContain('export const BRAND_COLOR = "#123456";');
    expect(await read(root, 'build-config.js')).toContain('export const DEFAULT_PORT = 43187;');
    expect(await read(root, 'build-config.js')).toContain('export const NATIVE_HOST_NAME = "";');
    for (const file of ['LICENSE', 'NOTICE']) expect(await read(root, file)).toBe(await readFile(join(source, file), 'utf8'));
    expect(await readFile(join(root, 'extension/popup.html'), 'utf8')).toBe(before);
    expect(build(root).status).toBe(0);
    expect(JSON.parse(await read(root, 'manifest.json')).name).toBe('agent-browser-extension');
    expect(await readdir(join(root, 'dist/extension'))).not.toContain('brand-icon.png');
    expect(await read(root, 'popup.html')).toContain('src="icons/icon128.png"');
    expect(await read(root, 'ui.css')).toContain('#b94b16');
  });

  it('configures default port, native messaging host, extension version, and unpacked manifest key, while blocking key in store builds', async () => {
    const root = await fixture();
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const spkiBase64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

    const unpacked = build(root, {
      BROWSER_DISPLAY_NAME: 'Companion Browser',
      BROWSER_DEFAULT_PORT: '43188',
      BROWSER_NATIVE_HOST_NAME: 'org.example.companion.browser',
      BROWSER_MANIFEST_KEY: spkiBase64,
      BROWSER_EXTENSION_VERSION: '0.2.1',
      BROWSER_PACKAGE_TARGET: 'unpacked',
    });
    expect(unpacked.status, unpacked.stderr).toBe(0);
    const unpackedManifest = JSON.parse(await read(root, 'manifest.json'));
    expect(unpackedManifest.version).toBe('0.2.1');
    expect(unpackedManifest.key).toBe(spkiBase64);
    expect(unpackedManifest.permissions).toContain('nativeMessaging');
    expect(await read(root, 'build-config.js')).toContain('export const DEFAULT_PORT = 43188;');
    expect(await read(root, 'build-config.js')).toContain('export const NATIVE_HOST_NAME = "org.example.companion.browser";');
    expect(await read(root, 'popup.html')).toContain('value="43188"');
    expect(await read(root, 'options.html')).toContain('value="43188"');

    const rejectedStore = build(root, {
      BROWSER_NATIVE_HOST_NAME: 'org.example.companion.browser',
      BROWSER_MANIFEST_KEY: spkiBase64,
      BROWSER_PACKAGE_TARGET: 'store',
    });
    expect(rejectedStore.status).not.toBe(0);
    expect(rejectedStore.stderr).toContain('BROWSER_MANIFEST_KEY');

    const validStore = build(root, {
      BROWSER_NATIVE_HOST_NAME: 'org.example.companion.browser',
      BROWSER_EXTENSION_VERSION: '0.2.1',
      BROWSER_PACKAGE_TARGET: 'store',
    });
    expect(validStore.status, validStore.stderr).toBe(0);
    const storeManifest = JSON.parse(await read(root, 'manifest.json'));
    expect(storeManifest.key).toBeUndefined();
    expect(storeManifest.permissions).toContain('nativeMessaging');
    expect(storeManifest.version).toBe('0.2.1');
  });

  it('keeps the default privacy link intact when only the name is changed', async () => {
    const root = await fixture();
    expect(build(root, { BROWSER_DISPLAY_NAME: 'Example Browser' }).status).toBe(0);
    expect(await read(root, 'popup.html')).toContain('href="https://github.com/dbalders/agent-browser-extension/blob/main/docs/privacy.md"');
  });

  it('rejects invalid replacements before removing the last successful build', async () => {
    const root = await fixture();
    expect(build(root).status).toBe(0);
    const before = await read(root, 'manifest.json');
    for (const overrides of [
      { BROWSER_DISPLAY_NAME: 'a'.repeat(46) },
      { BROWSER_BRAND_COLOR: 'red' },
      { BROWSER_PRIVACY_URL: 'javascript:alert(1)' },
      { BROWSER_PRIVACY_URL: ['https://', 'name', ':', 'pass', '@example.com/privacy'].join('') },
      { BROWSER_ICON_PATH: join(source, 'extension/icons/icon16.png') },
      { BROWSER_DEFAULT_PORT: '80' },
      { BROWSER_DEFAULT_PORT: 'abc' },
      { BROWSER_NATIVE_HOST_NAME: 'Org.Example.Invalid' },
      { BROWSER_MANIFEST_KEY: 'not-a-spki-key' },
      { BROWSER_EXTENSION_VERSION: '1.0.0-beta' },
      { BROWSER_PACKAGE_TARGET: 'unknown' },
    ]) {
      expect(build(root, overrides).status).not.toBe(0);
      expect(await read(root, 'manifest.json')).toBe(before);
    }
  });
});

it('packages a connection-only popup and options screen when the desktop owns approvals', async () => {
  const root = await fixture();
  const result = build(root, { BROWSER_APPROVAL_APP: 'Desktop & Co' });
  expect(result.status, result.stderr).toBe(0);
  for (const page of ['popup.html', 'options.html']) {
    const html = await read(root, page);
    expect(html).toContain('Manage tasks and website access in Desktop &amp; Co');
    expect(html).toContain('id="auto-connect"');
    expect(html).not.toMatch(/access-requests|allow-all-sites|Always allow|site-form|stop-all/);
  }
  expect(await read(root, 'task-ui.js')).not.toContain('access.grant');
  expect(build(root).status).toBe(0);
  expect(await read(root, 'popup.html')).toContain('access-requests');
});

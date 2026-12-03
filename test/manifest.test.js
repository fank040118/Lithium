import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (name) => JSON.parse(readFileSync(path.join(ROOT, name), 'utf8'));

// Baseline from 9a8d0cd (appendix B: no new permissions).
const HOSTS = [
  'https://www.google.com/*',
  'https://icon.horse/*',
  'https://*.googleusercontent.com/*',
  'https://api.open-meteo.com/*',
  'https://geocoding-api.open-meteo.com/*',
];

describe('manifests', () => {
  it('chrome manifest declares service_worker background.js and incognito spanning', () => {
    const m = load('manifest.json');
    expect(m.background).toEqual({ service_worker: 'background.js' });
    expect(m.incognito).toBe('spanning');
  });

  // E13 (probe results, Firefox): the manifest including incognito "spanning" was accepted.
  it('firefox manifest loads lock-params.js before background.js', () => {
    const m = load('manifest.firefox.json');
    expect(m.background).toEqual({ scripts: ['lock-params.js', 'background.js'] });
    expect(m.incognito).toBe('spanning');
  });

  it('permissions and host_permissions are unchanged', () => {
    const chrome = load('manifest.json');
    const firefox = load('manifest.firefox.json');
    expect(chrome.permissions).toEqual(['storage', 'unlimitedStorage', 'favicon']);
    expect(firefox.permissions).toEqual(['storage', 'unlimitedStorage']);
    expect(chrome.host_permissions).toEqual(HOSTS);
    expect(firefox.host_permissions).toEqual(HOSTS);
  });

  it('newtab.html loads lock-params.js before store-normalize.js', () => {
    const html = readFileSync(path.join(ROOT, 'newtab.html'), 'utf8');
    const srcs = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    expect(srcs.indexOf('lock-params.js')).toBeGreaterThan(srcs.indexOf('i18n.en.js'));
    expect(srcs.indexOf('lock-params.js')).toBeLessThan(srcs.indexOf('store-normalize.js'));
  });
});

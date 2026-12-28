import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const nginxConfig = await readFile(new URL('../nginx.conf', import.meta.url), 'utf8');
const viteConfig = await readFile(new URL('../vite.config.ts', import.meta.url), 'utf8');

test('production image builds the web workspace and serves its compiled output', () => {
  assert.match(dockerfile, /FROM node:20-alpine AS build/);
  assert.match(dockerfile, /npm ci --workspace @yaskapp\/web/);
  assert.match(dockerfile, /npm run build -w @yaskapp\/web/);
  assert.match(dockerfile, /COPY --from=build \/app\/apps\/web\/dist \/usr\/share\/nginx\/html/);
});

test('production image includes and builds the shared workspace before web', () => {
  assert.match(dockerfile, /COPY packages\/shared packages\/shared/);
  assert.match(dockerfile, /RUN npm run build -w @yaskapp\/shared/);
});

test('nginx falls back to the SPA entry point for deep links and disables immutable caching of index.html', () => {
  assert.match(nginxConfig, /try_files \$uri \$uri\/ \/index\.html;/);
  assert.match(nginxConfig, /location = \/index\.html \{[\s\S]*?add_header Cache-Control "no-cache";/);
});

test('index.html does not load third-party Google Fonts blocked by strict self CSP', () => {
  assert.doesNotMatch(indexHtml, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
});

test('Vite proxies the browser API paths used by the client', () => {
  for (const path of ['/auth', '/polls', '/users', '/profiles', '/search', '/media']) {
    assert.match(viteConfig, new RegExp(`'${path}':\\s*apiProxy`));
  }
});

test('Vite serves the SPA for page loads of routes that share an API prefix', () => {
  assert.match(viteConfig, /bypass:[\s\S]*?text\/html[\s\S]*?'\/index\.html'/);
});

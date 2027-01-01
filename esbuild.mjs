import * as esbuild from 'esbuild';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');
const tests = process.argv.includes('--tests');

const common = {
  bundle: true,
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** Extension host: Node, CommonJS, `vscode` provided by the editor. */
const extension = {
  ...common,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
};

/** Webview UI: browser bundle + extracted CSS. */
const webview = {
  ...common,
  entryPoints: { webview: 'src/webview/main.tsx' },
  outdir: 'dist',
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  // Escaped, each Chinese or Russian letter of the interface takes six bytes. The panel's page declares UTF-8.
  charset: 'utf8',
  loader: { '.svg': 'text', '.ttf': 'file' },
  assetNames: '[name]',
};

/** Unit tests for the core (no vscode dependency). */
const testBuild = () => ({
  ...common,
  entryPoints: readdirSync('src/test')
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => `src/test/${f}`),
  outdir: 'dist-test',
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  alias: { vscode: './src/test/vscode-mock.ts' },
  inject: ['src/test/temp.ts'],
});

function writeNotices(builds) {
  const packages = new Set();
  for (const { metafile } of builds) {
    // Inspect every emitted output, including CSS and font files, after tree shaking.
    for (const { inputs } of Object.values(metafile.outputs)) {
      for (const file of Object.keys(inputs)) {
        const root = file.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/);
        if (root) packages.add(root[0]);
      }
    }
  }

  const notices = [];
  for (const root of [...packages].sort()) {
    const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    // Some packages license their artwork and code separately (LICENSE and LICENSE-CODE).
    const files = readdirSync(root).filter(file => /^licen[cs]e(?:-[\w-]+)?(?:\.(?:md|txt))?$/i.test(file)).sort();
    if (!files.length) throw new Error('Missing LICENSE for ' + name);
    notices.push('=== ' + name + '@' + version + ' ===');
    for (const file of files) {
      const text = readFileSync(join(root, file), 'utf8');
      if (!text.trim()) throw new Error('Empty ' + file + ' for ' + name);
      notices.push('--- ' + file + ' ---\n' + text);
    }
  }
  writeFileSync('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n\n') + '\n');
}

const configs = tests ? [testBuild()] : [extension, webview];
// `npm test` runs every file in dist-test: drop the ones another branch built.
if (tests) rmSync('dist-test', { recursive: true, force: true });

if (watch) {
  for (const cfg of configs) await (await esbuild.context(cfg)).watch();
} else {
  const builds = await Promise.all(configs.map((cfg) => esbuild.build({ ...cfg, metafile: !tests })));
  if (!tests) writeNotices(builds);
}

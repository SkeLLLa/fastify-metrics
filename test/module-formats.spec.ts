import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { clientSelection } from './helper.js';

const root = path.resolve(__dirname, '..');
const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
let dir: string;

function node(...args: string[]): void {
  execFileSync(process.execPath, args, {
    cwd: dir,
    stdio: 'inherit',
  });
}

// Use plain Node in a separate package. Running the snippets with tsx would
// hide differences between native ESM imports and CommonJS require().
function run(file: string, source: string): void {
  fs.writeFileSync(path.join(dir, file), source);
  if (file.endsWith('ts')) {
    node(
      tsc,
      '--ignoreConfig',
      '--strict',
      '--types',
      'node',
      '--module',
      'NodeNext',
      '--target',
      'ES2022',
      file,
    );
  }
  node(file.replace(/ts$/, 'js'));
}

const check = `
  const assert = require('node:assert/strict');
  const fastify = require('fastify');
  const { FastifyMetrics } = require('fastify-metrics/dist/fastify-metrics');
  async function check(plugin) {
    const app = fastify();
    try {
      await app.register(plugin, {
        clearRegisterOnInit: true,
        endpoint: '/metrics',
        promClient: '${clientSelection}',
      });
      assert.ok(app.metrics instanceof FastifyMetrics);
      assert.equal(typeof app.metrics.client.register.metrics, 'function');
      app.get('/ping', async () => 'ok');
      await app.inject('/ping');
      const res = await app.inject('/metrics');
      assert.equal(res.statusCode, 200);
      assert.ok(res.payload.includes(
        'http_request_duration_seconds_count{method="GET",route="/ping",status_code="200"}'
      ));
    } finally {
      await app.close();
    }
  }
`;

void describe('package module formats', () => {
  before(() => {
    const temp = path.join(root, 'temp');
    fs.mkdirSync(temp, { recursive: true });
    dir = fs.mkdtempSync(path.join(temp, 'consumer-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"private":true}');
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.symlinkSync(
      root,
      path.join(dir, 'node_modules', 'fastify-metrics'),
      'junction',
    );
    node(tsc, '-p', path.join(root, 'tsconfig.build.json'));
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const ext of ['mts', 'cts']) {
    void it(`registers the typed plugin with NodeNext (.${ext})`, () => {
      const esm = ext === 'mts';
      run(
        `consumer.${ext}`,
        `
          import fastify from 'fastify';
          import plugin, { type IMetricsPluginRegisterOptions } from 'fastify-metrics';
          import type { IFastifyMetrics } from 'fastify-metrics/dist/types${esm ? '.js' : ''}';
          import assert from 'node:assert/strict';

          async function check() {
            const options: Partial<IMetricsPluginRegisterOptions> = {
              endpoint: '/metrics',
              promClient: '${clientSelection}',
            };
            const app = fastify();
            await app.register(plugin, options);
            const metrics: IFastifyMetrics = app.metrics;
            assert.equal(typeof metrics.client.register.metrics, 'function');
            assert.equal((await app.inject('/metrics')).statusCode, 200);
            await app.close();
            ${esm ? 'const old = fastify().register(plugin.default, { clearRegisterOnInit: true }); await old.ready(); await old.close();' : ''}
          }
          void check();
        `,
      );
    });
  }

  void it('supports native default imports and the .default workaround', () => {
    run(
      'esm.mjs',
      `import { createRequire } from 'node:module';
       import plugin from 'fastify-metrics';
       const require = createRequire(import.meta.url);
       ${check}
       assert.equal(typeof plugin, 'function');
       await check(plugin);
       await check(plugin.default);`,
    );
  });

  void it('preserves the CommonJS object and default function', () => {
    run(
      'require.cjs',
      `${check}
       const cjs = require('fastify-metrics');
       assert.equal(typeof cjs, 'object');
       assert.equal(typeof cjs.default, 'function');
       check(cjs).then(() => check(cjs.default));`,
    );
  });

  void it('shares the implementation with dynamic imports', () => {
    run(
      'dynamic.cjs',
      `${check}
       const cjs = require('fastify-metrics');
       const keys = Reflect.ownKeys(cjs.default);
       import('fastify-metrics').then(({ default: plugin }) => {
         assert.equal(typeof plugin, 'function');
         assert.equal(plugin.default, cjs.default);
         assert.deepEqual(Reflect.ownKeys(cjs.default), keys);
         return check(plugin);
       });`,
    );
  });

  void it('keeps package.json, directories and built subpaths usable', () => {
    run(
      'paths.cjs',
      `const assert = require('node:assert/strict');
       const root = require('fastify-metrics');
       assert.equal(require('fastify-metrics/package.json').name, 'fastify-metrics');
       for (const path of ['dist', 'dist/', 'dist/index', 'dist/index.js']) {
         assert.equal(require('fastify-metrics/' + path), root);
       }
       for (const name of ['types', 'fastify-metrics']) {
         const path = 'fastify-metrics/dist/' + name;
         assert.equal(require(path), require(path + '.js'));
         require.resolve(path + '.d.ts');
       }`,
    );
  });
});

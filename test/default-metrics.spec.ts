import type promClient from '@prometheus-io/client';
import { fastify } from 'fastify';
import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, describe, it } from 'node:test';

import fastifyPlugin from '../src/index';
import { clientPromise, withClient } from './helper';

let client: typeof promClient;

/** Helper: assert that at least one line matches a regex */
function assertLineMatches(lines: string[], regex: RegExp): void {
  assert.ok(
    lines.some((l) => regex.test(l)),
    `Expected some line to match ${String(regex)}`,
  );
}

/** Helper: assert that no line matches a regex */
function assertNoLineMatches(lines: string[], regex: RegExp): void {
  assert.ok(
    !lines.some((l) => regex.test(l)),
    `Expected no line to match ${String(regex)}`,
  );
}

void describe('default metrics', () => {
  before(async () => {
    client = await clientPromise;
  });

  afterEach(() => {
    client.register.clear();
  });

  void describe('{ }', () => {
    let app = fastify();

    beforeEach(async () => {
      app = fastify();
      await app.register(
        fastifyPlugin,
        withClient({
          endpoint: '/metrics',
          defaultMetrics: {
            enabled: true,
          },
          routeMetrics: {
            enabled: false,
          },
        }),
      );
      await app.ready();
    });

    afterEach(async () => {
      await app.close();
    });

    void it('expose metrics', async () => {
      const metrics = await app.inject({
        method: 'GET',
        url: '/metrics',
      });

      assert.strictEqual(typeof metrics.payload, 'string');

      const lines = metrics.payload.split('\n');

      assertLineMatches(lines, /process_cpu_user_seconds_total \d+/);
      assertLineMatches(lines, /process_cpu_system_seconds_total \d+/);
      assertLineMatches(lines, /process_start_time_seconds \d+/);
    });
  });

  void describe('{ enabled = true; register = new Registry() }', () => {
    let app = fastify();

    beforeEach(async () => {
      app = fastify();

      await app.register(
        fastifyPlugin,
        withClient({
          endpoint: '/metrics',
          defaultMetrics: {
            enabled: true,
            register: new client.Registry(),
          },
          routeMetrics: {
            enabled: false,
          },
        }),
      );
      await app.ready();
    });

    afterEach(async () => {
      await app.close();
    });

    void it('metrics exposed', async () => {
      const metrics = await app.inject({
        method: 'GET',
        url: '/metrics',
      });

      assert.strictEqual(typeof metrics.payload, 'string');

      const lines = metrics.payload.split('\n');

      assertLineMatches(lines, /process_cpu_user_seconds_total \d+/);
      assertLineMatches(lines, /process_cpu_system_seconds_total \d+/);
      assertLineMatches(lines, /process_start_time_seconds \d+/);
    });
  });

  void it('releases the merged registry after each scrape', async (t) => {
    const register = new client.Registry();
    const app = fastify();
    await app.register(
      fastifyPlugin,
      withClient({
        defaultMetrics: {
          enabled: true,
          register,
          eventLoopMonitoringWindow: 30_000,
        },
        routeMetrics: { enabled: false },
      }),
    );
    await app.ready();

    const merge = t.mock.method(client.Registry, 'merge');
    try {
      for (let i = 0; i < 2; i++) {
        const { payload } = await app.inject({
          method: 'GET',
          url: '/metrics',
        });
        assertLineMatches(
          payload.split('\n'),
          /nodejs_eventloop_lag_seconds \d+/,
        );
      }
      assert.strictEqual(merge.mock.callCount(), 2);
      for (const { result } of merge.mock.calls) {
        assert.strictEqual(result?.getMetricsAsArray().length, 0);
      }
      assert.ok(register.getMetricsAsArray().length > 0);
    } finally {
      register.clear();
      await app.close();
    }
  });

  void describe('{ enabled = true; endpoint = null }', () => {
    let app = fastify();

    beforeEach(async () => {
      app = fastify();

      await app.register(
        fastifyPlugin,
        withClient({
          endpoint: null,
          defaultMetrics: {
            enabled: true,
          },
          routeMetrics: {
            enabled: true,
          },
        }),
      );
      await app.ready();
    });

    afterEach(async () => {
      await app.close();
    });

    void it('metrics not exposed via route', async () => {
      const result = await app.inject({
        method: 'GET',
        url: '/metrics',
      });

      assert.deepStrictEqual(JSON.parse(result.body), {
        message: 'Route GET:/metrics not found',
        error: 'Not Found',
        statusCode: 404,
      });

      const data = await app.metrics.client.register.metrics();

      const lines = data.split('\n');

      assertLineMatches(lines, /process_cpu_user_seconds_total \d+/);
      assertLineMatches(lines, /process_cpu_system_seconds_total \d+/);
      assertLineMatches(lines, /process_start_time_seconds \d+/);
    });
  });

  void describe('{ enabled = false }', () => {
    let app = fastify();

    beforeEach(async () => {
      app = fastify();

      await app.register(
        fastifyPlugin,
        withClient({
          endpoint: '/metrics',
          defaultMetrics: {
            enabled: false,
          },
          routeMetrics: {
            enabled: false,
          },
        }),
      );
      await app.ready();
    });

    afterEach(async () => {
      await app.close();
    });

    void it('metrics not exposed', async () => {
      const metrics = await app.inject({
        method: 'GET',
        url: '/metrics',
      });

      assert.strictEqual(typeof metrics.payload, 'string');

      const lines = metrics.payload.split('\n');

      assertNoLineMatches(lines, /process_cpu_user_seconds_total \d+/);
      assertNoLineMatches(lines, /process_cpu_system_seconds_total \d+/);
      assertNoLineMatches(lines, /process_start_time_seconds \d+/);
    });
  });
});

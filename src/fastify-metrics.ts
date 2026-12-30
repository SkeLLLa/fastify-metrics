import type promClient from '@prometheus-io/client';
import type {
  Histogram,
  LabelValues,
  Registry,
  Summary,
} from '@prometheus-io/client';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteOptions,
} from 'fastify';

import type { IFastifyMetrics, IMetricsPluginOptions } from './types';

/**
 * Plugin constructor
 *
 * @public
 */
interface IConstructiorDeps {
  /** Prometheus client */
  client: typeof promClient;
  /** Fastify instance */
  fastify: FastifyInstance;
  /** Metric plugin options */
  options: Partial<IMetricsPluginOptions>;
}

interface IReqMetrics<T extends string> {
  hist?: (labels?: LabelValues<T>) => number;
  sum?: (labels?: LabelValues<T>) => void;
  /** Set in `elapsedTime` mode: which instruments to observe on response. */
  elapsed?: { hist: boolean; sum: boolean };
}

interface IRouteMetrics {
  routeHist: Histogram<string>;
  routeSum: Summary<string>;
  labelNames: { method: string; status: string; route: string };
}

const STATUS_GROUPS = ['', '1xx', '2xx', '3xx', '4xx', '5xx'] as const;

const DEFAULT_TIMING = 'elapsedTime';
const OVERFLOW_LABEL = '__overflow__';

export const DEFAULT_OPTIONS: IMetricsPluginOptions = {
  name: 'metrics',
  endpoint: '/metrics',
  clearRegisterOnInit: false,
  routeMetrics: {
    enabled: true,
  },
  defaultMetrics: {
    enabled: true,
  },
  promClient: null,
};

/**
 * Fastify metrics handler class
 *
 * @public
 */
export class FastifyMetrics implements IFastifyMetrics {
  private readonly metricStorage = new WeakMap<
    FastifyRequest,
    IReqMetrics<string>
  >();
  private readonly routesWhitelist = new Map<string, Set<string>>();
  private readonly methodBlacklist = new Set<string>();
  private readonly routeBlacklistMatchers: readonly (string | RegExp)[];

  private routeMetrics?: IRouteMetrics;
  private readonly options: IMetricsPluginOptions;
  private readonly routeFallback: string;
  private readonly getRouteLabel: (request: FastifyRequest) => string;

  private readonly registeredRoutesOnly: boolean;
  private readonly groupStatusCodes: boolean;
  private readonly timing: 'timers' | 'elapsedTime';
  private readonly maxSeries: number | undefined;
  private readonly admittedSeries = new Set<string>();
  private overflowWarned = false;
  private readonly hasCustomLabels: boolean;
  private readonly customLabelEntries: readonly [
    string,
    string | ((request: FastifyRequest, reply: FastifyReply) => string),
  ][];

  private createTimers: (request: FastifyRequest) => void;

  /** Prometheus client instance. */
  public readonly client: typeof promClient;

  /** Creates metrics collector instance */
  constructor(private readonly deps: IConstructiorDeps) {
    this.client = this.deps.client;
    // Explicit `undefined` values must not shadow the defaults.
    const providedOptions = Object.fromEntries(
      Object.entries(deps.options).filter(([, value]) => value !== undefined),
    ) as Partial<IMetricsPluginOptions>;
    this.options = {
      ...DEFAULT_OPTIONS,
      ...providedOptions,
    };
    this.routeFallback =
      this.options.routeMetrics.invalidRouteGroup ?? '__unknown__';

    this.registeredRoutesOnly =
      this.options.routeMetrics.registeredRoutesOnly !== false;
    this.groupStatusCodes = this.options.routeMetrics.groupStatusCodes === true;
    this.timing = this.options.routeMetrics.timing ?? DEFAULT_TIMING;

    const maxSeries = this.options.routeMetrics.maxSeries;
    if (
      maxSeries !== undefined &&
      !(Number.isInteger(maxSeries) && maxSeries > 0)
    ) {
      throw new Error(
        'fastify-metrics: routeMetrics.maxSeries must be a positive integer',
      );
    }
    this.maxSeries = maxSeries;

    const customLabels = this.options.routeMetrics.customLabels;
    this.customLabelEntries = customLabels ? Object.entries(customLabels) : [];
    this.hasCustomLabels = this.customLabelEntries.length > 0;

    // Setup route label getter
    const defaultGetRouteLabel = (request: FastifyRequest): string =>
      request.routeOptions.config.statsId ??
      request.routeOptions.url ??
      this.routeFallback;
    this.getRouteLabel =
      this.options.routeMetrics.overrides?.labels?.getRouteLabel ??
      defaultGetRouteLabel;

    this.createTimers = () => {};

    // Copy stateful (global/sticky) patterns so the user's RegExp objects are
    // never mutated and matching stays deterministic across requests.
    this.routeBlacklistMatchers = (
      this.options.routeMetrics.routeBlacklist ?? []
    ).map((pattern) =>
      typeof pattern !== 'string' && (pattern.global || pattern.sticky)
        ? new RegExp(pattern.source, pattern.flags)
        : pattern,
    );

    this.setMethodBlacklist();
    this.setRouteWhitelist();

    if (this.options.defaultMetrics.enabled) {
      this.collectDefaultMetrics();
    }

    if (!(this.options.routeMetrics.enabled === false)) {
      this.routeMetrics = this.registerRouteMetrics();
      this.buildTimerStrategy();
      this.collectRouteMetrics();
    }

    this.exposeMetrics();
  }

  /** Populates methods blacklist to exclude them from metrics collection */
  private setMethodBlacklist(): void {
    if (this.options.routeMetrics.enabled === false) {
      return;
    }

    (
      this.options.routeMetrics.methodBlacklist ?? [
        'HEAD',
        'OPTIONS',
        'TRACE',
        'CONNECT',
      ]
    )
      .map((v) => v.toUpperCase())
      .forEach((v) => this.methodBlacklist.add(v));
  }

  /** Populates routes whitelist */
  private setRouteWhitelist(): void {
    if (
      this.options.routeMetrics.enabled === false ||
      this.options.routeMetrics.registeredRoutesOnly === false
    ) {
      return;
    }

    this.deps.fastify.addHook('onRoute', (routeOptions) => {
      if (this.isRouteBlacklisted(routeOptions.url)) {
        return;
      }

      [routeOptions.method].flat().forEach((method) => {
        if (!this.methodBlacklist.has(method)) {
          let urlSet = this.routesWhitelist.get(method);
          if (!urlSet) {
            urlSet = new Set<string>();
            this.routesWhitelist.set(method, urlSet);
          }
          urlSet.add(routeOptions.url);
        }
      });
    });
  }

  /**
   * Get default metrics registry
   *
   * @returns Default metrics registry
   */
  private getCustomDefaultMetricsRegistries(): Registry[] {
    const { defaultMetrics } = this.options;

    return !defaultMetrics.enabled ||
      defaultMetrics.register === undefined ||
      defaultMetrics.register === this.deps.client.register
      ? []
      : [defaultMetrics.register];
  }

  /**
   * Get route metrics registry
   *
   * @returns Route metrics registry
   */
  private getCustomRouteMetricsRegistries(): Registry[] {
    const { routeMetrics } = this.options;
    if (routeMetrics.enabled === false) {
      return [];
    }
    return [
      ...((routeMetrics.overrides?.histogram?.registers ?? []) as Registry[]),
      ...((routeMetrics.overrides?.summary?.registers ?? []) as Registry[]),
    ];
  }

  /** Register route to expose metrics */
  private exposeMetrics(): void {
    const globalRegistry = this.deps.client.register;
    const defaultRegistries = this.getCustomDefaultMetricsRegistries();
    const routeRegistries = this.getCustomRouteMetricsRegistries();

    const regisitriesToMerge = Array.from(
      new Set([globalRegistry, ...defaultRegistries, ...routeRegistries]),
    );

    const routeHandler = async (
      _: FastifyRequest,
      reply: FastifyReply,
    ): Promise<FastifyReply> => {
      const [singleRegistry] = regisitriesToMerge;
      if (regisitriesToMerge.length === 1 && singleRegistry) {
        const data = await singleRegistry.metrics();
        return reply.type(singleRegistry.contentType).send(data);
      }
      // WARN: Looses default labels
      const merged = this.deps.client.Registry.merge(regisitriesToMerge);

      try {
        const data = await merged.metrics();
        return reply.type(merged.contentType).send(data);
      } finally {
        // @platformatic/prom-client 2.x keeps event loop monitoring running
        // until its metrics are removed from every registry, merged included.
        merged.clear();
      }
    };
    let routeOptions: RouteOptions;
    const { endpoint } = this.options;
    if (endpoint === null) {
      return;
    }
    if (typeof endpoint === 'string') {
      routeOptions = {
        url: endpoint,
        method: 'GET',
        logLevel:
          this.options.endpointLogLevel ?? this.options.logLevel ?? 'fatal',
        exposeHeadRoute: false,
        handler: routeHandler,
      };
    } else {
      // endpoint is of type RouteOptions; copy it so the input is not mutated.
      // The method and handler are always enforced.
      routeOptions = { ...endpoint, method: 'GET', handler: routeHandler };
    }
    // Add route
    this.deps.fastify.route(routeOptions);
  }

  /** Collect default prometheus client metrics */
  private collectDefaultMetrics(): void {
    this.deps.client.collectDefaultMetrics({
      ...this.options.defaultMetrics,
    });
  }

  private registerRouteMetrics(): IRouteMetrics {
    const labelNames = {
      method: this.options.routeMetrics.overrides?.labels?.method ?? 'method',
      status:
        this.options.routeMetrics.overrides?.labels?.status ?? 'status_code',
      route: this.options.routeMetrics.overrides?.labels?.route ?? 'route',
    };

    const customLabelNames: string[] = Object.keys(
      this.options.routeMetrics.customLabels ?? {},
    );

    const routeHist = new this.deps.client.Histogram({
      ...this.options.routeMetrics.overrides?.histogram,
      name:
        this.options.routeMetrics.overrides?.histogram?.name ??
        'http_request_duration_seconds',
      help:
        this.options.routeMetrics.overrides?.histogram?.help ??
        'request duration in seconds',
      labelNames: [
        labelNames.method,
        labelNames.route,
        labelNames.status,
        ...customLabelNames,
      ] as const,
    });
    const routeSum = new this.deps.client.Summary({
      ...this.options.routeMetrics.overrides?.summary,
      name:
        this.options.routeMetrics.overrides?.summary?.name ??
        'http_request_summary_seconds',
      help:
        this.options.routeMetrics.overrides?.summary?.help ??
        'request duration in seconds summary',
      labelNames: [
        labelNames.method,
        labelNames.route,
        labelNames.status,
        ...customLabelNames,
      ] as const,
    });

    return { routeHist, routeSum, labelNames };
  }

  /**
   * Build a pre-computed timer strategy function based on enabled configuration.
   */
  private buildTimerStrategy(): void {
    const routeMetrics = this.routeMetrics!;
    const enabled = this.options.routeMetrics.enabled;

    if (this.timing === 'elapsedTime') {
      // No per-request timers: the duration is read from the reply on response
      // and observed on the current instruments.
      const elapsed = {
        hist: !(enabled instanceof Object) || enabled.histogram !== false,
        sum: !(enabled instanceof Object) || enabled.summary !== false,
      };
      this.createTimers = (request) => {
        this.metricStorage.set(request, { elapsed });
      };
      return;
    }

    if (enabled instanceof Object) {
      const useHist = enabled.histogram !== false;
      const useSum = enabled.summary !== false;

      if (useHist && useSum) {
        this.createTimers = (request) => {
          this.metricStorage.set(request, {
            hist: routeMetrics.routeHist.startTimer(),
            sum: routeMetrics.routeSum.startTimer(),
          });
        };
      } else if (useHist) {
        this.createTimers = (request) => {
          this.metricStorage.set(request, {
            hist: routeMetrics.routeHist.startTimer(),
          });
        };
      } else if (useSum) {
        this.createTimers = (request) => {
          this.metricStorage.set(request, {
            sum: routeMetrics.routeSum.startTimer(),
          });
        };
      } else {
        this.createTimers = (request) => {
          this.metricStorage.set(request, {});
        };
      }
    } else {
      this.createTimers = (request) => {
        this.metricStorage.set(request, {
          hist: routeMetrics.routeHist.startTimer(),
          sum: routeMetrics.routeSum.startTimer(),
        });
      };
    }
  }

  /** Check if route is in whitelist */
  private isRouteWhitelisted(method: string, url: string): boolean {
    return this.routesWhitelist.get(method)?.has(url) ?? false;
  }

  /** Check if route is in blacklist */
  private isRouteBlacklisted(url: string): boolean {
    return this.routeBlacklistMatchers.some((pattern) => {
      if (typeof pattern === 'string') {
        return pattern === url;
      }
      // Global/sticky entries are private copies that keep state between
      // calls; reset it so the result depends only on the URL. Other entries
      // are the caller's objects and are left untouched.
      if (pattern.global || pattern.sticky) {
        pattern.lastIndex = 0;
      }
      return pattern.test(url);
    });
  }

  /** Collect per-route metrics */
  private collectRouteMetrics(): void {
    if (this.routeMetrics === undefined) {
      return;
    }

    // Cache label name keys in closure scope
    const methodKey = this.routeMetrics.labelNames.method;
    const routeKey = this.routeMetrics.labelNames.route;
    const statusKey = this.routeMetrics.labelNames.status;
    // Fixed label order used to build admission keys
    const labelOrder = [
      ...new Set([
        methodKey,
        routeKey,
        statusKey,
        ...this.customLabelEntries.map(([name]) => name),
      ]),
    ];

    this.deps.fastify
      .addHook('onRequest', (request, _, done) => {
        if (
          request.routeOptions.config.disableMetrics === true ||
          !request.raw.url
        ) {
          done();
          return;
        }

        if (!this.registeredRoutesOnly) {
          if (
            !this.methodBlacklist.has(request.method) &&
            !this.isRouteBlacklisted(request.routeOptions.url ?? request.url)
          ) {
            this.createTimers(request);
          }

          done();
          return;
        }

        if (
          this.isRouteWhitelisted(
            request.method,
            request.routeOptions.url ?? request.url,
          )
        ) {
          this.createTimers(request);
        }

        done();
      })
      .addHook('onResponse', (request, reply, done) => {
        const metrics = this.metricStorage.get(request);
        if (!metrics) {
          done();
          return;
        }

        try {
          // Status codes outside 100-599 have no group; keep the raw value.
          const statusCode = this.groupStatusCodes
            ? STATUS_GROUPS[Math.floor(reply.statusCode / 100)] ||
              reply.statusCode
            : reply.statusCode;
          const route = this.getRouteLabel(request);
          const method = request.method;

          const labels: Record<string, string | number> = {
            [methodKey]: method,
            [routeKey]: route,
            [statusKey]: statusCode,
          };

          if (this.hasCustomLabels) {
            for (const [labelName, labelValue] of this.customLabelEntries) {
              labels[labelName] =
                typeof labelValue === 'function'
                  ? labelValue(request, reply)
                  : labelValue;
            }
          }

          let effectiveLabels = labels;
          let admissionKey: string | undefined;
          if (this.maxSeries !== undefined) {
            // Key from the final label values; JSON keeps value boundaries
            const key = JSON.stringify(
              labelOrder.map((name) => String(labels[name])),
            );
            if (!this.admittedSeries.has(key)) {
              if (this.admittedSeries.size >= this.maxSeries) {
                // Method and status are bounded and taken from the request
                // itself, so custom labels reusing those names can't leak
                effectiveLabels = {};
                for (const name of labelOrder) {
                  effectiveLabels[name] = OVERFLOW_LABEL;
                }
                effectiveLabels[methodKey] = method;
                effectiveLabels[statusKey] = statusCode;
                this.warnSeriesLimit();
              } else {
                admissionKey = key;
              }
            }
          }

          // A slot is used as soon as an instrument has recorded the tuple, so
          // a later failure can't leave recorded series uncounted
          this.observe(metrics, reply, effectiveLabels, () => {
            if (admissionKey !== undefined) {
              this.admittedSeries.add(admissionKey);
            }
          });
        } catch (error) {
          this.reportError(error, request, reply);
        }

        done();
      });
  }

  /**
   * Records a response duration for the given labels. `onRecorded` is called
   * after each instrument that has recorded successfully.
   */
  private observe(
    metrics: IReqMetrics<string>,
    reply: FastifyReply,
    labels: Record<string, string | number>,
    onRecorded: () => void,
  ): void {
    if (metrics.elapsed) {
      const seconds = reply.elapsedTime / 1000;
      if (metrics.elapsed.hist) {
        this.routeMetrics?.routeHist.observe(labels, seconds);
        onRecorded();
      }
      if (metrics.elapsed.sum) {
        this.routeMetrics?.routeSum.observe(labels, seconds);
        onRecorded();
      }
    }
    if (metrics.hist) {
      metrics.hist(labels);
      onRecorded();
    }
    if (metrics.sum) {
      metrics.sum(labels);
      onRecorded();
    }
  }

  /** Logs once that the label tuple limit has been reached. */
  private warnSeriesLimit(): void {
    if (this.overflowWarned) {
      return;
    }
    this.overflowWarned = true;
    this.deps.fastify.log.warn(
      `fastify-metrics: routeMetrics.maxSeries (${String(this.maxSeries)}) reached; further label combinations are recorded as '${OVERFLOW_LABEL}'`,
    );
  }

  /**
   * Reports a metric recording failure without affecting the response. Errors
   * thrown (or rejected) by the error handler itself are ignored.
   */
  private reportError(
    error: unknown,
    request: FastifyRequest,
    reply: FastifyReply,
  ): void {
    try {
      const onError = this.options.routeMetrics.onError;
      if (onError) {
        const result: unknown = onError(error, request, reply);
        if (
          typeof (result as PromiseLike<unknown> | undefined)?.then ===
          'function'
        ) {
          (result as PromiseLike<unknown>).then(undefined, () => {});
        }
        return;
      }
      request.log.error(
        { err: error },
        'fastify-metrics: failed to record route metrics',
      );
    } catch {
      // The error handler must never break the response lifecycle.
    }
  }

  /**
   * Initialize metrics in registries. Useful if you call `registry.clear()` to
   * register metrics in regisitries once again.
   *
   * In the default `'elapsedTime'` mode, requests already in flight during
   * re-initialization record to the current instruments; in `'timers'` mode
   * they record to the previous instruments. Samples collected before
   * re-initialization are not preserved.
   */
  public initMetricsInRegistry(): void {
    if (this.options.defaultMetrics.enabled) {
      this.collectDefaultMetrics();
    }
    if (!(this.options.routeMetrics.enabled === false)) {
      this.routeMetrics = this.registerRouteMetrics();
      this.buildTimerStrategy();
      this.admittedSeries.clear();
    }
  }
}

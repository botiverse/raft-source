import type { EventLoopDelaySample } from "./eventLoopDelay";

/**
 * CloudWatch Embedded Metric Format (EMF) emitter for ECS event-loop
 * utilization autoscaling (#proj-deploy:#103).
 *
 * Why EMF over stdout:
 * - Every `server` container already ships stdout via the `awslogs` log driver
 *   to CloudWatch Logs, which extracts EMF JSON lines into CloudWatch Metrics
 *   automatically with zero `cloudwatch:PutMetricData` IAM permissions and zero
 *   external metric-gateway dependencies.
 * - `Dimensions` lists ONLY `[["ClusterName", "ServiceName"]]` (never task ID):
 *   every task in the ECS service publishes into the single CloudWatch metric
 *   stream `(Namespace="Raft/Server", MetricName="EventLoopUtilizationPercent",
 *   ClusterName, ServiceName)`. With `Statistic="Average"`, CloudWatch averages
 *   all task samples arriving in each 1-minute evaluation period across the
 *   entire running fleet (1 custom metric per environment, ~$0.30/mo).
 * - Samples taken while an on-demand V8 CPU profile is active (`profiling === true`)
 *   are excluded so profiler overhead (~95-100% ELU) cannot trigger false
 *   scale-out. If an entire 30s window is covered by profiling, no datapoint is
 *   emitted for that task; Application Auto Scaling Target Tracking uses
 *   CloudWatch `TreatMissingData="missing"` (never synthesizing 0% low-load
 *   points during deploys or log delays), and the policy runs with
 *   `disable_scale_in = true`.
 */

export const DEFAULT_EMF_AUTOSCALING_METRICS_ENABLED = false;
export const EMF_AUTOSCALING_NAMESPACE = "Raft/Server";
export const EMF_EVENT_LOOP_UTILIZATION_METRIC = "EventLoopUtilizationPercent";
export const DEFAULT_EMF_EMIT_EVERY_SAMPLES = 3; // 3 x 10s = 30s (2 datapoints/task/min)

const SAFE_ECS_DIMENSION_RE = /^[A-Za-z0-9_-]{1,255}$/;
const METADATA_FETCH_TIMEOUT_MS = 1_000;
const METADATA_MAX_ATTEMPTS = 3;
const METADATA_RETRY_DELAY_MS = 300;

export interface EmfAutoscalingDimensions {
  readonly clusterName: string;
  readonly serviceName: string;
}

export interface EmfAutoscalingPayload {
  readonly _aws: {
    readonly Timestamp: number;
    readonly CloudWatchMetrics: readonly [
      {
        readonly Namespace: typeof EMF_AUTOSCALING_NAMESPACE;
        readonly Dimensions: readonly [readonly ["ClusterName", "ServiceName"]];
        readonly Metrics: readonly [
          {
            readonly Name: typeof EMF_EVENT_LOOP_UTILIZATION_METRIC;
            readonly Unit: "Percent";
          },
        ];
      },
    ];
  };
  readonly ClusterName: string;
  readonly ServiceName: string;
  readonly EventLoopUtilizationPercent: number;
}

export interface EmfAutoscalingObserver {
  observe(sample: Pick<EventLoopDelaySample, "utilization">, profiling: boolean): void;
}

type EcsTaskMetadataBody = {
  Cluster?: unknown;
  ServiceName?: unknown;
  Family?: unknown;
};

export interface ResolveEmfDimensionsOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

export function parseEmfAutoscalingMetricsEnabled(raw: string | undefined): boolean {
  if (typeof raw !== "string") return DEFAULT_EMF_AUTOSCALING_METRICS_ENABLED;
  return raw.trim().toLowerCase() === "true";
}

export function parseEcsClusterName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = trimmed.includes("/")
    ? (trimmed.split("/").pop() ?? "").trim()
    : trimmed;
  return SAFE_ECS_DIMENSION_RE.test(candidate) ? candidate : null;
}

export function parseEcsServiceName(rawServiceName: unknown, rawFamily?: unknown): string | null {
  if (typeof rawServiceName === "string") {
    const trimmed = rawServiceName.trim();
    const candidate = trimmed.includes("/")
      ? (trimmed.split("/").pop() ?? "").trim()
      : trimmed;
    if (SAFE_ECS_DIMENSION_RE.test(candidate)) return candidate;
  }
  if (typeof rawFamily === "string") {
    const family = rawFamily.trim();
    // In infra/aws-server/modules/server-service, serving family === service name
    // (`var.name_prefix`), while one-off migration tasks end with `-migration`.
    if (SAFE_ECS_DIMENSION_RE.test(family) && !family.endsWith("-migration")) {
      return family;
    }
  }
  return null;
}

export async function resolveEmfAutoscalingDimensions(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveEmfDimensionsOptions = {},
): Promise<EmfAutoscalingDimensions | null> {
  const overrideCluster = parseEcsClusterName(env.SLOCK_EMF_CLUSTER_NAME);
  const overrideService = parseEcsServiceName(env.SLOCK_EMF_SERVICE_NAME);
  if (overrideCluster && overrideService) {
    return { clusterName: overrideCluster, serviceName: overrideService };
  }

  const metadataUri = env.ECS_CONTAINER_METADATA_URI_V4?.trim();
  if (!metadataUri) return null;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = Math.max(1, options.timeoutMs ?? METADATA_FETCH_TIMEOUT_MS);
  const maxAttempts = Math.max(1, options.maxAttempts ?? METADATA_MAX_ATTEMPTS);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? METADATA_RETRY_DELAY_MS);
  const taskUrl = `${metadataUri.replace(/\/+$/, "")}/task`;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(taskUrl, { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) {
        const body = (await response.json()) as EcsTaskMetadataBody;
        const clusterName = overrideCluster ?? parseEcsClusterName(body.Cluster);
        const serviceName = overrideService ?? parseEcsServiceName(body.ServiceName, body.Family);
        if (clusterName && serviceName) {
          return { clusterName, serviceName };
        }
        return null;
      }
    } catch {
      // Metadata endpoint can lag container start briefly; retry within bounds.
    }
    if (attempt < maxAttempts && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  return null;
}

export function toUtilizationPercent(utilization: number): number {
  if (!Number.isFinite(utilization)) return 0;
  const clamped = Math.min(1, Math.max(0, utilization));
  return Math.round(clamped * 10_000) / 100;
}

export function buildEmfEventLoopUtilizationPayload(
  dimensions: EmfAutoscalingDimensions,
  utilizationPercent: number,
  timestampMs: number = Date.now(),
): EmfAutoscalingPayload {
  return {
    _aws: {
      Timestamp: Math.trunc(timestampMs),
      CloudWatchMetrics: [
        {
          Namespace: EMF_AUTOSCALING_NAMESPACE,
          Dimensions: [["ClusterName", "ServiceName"]],
          Metrics: [
            {
              Name: EMF_EVENT_LOOP_UTILIZATION_METRIC,
              Unit: "Percent",
            },
          ],
        },
      ],
    },
    ClusterName: dimensions.clusterName,
    ServiceName: dimensions.serviceName,
    EventLoopUtilizationPercent: utilizationPercent,
  };
}

export function createEmfAutoscalingWindowEmitter(options: {
  dimensions: EmfAutoscalingDimensions | (() => EmfAutoscalingDimensions | null);
  emitEverySamples?: number;
  now?: () => number;
  writeLine?: (jsonLine: string) => void;
}): EmfAutoscalingObserver {
  const emitEvery = Math.max(1, Math.trunc(options.emitEverySamples ?? DEFAULT_EMF_EMIT_EVERY_SAMPLES));
  const now = options.now ?? Date.now;
  const writeLine = options.writeLine ?? ((line: string) => {
    process.stdout.write(`${line}\n`);
  });
  const readDimensions = typeof options.dimensions === "function"
    ? options.dimensions
    : () => options.dimensions as EmfAutoscalingDimensions;

  let ticksInWindow = 0;
  let cleanSum = 0;
  let cleanCount = 0;

  return {
    observe(sample, profiling) {
      try {
        ticksInWindow += 1;
        if (!profiling && Number.isFinite(sample.utilization)) {
          cleanSum += Math.min(1, Math.max(0, sample.utilization));
          cleanCount += 1;
        }
        if (ticksInWindow < emitEvery) return;

        const sum = cleanSum;
        const count = cleanCount;
        ticksInWindow = 0;
        cleanSum = 0;
        cleanCount = 0;

        if (count === 0) return;
        const dimensions = readDimensions();
        if (!dimensions) return;

        const percent = toUtilizationPercent(sum / count);
        const payload = buildEmfEventLoopUtilizationPayload(dimensions, percent, now());
        writeLine(JSON.stringify(payload));
      } catch {
        // Metric emission must never disrupt the server loop.
      }
    },
  };
}

export function startEmfAutoscalingMetricsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveEmfDimensionsOptions & {
    emitEverySamples?: number;
    now?: () => number;
    writeLine?: (jsonLine: string) => void;
    warn?: (message: string) => void;
  } = {},
): EmfAutoscalingObserver | null {
  if (!parseEmfAutoscalingMetricsEnabled(env.SLOCK_EMF_AUTOSCALING_METRICS_ENABLED)) {
    return null;
  }

  let resolvedDimensions: EmfAutoscalingDimensions | null = null;
  const warn = options.warn ?? ((msg: string) => console.warn(msg));

  void resolveEmfAutoscalingDimensions(env, options)
    .then((dims) => {
      if (!dims) {
        warn("[EMF] SLOCK_EMF_AUTOSCALING_METRICS_ENABLED=true skipped: could not resolve ECS ClusterName/ServiceName");
        return;
      }
      resolvedDimensions = dims;
    })
    .catch(() => {
      warn("[EMF] SLOCK_EMF_AUTOSCALING_METRICS_ENABLED=true skipped: unexpected metadata error");
    });

  return createEmfAutoscalingWindowEmitter({
    dimensions: () => resolvedDimensions,
    emitEverySamples: options.emitEverySamples,
    now: options.now,
    writeLine: options.writeLine,
  });
}

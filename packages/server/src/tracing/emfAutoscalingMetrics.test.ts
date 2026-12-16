import assert from "node:assert/strict";
import { test } from "vitest";
import {
  buildEmfEventLoopUtilizationPayload,
  createEmfAutoscalingWindowEmitter,
  EMF_AUTOSCALING_NAMESPACE,
  EMF_EVENT_LOOP_UTILIZATION_METRIC,
  parseEcsClusterName,
  parseEcsServiceName,
  parseEmfAutoscalingMetricsEnabled,
  resolveEmfAutoscalingDimensions,
  startEmfAutoscalingMetricsFromEnv,
  toUtilizationPercent,
} from "./emfAutoscalingMetrics";

test("parseEmfAutoscalingMetricsEnabled defaults to false unless explicitly 'true'", () => {
  assert.equal(parseEmfAutoscalingMetricsEnabled(undefined), false);
  assert.equal(parseEmfAutoscalingMetricsEnabled(""), false);
  assert.equal(parseEmfAutoscalingMetricsEnabled("false"), false);
  assert.equal(parseEmfAutoscalingMetricsEnabled("0"), false);
  assert.equal(parseEmfAutoscalingMetricsEnabled("1"), false);
  assert.equal(parseEmfAutoscalingMetricsEnabled("true"), true);
  assert.equal(parseEmfAutoscalingMetricsEnabled(" TRUE "), true);
});

test("parseEcsClusterName and parseEcsServiceName handle ARNs, bare names, family fallback, and reject -migration", () => {
  assert.equal(
    parseEcsClusterName("arn:aws:ecs:us-east-1:123456789012:cluster/slock-prod"),
    "slock-prod",
  );
  assert.equal(parseEcsClusterName("slock-server-staging"), "slock-server-staging");
  assert.equal(parseEcsClusterName(""), null);
  assert.equal(parseEcsClusterName("bad name with spaces"), null);

  assert.equal(parseEcsServiceName("slock-prod", "slock-prod"), "slock-prod");
  assert.equal(
    parseEcsServiceName("arn:aws:ecs:us-east-1:123456789012:service/slock-prod/slock-prod"),
    "slock-prod",
  );
  assert.equal(parseEcsServiceName(undefined, "slock-server-staging"), "slock-server-staging");
  assert.equal(parseEcsServiceName(undefined, "slock-prod-migration"), null);
});

test("buildEmfEventLoopUtilizationPayload produces valid single-stream CloudWatch EMF JSON", () => {
  const payload = buildEmfEventLoopUtilizationPayload(
    { clusterName: "slock-prod", serviceName: "slock-prod" },
    54.75,
    1_797_255_600_123.9,
  );
  assert.deepEqual(payload, {
    _aws: {
      Timestamp: 1_797_255_600_123,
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
    ClusterName: "slock-prod",
    ServiceName: "slock-prod",
    EventLoopUtilizationPercent: 54.75,
  });
  // Strictly those 4 top-level keys so no per-task identifier or extra field leaks to stdout.
  assert.deepEqual(Object.keys(payload).sort(), [
    "ClusterName",
    "EventLoopUtilizationPercent",
    "ServiceName",
    "_aws",
  ]);
});

test("toUtilizationPercent clamps and rounds 0..1 ratios to 0..100 with 0.01% precision", () => {
  assert.equal(toUtilizationPercent(0), 0);
  assert.equal(toUtilizationPercent(0.55346), 55.35);
  assert.equal(toUtilizationPercent(1.2), 100);
  assert.equal(toUtilizationPercent(-0.1), 0);
  assert.equal(toUtilizationPercent(Number.NaN), 0);
});

test("window emitter averages 3 clean 10s samples into one 30s EMF line and skips profiling samples", () => {
  const lines: string[] = [];
  let nowMs = 1_797_255_600_000;
  const emitter = createEmfAutoscalingWindowEmitter({
    dimensions: { clusterName: "slock-prod", serviceName: "slock-prod" },
    emitEverySamples: 3,
    now: () => nowMs,
    writeLine: (line) => { lines.push(line); },
  });

  // Window 1: three clean samples (0.40, 0.50, 0.60 -> mean 0.50 = 50%).
  emitter.observe({ utilization: 0.40 }, false);
  emitter.observe({ utilization: 0.50 }, false);
  assert.equal(lines.length, 0);
  emitter.observe({ utilization: 0.60 }, false);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]!).EventLoopUtilizationPercent, 50);

  // Window 2: middle sample has on-demand CPU profiling active (0.99); excluded
  // so only the two clean samples (0.30, 0.50 -> mean 0.40 = 40%) count.
  nowMs += 30_000;
  emitter.observe({ utilization: 0.30 }, false);
  emitter.observe({ utilization: 0.99 }, true);
  emitter.observe({ utilization: 0.50 }, false);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]!).EventLoopUtilizationPercent, 40);

  // Window 3: all three samples are profiling -> emits NO datapoint (never 0%).
  nowMs += 30_000;
  emitter.observe({ utilization: 0.98 }, true);
  emitter.observe({ utilization: 0.97 }, true);
  emitter.observe({ utilization: 0.99 }, true);
  assert.equal(lines.length, 2);

  // Window 4 recovers cleanly after profiling ends.
  nowMs += 30_000;
  emitter.observe({ utilization: 0.55 }, false);
  emitter.observe({ utilization: 0.55 }, false);
  emitter.observe({ utilization: 0.55 }, false);
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[2]!).EventLoopUtilizationPercent, 55);
});

test("resolveEmfAutoscalingDimensions retries transient ECS metadata startup lag and extracts cluster/service", async () => {
  let calls = 0;
  const dims = await resolveEmfAutoscalingDimensions(
    { ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/container/" },
    {
      retryDelayMs: 1,
      maxAttempts: 3,
      fetchImpl: async (url) => {
        calls += 1;
        assert.equal(String(url), "http://169.254.170.2/v4/container/task");
        if (calls === 1) throw new Error("metadata not ready");
        return new Response(
          JSON.stringify({
            Cluster: "arn:aws:ecs:us-east-1:123456789012:cluster/slock-server-staging",
            Family: "slock-server-staging",
          }),
          { status: 200 },
        );
      },
    },
  );
  assert.equal(calls, 2);
  assert.deepEqual(dims, {
    clusterName: "slock-server-staging",
    serviceName: "slock-server-staging",
  });
});

test("startEmfAutoscalingMetricsFromEnv is a complete no-op when flag is off, and emits once metadata resolves when on", async () => {
  let fetchCalled = false;
  const off = startEmfAutoscalingMetricsFromEnv(
    { ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/container" },
    {
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response("{}", { status: 200 });
      },
    },
  );
  assert.equal(off, null);
  assert.equal(fetchCalled, false);

  const lines: string[] = [];
  const on = startEmfAutoscalingMetricsFromEnv(
    {
      SLOCK_EMF_AUTOSCALING_METRICS_ENABLED: "true",
      ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/container",
    },
    {
      emitEverySamples: 2,
      now: () => 1_797_255_630_000,
      writeLine: (line) => { lines.push(line); },
      fetchImpl: async () => new Response(
        JSON.stringify({
          Cluster: "arn:aws:ecs:us-east-1:123456789012:cluster/slock-prod",
          ServiceName: "slock-prod",
          Family: "slock-prod",
        }),
        { status: 200 },
      ),
    },
  );
  assert.ok(on);
  await new Promise((resolve) => setTimeout(resolve, 10));
  on.observe({ utilization: 0.62 }, false);
  on.observe({ utilization: 0.68 }, false);
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]!);
  assert.equal(parsed.ClusterName, "slock-prod");
  assert.equal(parsed.ServiceName, "slock-prod");
  assert.equal(parsed.EventLoopUtilizationPercent, 65);
});

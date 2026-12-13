import { DescribeServicesCommand, DescribeTasksCommand, ECSClient, ListTasksCommand } from "@aws-sdk/client-ecs";

// A single successful deployment pins both code and the task-definition switches.
// Ambiguous rollouts and partially observed lists cannot contribute a denominator.
export function createHistoryInventory(cluster: string, taskArn: string) {
  const ecs = new ECSClient({ region: taskArn.split(":")[3], maxAttempts: 1 });
  async function sample() {
    const observedAtMs = Date.now();
    const options = { abortSignal: AbortSignal.timeout(2_000) };
    const self = await ecs.send(new DescribeTasksCommand({ cluster, tasks: [taskArn] }), options);
    const task = self.tasks?.find(t => t.taskArn === taskArn);
    if (!task?.group?.startsWith("service:") || !task.taskDefinitionArn) return null;
    const serviceName = task.group.slice(8);
    const result = await ecs.send(new DescribeServicesCommand({ cluster, services: [serviceName] }), options);
    const service = result.services?.[0];
    const deployment = service?.deployments?.[0];
    if (service?.deployments?.length !== 1 || deployment?.rolloutState !== "COMPLETED" ||
        deployment.taskDefinition !== task.taskDefinitionArn || !service.desiredCount ||
        service.runningCount !== service.desiredCount || service.pendingCount !== 0) return null;
    const listing = await ecs.send(new ListTasksCommand({ cluster, serviceName, desiredStatus: "RUNNING", maxResults: 100 }), options);
    if (listing.nextToken || listing.taskArns?.length !== service.desiredCount || !listing.taskArns.includes(taskArn)) return null;
    const detail = await ecs.send(new DescribeTasksCommand({ cluster, tasks: listing.taskArns }), options);
    if (detail.failures?.length || detail.tasks?.length !== service.desiredCount ||
        detail.tasks.some(t => t.lastStatus !== "RUNNING" || t.desiredStatus !== "RUNNING" ||
          t.taskDefinitionArn !== deployment.taskDefinition || t.group !== task.group)) return null;
    return { observedAtMs, desiredCount: service.desiredCount, servingTaskIds: listing.taskArns, rolloutComplete: true };
  }
  let latest: Awaited<ReturnType<typeof sample>> = null;
  let sampling = false;
  const refresh = async () => {
    if (sampling) return;
    sampling = true;
    try { latest = await sample(); } catch { latest = null; } finally { sampling = false; }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), 5_000);
  timer.unref();
  return { latest: () => latest, close() { clearInterval(timer); ecs.destroy(); } };
}

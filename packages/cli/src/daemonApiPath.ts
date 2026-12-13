import type {
  DaemonApiClientFailure,
  DaemonApiClientResult,
  DaemonApiContractRejectionDiagnostic,
  DaemonApiRawFailure,
  DaemonApiRawTransport,
  DaemonApiRequestBodyByRoute,
  DaemonApiRequestQueryByRoute,
  DaemonApiResponseByRoute,
  DaemonApiRouteKey,
} from "@botiverse/raft-shared";
import {
  buildDaemonApiRawRoutePath,
  createDaemonApiClient as createSharedDaemonApiClient,
} from "@botiverse/raft-shared/src/agentCliSurface";

import type { ApiResponse } from "./client";
import { CliError } from "./core/errors";

interface CliDaemonApiHttpClient {
  request<T>(method: string, pathname: string, body?: unknown): Promise<ApiResponse<T>>;
}

function rawTransportForClient(client: CliDaemonApiHttpClient): DaemonApiRawTransport {
  return {
    request: (input) => client.request<unknown>(input.method, input.path, input.body),
  };
}

function contractRejectionDetails(
  diagnostic: DaemonApiContractRejectionDiagnostic | undefined,
): Record<string, unknown> | undefined {
  if (!diagnostic) return undefined;
  return {
    daemon_api_contract_rejection: diagnostic,
  };
}

function contractRejectionMessage(message: string, diagnostic: DaemonApiContractRejectionDiagnostic | undefined): string {
  if (!diagnostic) return message;
  return `${message} (cause=${diagnostic.cause}; path=${diagnostic.path}; expected_kind=${diagnostic.expected_kind}; actual_kind=${diagnostic.actual_kind})`;
}

function cliErrorFromRawFailure(failure: DaemonApiRawFailure): CliError {
  switch (failure.reason) {
    case "request_contract_mismatch":
      return new CliError({
        code: "INVALID_ARG",
        message: contractRejectionMessage(failure.message, failure.contractRejection),
        cause: failure.cause,
        details: contractRejectionDetails(failure.contractRejection),
      });
    case "empty_response":
    case "response_contract_mismatch":
      return new CliError({
        code: "INVALID_JSON_RESPONSE",
        message: contractRejectionMessage(failure.message, failure.contractRejection),
        cause: failure.cause,
        details: contractRejectionDetails(failure.contractRejection),
      });
    case "transport_error":
    case "http_error":
      return new CliError({
        code: "CHECK_FAILED",
        message: failure.message,
        cause: failure.cause,
      });
  }
}

function cliErrorFromClientFailure(failure: DaemonApiClientFailure): CliError {
  switch (failure.error.kind) {
    case "validation":
      switch (failure.error.reason) {
        case "request_contract_mismatch":
          return new CliError({
            code: "INVALID_ARG",
            message: contractRejectionMessage(failure.error.message, failure.error.contractRejection),
            cause: failure.error.cause,
            details: contractRejectionDetails(failure.error.contractRejection),
          });
        case "empty_response":
        case "response_contract_mismatch":
          return new CliError({
            code: "INVALID_JSON_RESPONSE",
            message: contractRejectionMessage(failure.error.message, failure.error.contractRejection),
            cause: failure.error.cause,
            details: contractRejectionDetails(failure.error.contractRejection),
          });
      }
      break;
    case "transport":
      // ApiClient throws a CliError for a response it already explains (the
      // Server's refusal of this agent's key, exit 77; a Worker scope refusal;
      // an ended launch; a proxy 5xx); the shared raw client catches it at its
      // transport boundary, so keep it as thrown, as agentApiPath does.
      if (failure.error.cause instanceof CliError) return failure.error.cause;
      return new CliError({
        code: "CHECK_FAILED",
        message: failure.error.message,
        cause: failure.error.cause,
      });
    case "http":
      return new CliError({
        code: "CHECK_FAILED",
        message: failure.error.message,
      });
  }
}

function apiResponseFromClientResult<K extends DaemonApiRouteKey>(
  result: DaemonApiClientResult<K>,
): ApiResponse<DaemonApiResponseByRoute[K]> {
  if (result.ok) {
    return {
      ok: true,
      status: result.status,
      data: result.data,
      error: null,
    };
  }
  if (result.error.kind === "http") {
    return {
      ok: false,
      status: result.error.status,
      data: null,
      error: result.error.message,
      errorCode: result.error.errorCode,
      suggestedNextAction: result.error.suggestedNextAction,
    };
  }
  throw cliErrorFromClientFailure(result);
}

async function requestClientAsApiResponse<K extends DaemonApiRouteKey>(
  result: Promise<DaemonApiClientResult<K>>,
): Promise<ApiResponse<DaemonApiResponseByRoute[K]>> {
  return apiResponseFromClientResult(await result);
}

export function buildDaemonApiRoutePath<K extends DaemonApiRouteKey>(
  routeKey: K,
  query?: DaemonApiRequestQueryByRoute[K],
): string {
  const path = buildDaemonApiRawRoutePath(routeKey, { query });
  if (typeof path === "string") return path;
  throw cliErrorFromRawFailure(path);
}

export function createDaemonApiSurfaceClient(client: CliDaemonApiHttpClient) {
  // Keep command code on generated methods while still routing through the
  // normal CLI ApiClient. ApiClient already knows the active profile's local
  // daemon proxy URL/token; callers should not learn daemon ports or decide
  // which daemon-api paths are intercepted locally versus forwarded upstream.
  const daemonApi = createSharedDaemonApiClient(rawTransportForClient(client));
  return {
    runtime: {
      version: () =>
        requestClientAsApiResponse(daemonApi.runtime.version()),
    },
    inbox: {
      check: () =>
        requestClientAsApiResponse(daemonApi.inbox.check()),
      ack: (body: DaemonApiRequestBodyByRoute["inboxAck"]) =>
        requestClientAsApiResponse(daemonApi.inbox.ack(body)),
      seal: (body: DaemonApiRequestBodyByRoute["inboxSeal"]) =>
        requestClientAsApiResponse(daemonApi.inbox.seal(body)),
      unseal: (body: DaemonApiRequestBodyByRoute["inboxUnseal"]) =>
        requestClientAsApiResponse(daemonApi.inbox.unseal(body)),
    },
    thirdPartyEvents: {
      ack: (body: DaemonApiRequestBodyByRoute["thirdPartyEventsAck"]) =>
        requestClientAsApiResponse(daemonApi.thirdPartyEvents.ack(body)),
    },
    proc: {
      list: () =>
        requestClientAsApiResponse(daemonApi.proc.list()),
      start: (body: DaemonApiRequestBodyByRoute["procStart"]) =>
        requestClientAsApiResponse(daemonApi.proc.start(body)),
      stop: (body: DaemonApiRequestBodyByRoute["procStop"]) =>
        requestClientAsApiResponse(daemonApi.proc.stop(body)),
      logs: (query: DaemonApiRequestQueryByRoute["procLogs"]) =>
        requestClientAsApiResponse(daemonApi.proc.logs(query)),
    },
    worker: {
      start: (body: DaemonApiRequestBodyByRoute["workerStart"]) =>
        requestClientAsApiResponse(daemonApi.worker.start(body)),
      list: (query: DaemonApiRequestQueryByRoute["workerList"]) =>
        requestClientAsApiResponse(daemonApi.worker.list(query)),
      runtimes: () =>
        requestClientAsApiResponse(daemonApi.worker.runtimes()),
      send: (body: DaemonApiRequestBodyByRoute["workerSend"]) =>
        requestClientAsApiResponse(daemonApi.worker.send(body)),
      broadcast: (body: DaemonApiRequestBodyByRoute["workerBroadcast"]) =>
        requestClientAsApiResponse(daemonApi.worker.broadcast(body)),
      stop: (body: DaemonApiRequestBodyByRoute["workerStop"]) =>
        requestClientAsApiResponse(daemonApi.worker.stop(body)),
      report: (body: DaemonApiRequestBodyByRoute["workerReport"]) =>
        requestClientAsApiResponse(daemonApi.worker.report(body)),
      end: (body: DaemonApiRequestBodyByRoute["workerEnd"]) =>
        requestClientAsApiResponse(daemonApi.worker.end(body)),
      follow: (body: DaemonApiRequestBodyByRoute["workerFollow"]) =>
        requestClientAsApiResponse(daemonApi.worker.follow(body)),
      delegate: (body: DaemonApiRequestBodyByRoute["workerDelegate"]) =>
        requestClientAsApiResponse(daemonApi.worker.delegate(body)),
      undelegate: (body: DaemonApiRequestBodyByRoute["workerUndelegate"]) =>
        requestClientAsApiResponse(daemonApi.worker.undelegate(body)),
    },
    wakeHints: {
      fetch: (query: DaemonApiRequestQueryByRoute["wakeHintsFetch"]) =>
        requestClientAsApiResponse(daemonApi.wakeHints.fetch(query)),
    },
    activity: {
      forward: (body: DaemonApiRequestBodyByRoute["activityForward"]) =>
        requestClientAsApiResponse(daemonApi.activity.forward(body)),
    },
  };
}

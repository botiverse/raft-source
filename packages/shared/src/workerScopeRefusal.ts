/**
 * Worker v1: the code of the Computer proxy's refusal of a Worker's request
 * outside its object, or of a parent's write into a delegated one (daemon
 * worker/workerScope.ts). Its `error` is the reviewed text, the reason and a
 * `Next:` line, which the CLI prints as it is from every command, with no code.
 */
export const WORKER_SCOPE_REFUSED_CODE = "worker_scope_refused";

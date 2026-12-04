// Stands in for @aws-sdk/client-bedrock-runtime, @aws-sdk/credential-provider-node
// and @smithy/node-http-handler inside the SEA's computer.cjs. Only pi-ai's
// Bedrock stream imports them (pi-ai 1.6.1 also resolves AWS SSO profiles from
// there, upstream #12353), and pi-ai imports that stream on the first Bedrock
// request, so this runs then: the SEA loader compiles all three packages from
// their shared asset (seaEntries.mjs SEA_ASSET_BEDROCK), which exports the names
// of all three.
const load = globalThis[Symbol.for("raft.sea.loadLazyAsset")];
if (typeof load !== "function") throw new Error("raft-computer: the SEA loader did not install the lazy asset hook");
module.exports = load("@aws-sdk/client-bedrock-runtime");

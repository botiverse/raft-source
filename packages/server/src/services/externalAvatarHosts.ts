// Hosts whose public avatar URLs may be forwarded to Slack as-is, without
// requiring the asset to be stored on our own CDN. Slack fetches icon_url
// server-side, so the URL only needs to be publicly reachable over HTTPS.
// Shared by the snapshot writer (externalDeliveryOutboxService) and the
// snapshot reader (slackBridgeFrozenSnapshot), so both apply the same
// boundary; do not add a separate copy. A leaf module, so neither imports the
// other for it.
export const EXTERNAL_AVATAR_ALLOWED_HOSTS = new Set([
  "lh3.googleusercontent.com",
]);

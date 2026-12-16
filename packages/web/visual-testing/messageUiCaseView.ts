// The generated view of the message-ui visual cases, as the Server stores one
// (docs/contracts/message-gen-ui.md): its source, and the snapshot Sprout's
// check made of its first render (selfCheckSprout + toStaticTreeSnapshot of
// @sprout-build/core 0.0.2 with MESSAGE_UI_COMPONENT_POLICY).
import type { MessageUiMetadata } from "@botiverse/raft-shared";

const SOURCE = "const WEEKS = [\n  { week: \"W40\", web: 120, ios: 64, android: 41 },\n  { week: \"W41\", web: 138, ios: 70, android: 44 },\n  { week: \"W42\", web: 131, ios: 82, android: 52 },\n  { week: \"W43\", web: 160, ios: 91, android: 49 },\n  { week: \"W44\", web: 172, ios: 88, android: 63 },\n  { week: \"W45\", web: 190, ios: 104, android: 71 },\n];\n\nexport default function Signups() {\n  const [kind, setKind] = useState(\"line\");\n  return (\n    <div style={{ display: \"grid\", gap: 12 }}>\n      <div style={{ display: \"flex\", gap: 8, alignItems: \"center\" }}>\n        <strong>Signups by platform</strong>\n        <button onClick={() => setKind(kind === \"line\" ? \"bar\" : \"line\")} style={{ marginLeft: \"auto\", padding: \"2px 10px\", border: \"1px solid var(--sprout-border)\", borderRadius: 6 }}>\n          Show as {kind === \"line\" ? \"bars\" : \"lines\"}\n        </button>\n      </div>\n      <Chart type={kind} data={WEEKS} x=\"week\" y={[\"web\", \"ios\", \"android\"]} yLabel=\"New accounts a week\" />\n      <p style={{ margin: 0, color: \"var(--sprout-fg-muted)\", fontSize: 13 }}>\n        Web grew 58% in six weeks. <a href=\"https://example.com/reports/signups\">Open the full report</a>\n      </p>\n    </div>\n  );\n}\n";

export const MESSAGE_UI_CASE_VIEW: MessageUiMetadata = {
  kind: "message-ui",
  version: 1,
  source: SOURCE,
  sourceHash: "a6464551ec2780f2b0a2596042b22a128a86121eacab6c19fd5240dea8a17c1f",
  registryVersion: "raft-message-ui@1",
  snapshot: {"protocolVersion":2,"stateSeq":0,"messageId":"self_check","sourceHash":"411421f0615f47ed","root":{"id":"n0:r","tag":"div","props":{"style":{"display":"grid","gap":12}},"children":[{"id":"n0:r:n0","tag":"div","props":{"style":{"display":"flex","gap":8,"alignItems":"center"}},"children":[{"id":"n0:r:n0:n0","tag":"strong","children":["Signups by platform"]},{"id":"n0:r:n0:n1","tag":"button","props":{"style":{"marginLeft":"auto","padding":"2px 10px","border":"1px solid var(--sprout-border)","borderRadius":6}},"events":{"click":"n0:r:n0:n1:click"},"children":["Show as ","bars"]}]},{"id":"n0:r:n1","tag":"Chart","props":{"type":"line","data":[{"week":"W40","web":120,"ios":64,"android":41},{"week":"W41","web":138,"ios":70,"android":44},{"week":"W42","web":131,"ios":82,"android":52},{"week":"W43","web":160,"ios":91,"android":49},{"week":"W44","web":172,"ios":88,"android":63},{"week":"W45","web":190,"ios":104,"android":71}],"x":"week","y":["web","ios","android"],"yLabel":"New accounts a week"}},{"id":"n0:r:n2","tag":"p","props":{"style":{"margin":0,"color":"var(--sprout-fg-muted)","fontSize":13}},"children":["Web grew 58% in six weeks. ",{"id":"n0:r:n2:n1","tag":"a","props":{"href":"https://example.com/reports/signups"},"children":["Open the full report"]}]}]}},
};

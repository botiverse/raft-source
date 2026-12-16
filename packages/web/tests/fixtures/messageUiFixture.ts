// A generated view as the Server stores it (docs/contracts/message-gen-ui.md):
// the source an agent sent and the snapshot Sprout's check made of its first
// render (selfCheckSprout + toStaticTreeSnapshot of @sprout-build/core 0.0.2,
// with MESSAGE_UI_COMPONENT_POLICY; `messageId` is the check's own, as stored).
import type { MessageUiMetadata } from "@botiverse/raft-shared";

export const MESSAGE_UI_FIXTURE_SOURCE = "export default function Signups() {\n  const [n, setN] = useState(1);\n  return (\n    <div style={{ display: \"grid\", gap: 8 }}>\n      <h3>Weekly signups</h3>\n      <Chart type=\"bar\" x=\"day\" y={[\"web\", \"app\"]} title=\"Signups\" data={[{ day: \"Mon\", web: 3, app: 1 }, { day: \"Tue\", web: 5, app: 2 }]} />\n      <button onClick={() => setN(n + 1)}>Count {n}</button>\n      <a href=\"https://example.com/report?q=1\">Full report</a>\n    </div>\n  );\n}\n";

export const MESSAGE_UI_FIXTURE: MessageUiMetadata = {
  kind: "message-ui",
  version: 1,
  source: MESSAGE_UI_FIXTURE_SOURCE,
  sourceHash: "2d7a6a2a2cb6d8fc3e73313321e55ac252d9551602ba3461daa3fb69cc4fa729",
  registryVersion: "raft-message-ui@1",
  snapshot: {
    "protocolVersion": 2,
    "stateSeq": 0,
    "messageId": "self_check",
    "sourceHash": "7bb8aba0cd7a7896",
    "root": {
      "id": "n0:r",
      "tag": "div",
      "props": {
        "style": {
          "display": "grid",
          "gap": 8
        }
      },
      "children": [
        {
          "id": "n0:r:n0",
          "tag": "h3",
          "children": [
            "Weekly signups"
          ]
        },
        {
          "id": "n0:r:n1",
          "tag": "Chart",
          "props": {
            "type": "bar",
            "x": "day",
            "y": [
              "web",
              "app"
            ],
            "title": "Signups",
            "data": [
              {
                "day": "Mon",
                "web": 3,
                "app": 1
              },
              {
                "day": "Tue",
                "web": 5,
                "app": 2
              }
            ]
          }
        },
        {
          "id": "n0:r:n2",
          "tag": "button",
          "events": {
            "click": "n0:r:n2:click"
          },
          "children": [
            "Count ",
            "1"
          ]
        },
        {
          "id": "n0:r:n3",
          "tag": "a",
          "props": {
            "href": "https://example.com/report?q=1"
          },
          "children": [
            "Full report"
          ]
        }
      ]
    }
  },
};

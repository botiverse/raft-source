import { createComponentRegistry } from "@sprout-build/react/registry";
import { MESSAGE_UI_COMPONENT_POLICY, MESSAGE_UI_HOST_ID } from "@botiverse/raft-shared";
import { CHART_DESCRIPTION, CHART_SIGNATURE } from "./chartContract";
import { MessageUiChart } from "./MessageUiChart";

// The components a generated view may use besides HTML, CSS and SVG: the
// names and rules the Server checked the view against at send
// (MESSAGE_UI_COMPONENT_POLICY), each with the React component that draws it
// here. This set is MESSAGE_UI_REGISTRY_VERSION: a view stored under another
// `registryVersion` is not drawn with it (messageUiRead.ts). Sprout's registry
// carries no version of its own.

export const messageUiRegistry = createComponentRegistry({
  components: {
    Chart: {
      component: MessageUiChart,
      rules: MESSAGE_UI_COMPONENT_POLICY.Chart,
      signature: CHART_SIGNATURE,
      description: CHART_DESCRIPTION,
      // A chart that throws is Sprout's one line in its place, not the whole view's.
      isolateErrors: true,
    },
  },
});

/**
 * What Raft tells Sprout about itself as a host, the same as the Server's
 * check does: no imports, and only the components above. Phase 1 wires no
 * host action, no shared state and no secret input.
 */
export const messageUiManifest = {
  hostId: MESSAGE_UI_HOST_ID,
  allowImports: false,
  components: messageUiRegistry.rules,
  componentNames: messageUiRegistry.componentNames,
} as const;

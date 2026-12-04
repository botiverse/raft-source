import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { VisualTestingRoot } from "../VisualTestingRoot";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { primeSendPromptFixture, SendPromptStates, SEND_PROMPT_CASES } from "./SendPromptStates";
import type { SendPromptCase } from "./SendPromptStates";
import "../../src/index.css";

// The send-prompt dialog (features/sendPrompt) drawn with the real components
// on fixture agents and DM messages and a fake client; no server.
//   ?case=default|switch|fresh|edited|long|phone  &mode=light|dark  &lang=zh-cn|en|…
// default: the suggested agent (Cindy) with her last 5 DM messages; switch:
// the agent list open; fresh: an agent with no DM yet; edited: the prompt
// changed in the composer; long: a long message folded to 3 lines; phone: the
// default case as a phone draws it (full screen), whatever the window: take it
// at a phone viewport (390×844) for a true picture.
const params = new URLSearchParams(window.location.search);
const requested = params.get("case") ?? "default";
const caseId: SendPromptCase = (SEND_PROMPT_CASES as readonly string[]).includes(requested) ? (requested as SendPromptCase) : "default";
const mode = params.get("mode") === "dark" ? "dark" : "light";

if (caseId === "phone") {
  // The phone's queries (the dialog's, raft-ui's) answer as on a phone.
  const realMatchMedia = window.matchMedia.bind(window);
  const phoneAnswers: Record<string, boolean> = {
    "(max-width:767px)": true,
    "(width>=48rem)and(pointer:fine)": false,
    "(hover:hover)": false,
    "(pointer:fine)": false,
  };
  window.matchMedia = (query: string) => {
    const answer = phoneAnswers[query.replace(/\s/g, "")];
    if (answer === undefined) return realMatchMedia(query);
    return {
      matches: answer,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  };
}

primeSendPromptFixture(caseId);

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <SendPromptStates caseId={caseId} />
    </VisualTestingRoot>
  </StrictMode>,
);
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(render);
else render();

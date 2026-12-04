// Voice dictation's public entry (#proj-workspace:#462): what a web app (src/apps/*) may use of the message composer's
// mic, the one module of features/composer on scripts/ci/check-app-module-boundaries.ts's allowlist. The hook on a
// box's own field (ComposerField), its two controls, and whether dictation is available at all. The composer's other
// internals stay private; core code imports the modules directly.

export { textareaComposerField } from "./composerField";
export type { ComposerField } from "./composerField";
export { useComposerVoiceDictation } from "./useComposerVoiceDictation";
export type { ComposerVoiceDictationBinding } from "./useComposerVoiceDictation";
export { useVoiceDictationAvailable } from "./voiceDictationGate";
export { ComposerVoiceDictationControls } from "./ComposerVoiceDictationControls";
export { ComposerVoiceDictationNotice } from "./ComposerVoiceDictationNotice";

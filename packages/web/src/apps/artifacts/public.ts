// Lightweight signed-out public entry for Workspace Artifacts (`/artifacts/:id`).
// Core's anonymous boot entry imports this instead of `./index.ts` so the
// signed-out bundle never evaluates the full-app barrel's signed-in modules.
export { default as PublicArtifactPage } from "./PublicArtifactPage";
export { artifactPagePath, artifactPermalinkTarget } from "./artifactLinks";

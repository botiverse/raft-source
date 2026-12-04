/** The viewer of an Artifact opened from its Activity row, in Activity's main area; loaded only when one opens. */
export const loadArtifactActivityViewer = () => import("./ArtifactActivityViewer");

/** The canonical link's page for a visitor who is not signed in, when the Artifact is public; loaded only on its route. */
export const loadPublicArtifactPage = () => import("./PublicArtifactPage");

/** The Artifact object-window kind registration (Raft Desktop only); loaded only with AppObjectWindows. */
export const loadArtifactObjectWindows = () => import("./ArtifactObjectWindow");

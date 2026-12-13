/**
 * Thrown by an `onSendOverride` that refuses a send and words it itself: the
 * composer puts the text back (as for any failed send) and shows `sentence`
 * above it instead of the generic failure; an empty sentence shows nothing
 * (the caller shows its own notice).
 */
export class ComposerSendRefusal extends Error {
  constructor(readonly sentence: string) {
    super(sentence || "refused");
    this.name = "ComposerSendRefusal";
  }
}

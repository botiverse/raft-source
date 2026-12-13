/**
 * What a video preview lends the comments beside it (attachmentPreviewChrome registerVideo): the
 * comment being written takes the video's time at its first keystroke, and Esc or a sent comment
 * gives focus back to the video, which plays on (raft-design patterns/video.md, Commenting at a time).
 */
export type PreviewVideoBridge = {
  /** Put the frame on screen now on the comment being written (the pending anchor). */
  anchorNow: () => void;
  /** Focus the player, so its keys work again. */
  focusVideo: () => void;
};

import type { FeedbackUploadService } from "../feedbackUploadService";

/** The feedback upload service a legacy host (`AgentProcessManager`) holds (handed one, or its own): where feedback attachments are signed and uploaded. */
export function feedbackUploadsOf(manager: object): FeedbackUploadService {
  return (manager as { feedbackUploadService: FeedbackUploadService }).feedbackUploadService;
}

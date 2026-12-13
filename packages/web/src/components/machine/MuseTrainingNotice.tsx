import { helperText } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import Banner from "../ui/Banner";
import { museTrainingNoticeMessageId } from "./museTrainingNoticeCopy";

export function MuseTrainingNotice({ trainingOptIn }: { trainingOptIn?: boolean }) {
  const { formatMessage } = useIntl();
  const text = formatMessage({ id: museTrainingNoticeMessageId(trainingOptIn) });
  return (
    <Banner intent="info" density="sm" withIcon data-testid="muse-training-notice">
      {helperText(text, { why: "consequence", about: "Muse Code training" })}
    </Banner>
  );
}

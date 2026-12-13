// Settings › Voice dictation (#wg-live:#48 Part A, #wg-live:#47 Phase 3):
// follows Notifications' card layout: Card 1 ("This device") + Card 2
// ("Personal dictionary", hidden when flag is off and no saved terms exist).
import { PersonalDictionaryVoiceDictationCard } from "./PersonalDictionaryVoiceDictationCard";
import type { PersonalDictionaryVoiceDictationCardProps } from "./PersonalDictionaryVoiceDictationCard";
import { ThisDeviceVoiceDictationCard } from "./ThisDeviceVoiceDictationCard";
import type { ThisDeviceVoiceDictationCardProps } from "./ThisDeviceVoiceDictationCard";

export interface VoiceDictationTabContentProps extends ThisDeviceVoiceDictationCardProps {
  dictionaryProps?: PersonalDictionaryVoiceDictationCardProps;
}

export function VoiceDictationTabContent({
  dictionaryProps,
  ...deviceProps
}: VoiceDictationTabContentProps = {}) {
  return (
    <div className="stack-y-6" data-testid="voice-dictation-settings-section">
      <ThisDeviceVoiceDictationCard {...deviceProps} />
      <PersonalDictionaryVoiceDictationCard {...dictionaryProps} />
    </div>
  );
}

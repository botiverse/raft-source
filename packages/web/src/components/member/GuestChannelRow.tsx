import { useIntl } from "react-intl";
import { DescriptionDetails, DescriptionItem, DescriptionList, DescriptionTerm } from "@botiverse/raft-ui";
import type { GuestChannelField } from "@botiverse/raft-shared";

/** "Channel: Guest in #x" in a Guest's profile Info (design D1/D2); nothing otherwise. */
export function GuestChannelRow({ human }: { human: GuestChannelField & { role: string | null } }) {
  const { formatMessage } = useIntl();
  if (human.role !== "guest" || !human.guestChannel) return null;
  return (
    <DescriptionList>
      <DescriptionItem>
        <DescriptionTerm>{formatMessage({ id: "member.detail.channel" })}</DescriptionTerm>
        <DescriptionDetails>{formatMessage({ id: "member.detail.guestInChannel" }, { channel: human.guestChannel.name })}</DescriptionDetails>
      </DescriptionItem>
    </DescriptionList>
  );
}

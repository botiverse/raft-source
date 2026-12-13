import { SelectItem, SelectItemIndicator, SelectItemLeading, SelectItemText } from "@botiverse/raft-ui";
import { LoginServerAvatar } from "./LoginServerAvatar";

/** One Server the App can be used on, as the setup's Server field lists it. */
export type LoginServerOption = {
  value: string;
  label: string;
  avatarUrl: string | null;
};

/** The setup's Server field rows (raft-ui Select items): each Server's avatar, then its name. */
export function renderSelectItems(options: readonly LoginServerOption[]) {
  return options.map((option) => (
    <SelectItem key={option.value} value={option.value} data-testid={`login-setup-server-option-${option.value}`}>
      {/* The avatar is a menu item's (19px), past the leading slot's 16px icon box. */}
      <SelectItemLeading className="size-auto"><LoginServerAvatar option={option} /></SelectItemLeading>
      <SelectItemText>{option.label}</SelectItemText>
      <SelectItemIndicator />
    </SelectItem>
  ));
}

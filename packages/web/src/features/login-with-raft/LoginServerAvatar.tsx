import AvatarSlot from "../../components/ui/AvatarSlot";
import type { LoginServerOption } from "./loginServerSelectItems";

/**
 * A Server's avatar as the workspace switcher draws it (AvatarSlot `type="server"`: its image, else the ink tile with
 * its initial), at a menu item's size; hidden from assistive technology, the name beside it says it.
 */
export function LoginServerAvatar({ option }: { option: LoginServerOption }) {
  return (
    <span aria-hidden="true" className="flex shrink-0" data-testid="login-setup-server-avatar">
      <AvatarSlot context="menu-item" type="server" serverAvatarUrl={option.avatarUrl} serverInitial={option.label.slice(0, 1)} />
    </span>
  );
}

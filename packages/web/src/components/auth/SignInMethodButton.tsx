import type { ReactNode } from "react";
import { Button } from "@botiverse/raft-ui";

/**
 * One way of signing in on the sign-in and sign-up pages (Google, GitHub,
 * Apple, SSO): its mark, then "Continue with …". They are all drawn by this
 * one button, so no way of signing in looks bigger or smaller than another.
 */
export function SignInMethodButton({ icon, children, disabled, onClick }: {
  icon: ReactNode;
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button type="button" variant="outline" size="lg" className="w-full gap-3" disabled={disabled} onClick={onClick}>
      {icon}
      <span>{children}</span>
    </Button>
  );
}

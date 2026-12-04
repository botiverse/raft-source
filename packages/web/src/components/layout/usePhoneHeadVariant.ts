import { useEffect, useMemo } from "react";

import { useAuthStore } from "../../store/authStore";
import { MOBILE_PHONE_HEADER_ACTION_FLAG_KEY, useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { useServerStore } from "../../store/serverStore";
import { accessTokenSubject } from "../../utils/hostAccessTokenSync";
import { phoneHeadVariant, readPhoneHeadAction, writePhoneHeadAction } from "./phoneHeadActionMemory";

/** `phoneHeadVariant` for the current server, remembering each answer read (only on a phone's head: `phone`). */
export function usePhoneHeadVariant(phone: boolean): { variant: string | null; pending: boolean } {
  const userId = useAuthStore((s) => s.user?.id ?? accessTokenSubject(s.accessToken));
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const flag = useServerFeatureFlag(MOBILE_PHONE_HEADER_ACTION_FLAG_KEY);
  const known = flag.state === "enabled" || flag.state === "disabled";
  const answer = known ? (flag.state === "enabled" ? flag.variant ?? "" : "") : null;
  const remembered = useMemo(() => (phone ? readPhoneHeadAction(userId, serverId) : null), [phone, userId, serverId]);
  useEffect(() => {
    if (!phone || answer === null) return;
    writePhoneHeadAction(userId, serverId, answer);
  }, [answer, phone, serverId, userId]);
  const { variant, pending } = phoneHeadVariant(flag.state, flag.variant, remembered);
  return useMemo(() => ({ variant, pending }), [pending, variant]);
}

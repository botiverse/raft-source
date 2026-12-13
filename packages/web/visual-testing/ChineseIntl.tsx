import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { IntlProvider } from "react-intl";
import { loadLocaleMessagesComplete, mergedMessages } from "../src/i18n/messages";

/** The zh-cn catalog, loaded before the case draws (the harness itself renders en). */
export function ChineseIntl({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    void loadLocaleMessagesComplete("zh-cn").then(() => { if (live) setReady(true); });
    return () => { live = false; };
  }, []);
  if (!ready) return null;
  return <IntlProvider locale="zh-cn" defaultLocale="en" messages={mergedMessages("zh-cn")}>{children}</IntlProvider>;
}

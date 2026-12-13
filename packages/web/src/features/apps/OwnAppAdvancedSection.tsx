import { Button, Separator, Text, helperText } from "@botiverse/raft-ui";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useCallback, useId, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";

/**
 * The end of an App built here's Sign-in and permissions tab: what v33 E2
 * app-ff-signin doesn't draw (the agent manifest, setup after install, the
 * installation ID, posting as the App, the webhook) under one Advanced
 * heading, closed until it is opened. Closed, its fields stay mounted
 * (`hidden`), so a draft in them (the webhook's address) survives and the
 * tab's Save still sends them; a field the browser finds invalid on Save
 * opens it first (`invalid` doesn't bubble: caught on the way down), so the
 * browser can focus that field and say what's wrong instead of refusing the
 * Save without a word.
 *
 * Hand-rolled disclosure: raft-ui has no Collapsible yet (commissioned in
 * #proj-rui; ChannelMembers.tsx tracks it); a ghost Button with
 * `aria-expanded` and `aria-controls`, as the other disclosures here.
 */
export function OwnAppAdvancedSection({ children }: { children: ReactNode }) {
  const { formatMessage } = useIntl();
  const regionId = useId();
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  // A ref callback with its cleanup (React 19): the listener lives as long as the region.
  const watchInvalid = useCallback((node: HTMLDivElement) => {
    const openForInvalid = () => {
      if (!node.hidden) return;
      // Shown at once, before the browser focuses the field in this same validation pass (a render would come
      // too late); the state follows, so React renders it open too.
      node.hidden = false;
      setOpen(true);
    };
    node.addEventListener("invalid", openForInvalid, true);
    return () => node.removeEventListener("invalid", openForInvalid, true);
  }, []);
  return (
    <section className="flex flex-col gap-3" data-testid="own-app-advanced">
      <Separator />
      <div>
        <Button type="button" variant="ghost" size="md" className="-ms-2.5" onClick={toggle} aria-expanded={open} aria-controls={regionId} data-testid="own-app-advanced-toggle">
          {open ? <ChevronDown /> : <ChevronRight />}
          {formatMessage({ id: "apps.detail.own.advanced.title" })}
        </Button>
        <Text.Sans size="small" variant="muted" render={<p />}>
          {helperText(formatMessage({ id: "apps.detail.own.advanced.description" }), { why: "audience", about: "advanced app settings" })}
        </Text.Sans>
      </div>
      <div ref={watchInvalid} id={regionId} hidden={!open} className="flex flex-col gap-5 *:shrink-0" data-testid="own-app-advanced-body">
        {children}
      </div>
    </section>
  );
}

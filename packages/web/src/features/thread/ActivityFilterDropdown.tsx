import { Fragment } from "react";
import type { Ref } from "react";
import { useIntl } from "react-intl";
import { ChevronDown, ListFilter } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItemCount, DropdownMenuItemLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger, PickerTriggerButton } from "@botiverse/raft-ui";
import type { ActivityFilterChoice } from "../../store/activityFilterPreference";
import { ACTIVITY_FILTER_ICON, ACTIVITY_FILTER_LABEL_ID, ACTIVITY_FILTER_MENU } from "./activityFilterMenu";

/**
 * Activity's Filter button and its menu (task #172): the lists in their
 * groups, To answer only where to_answer_list is on (`flagged`), with its
 * count of cards waiting (#triage:#654).
 */
export function ActivityFilterDropdown({ activeFilter, onChange, toAnswerOn, toAnswerCount, triggerRef }: {
  activeFilter: ActivityFilterChoice;
  onChange: (value: unknown) => void;
  toAnswerOn: boolean;
  toAnswerCount: number;
  triggerRef: Ref<HTMLButtonElement>;
}) {
  const { formatMessage } = useIntl();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        ref={triggerRef}
        data-testid="inbox-filter-button"
        // Open, the outlined trigger takes its hover fill, like any
        // button whose popup is open (mockup s1-option-a).
        className="data-popup-open:bg-fill-medium"
        render={<PickerTriggerButton type="button" />}
      >
        <ListFilter aria-hidden data-icon="inline-start" />
        {formatMessage({ id: "thread.filter.button" })}
        <span data-picker-trigger-indicator="" aria-hidden="true">
          <ChevronDown />
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-label={formatMessage({ id: "thread.filter.ariaLabel" })} data-testid="inbox-filter-menu">
        <DropdownMenuRadioGroup value={activeFilter} onValueChange={onChange}>
          {ACTIVITY_FILTER_MENU.filter(({ flagged }) => !flagged || toAnswerOn).map(({ choice, separated }) => {
            const Icon = ACTIVITY_FILTER_ICON[choice];
            return (
              <Fragment key={choice}>
                {separated && <DropdownMenuSeparator />}
                <DropdownMenuRadioItem value={choice} data-testid={`inbox-filter-${choice}`}>
                  <Icon aria-hidden />
                  <DropdownMenuItemLabel>{formatMessage({ id: ACTIVITY_FILTER_LABEL_ID[choice] })}</DropdownMenuItemLabel>
                  {choice === "toAnswer" && toAnswerCount > 0 ? <DropdownMenuItemCount data-testid="inbox-filter-toAnswer-count">{toAnswerCount}</DropdownMenuItemCount> : null}
                </DropdownMenuRadioItem>
              </Fragment>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

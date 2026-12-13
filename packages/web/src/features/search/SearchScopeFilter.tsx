import { useCallback } from "react";
import { useIntl } from "react-intl";
import { AtSign } from "lucide-react";
import { ListToolbarTagFilter } from "../../components/ui/ListToolbarTagFilter";
import type { SearchScope } from "./searchGrouping";
import { getScopeOptionLabelId, SEARCH_SCOPE_OPTIONS } from "./searchLabels";

/**
 * The search's scope (Mentions me, Humans, Agents), a filter of several
 * values (Raft DS › TagFilter): a tag per scope with its ×; no search (three
 * values). Its name stays: the search's other filters keep theirs too.
 */
export function SearchScopeFilter({ scopes, onChange, open, onOpenChange }: {
  scopes: readonly SearchScope[];
  onChange: (scopes: SearchScope[]) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { formatMessage } = useIntl();
  const labelOf = useCallback((scope: SearchScope) => formatMessage({ id: getScopeOptionLabelId(scope) }), [formatMessage]);
  return (
    <ListToolbarTagFilter<SearchScope>
      name={formatMessage({ id: "search.scope" })}
      icon={<AtSign />}
      items={SEARCH_SCOPE_OPTIONS}
      value={scopes}
      onValueChange={onChange}
      labelOf={labelOf}
      open={open}
      onOpenChange={onOpenChange}
      labelOrder={null}
      testId="search-filter-scope"
    />
  );
}

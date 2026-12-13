import { Fragment } from "react";
import type { ReactNode } from "react";

/**
 * A button's label that names something whose name can be long ("Retry with
 * {model}", "Allow {App}"): the caller formats its message with the name as a
 * `min-w-0 truncate` element, and only that element gives up width (it ends
 * in "…"); the words around it stay whole in every locale's order. The button
 * is `min-w-0 max-w-full` (at most its row's width), and the full label is its
 * tooltip and its accessible name.
 */
export function NameTruncatingLabel({ parts }: { parts: ReactNode }) {
  return (
    <span className="flex min-w-0">
      {(Array.isArray(parts) ? parts : [parts]).map((part: ReactNode, index) => typeof part === "string"
        ? <span key={index} className="shrink-0 whitespace-pre">{part}</span>
        : <Fragment key={index}>{part}</Fragment>)}
    </span>
  );
}

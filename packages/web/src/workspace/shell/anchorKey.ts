/** Routes whose anchor is one entity, by its id: each channel, DM, App, agent, person and computer has its own tabs. */
const BY_ID: ReadonlySet<string> = new Set(["channel", "dm", "app", "agent", "human", "computer"]);

/**
 * The main anchor a route stands for (tabs-and-panes.md, Panes and columns):
 * tabs belong to it, and switching it swaps the whole set. A channel or a DM
 * by its id (`channel:<id>`, `dm:<id>`; a thread's or a message's address in
 * it is the same anchor), an App's page by its client id (`app:<clientId>`),
 * an agent's, a person's or a computer's page by its id (`agent:<id>`,
 * `human:<id>`, `computer:<id>`, the legacy `machine/<id>` included; their
 * lists without an id are `agent`…),
 * and any other main route by its first segment (`tasks`, `activity`,
 * `members`, `artifacts`…; the server's home is `home`). Null outside a
 * server's routes. Read from `backgroundLocation ?? location`, as MainLayout's
 * main column is.
 */
export function anchorKeyOf(pathname: string): string | null {
  const match = /^\/s\/[^/]+(?:\/(.*))?$/.exec(pathname);
  if (!match) return null;
  const parts = (match[1] ?? "").split("/").filter(Boolean);
  const [first, second] = parts;
  if (!first) return "home";
  let id: string | undefined;
  try {
    id = second === undefined ? undefined : decodeURIComponent(second);
  } catch {
    return null;
  }
  // The legacy `machine/:id` address is a computer's page too: one anchor per computer, whichever address reached it.
  const kind = first === "machine" ? "computer" : first;
  if (BY_ID.has(kind)) return id ? `${kind}:${id}` : kind;
  return first;
}

/**
 * A site's domain where Raft says which site a page is on (the built-in browser's address, a page's head). Too long
 * for its room, it loses its START: the end says whose site it is, and "accounts.google.com.….evil.example" with its
 * end cut off would read as Google. The right-to-left box puts the ellipsis at the start; the <bdi> keeps the domain
 * itself (and text selected from it) left to right.
 */
export function SiteDomain({ host, className = "" }: { host: string; className?: string }) {
  return (
    <span className={`block min-w-0 truncate text-left [direction:rtl] ${className}`} data-testid="site-domain">
      <bdi dir="ltr">{host}</bdi>
    </span>
  );
}

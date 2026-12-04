/**
 * The task conversation bar's name, shared by the loaded bar and its loading
 * placeholder so the placeholder is the loaded bar's size and follows it: on a
 * desktop one line (a 44px head), the label then the ref after it; on a phone
 * the ref over the label (reversed: the label leads the DOM, so focus follows
 * the desktop's reading order).
 */
export const BAR_NAME_CLASS = "@container flex min-w-0 flex-1 flex-col-reverse md:pointer-fine:flex-row md:pointer-fine:items-baseline md:pointer-fine:gap-2";
export const BAR_REF_CLASS = "truncate font-mono text-mono-meta text-foreground-muted md:pointer-fine:shrink-[1000]";
export const BAR_LABEL_CLASS = "truncate text-subhead font-bold";

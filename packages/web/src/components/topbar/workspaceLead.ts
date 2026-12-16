// Where the top bar's workspace button starts, so that the avatar inside it is
// centred on the rail's icons (the line the rail items' centres sit on).
//
// raft-ui's AppRail root is `w-(--rail-width) border-r ... items-center`: a
// border-box column whose 1px seam is on its right, its items flex-centred in
// what is left. So the items' centre line is (rail-width - 1px) / 2 from the
// window's left edge (28px on the touch rail, 57/40; 24px on the short one,
// 49/36), as raft-ui's own web-top-bar recipe writes it. The button holds the
// avatar after its own border and padding, so it starts one border, one padding
// and one avatar radius short of that line. Written in the rail's CSS
// variables, so it holds at every rail width.
//
// The width is the one the rail is drawn at: `--rail-width`, except in a window
// shorter than 600px, where AppRail switches itself to `--rail-width-short` with
// its own media class (the token only follows with a mouse, so a touch screen
// held sideways would otherwise read 57 for a 49px rail). The bar mirrors that
// switch in --topbar-rail-width, on its root, since both side regions' flex
// bases (edgeBalance) read the start.
//
// On the short rail that start is -1px. Padding cannot go below 0, so the
// region's padding takes the part at or above 0 and the button slot a negative
// margin for the part below; together they add up to the start exactly.

/** raft-ui Button's border (`border-[1.5px]`, transparent on-frame): the padding sits inside it. */
export const WORKSPACE_BUTTON_BORDER_PX = 1.5;
/** raft-ui WorkspaceButton (Button `on-frame` md): `px-2.5`. */
export const WORKSPACE_BUTTON_PAD_PX = 10;
/** The avatar in the button: AvatarSlot `compact-row`, raft-ui Avatar `sm` (`size-[27px]`). */
export const WORKSPACE_AVATAR_PX = 27;

/** The bar root's classes: --topbar-rail-width, the rail's drawn width (raft-ui AppRail root's `w-` classes). */
export const TOPBAR_RAIL_WIDTH_CLASS = "[--topbar-rail-width:var(--rail-width)] [@media(max-height:600px)]:[--topbar-rail-width:var(--rail-width-short)]";
/** The rail icons' centre line, from the window's left edge. */
export const RAIL_CENTER = "((var(--topbar-rail-width) - 1px) / 2)";
/** Where the workspace button starts, from the window's left edge; below 0 on the short rail. */
export const WORKSPACE_BUTTON_START = `(${RAIL_CENTER} - ${WORKSPACE_BUTTON_BORDER_PX + WORKSPACE_BUTTON_PAD_PX}px - ${WORKSPACE_AVATAR_PX}px / 2)`;
/** The left region's padding: the button's start where it is at or above 0. */
export const WORKSPACE_LEAD_PAD = `max(0px, ${WORKSPACE_BUTTON_START})`;
/** The button slot's left margin: the rest of the start below 0 (0 or negative). */
export const WORKSPACE_LEAD_PULL = `min(0px, ${WORKSPACE_BUTTON_START})`;

/**
 * An agent DM's name row: the name, then AgentDMStatus (and Sign in), on the name's baseline (#17653). ChatPanel
 * lays the row out with it, and so does the visual-testing case that draws the row, so the case cannot drift from
 * the head again (it had kept `items-center`, and its status stood 1.3px above the name: #proj-raft-ui:#336).
 */
export const AGENT_DM_NAME_ROW = "flex min-w-0 flex-1 items-baseline gap-2";

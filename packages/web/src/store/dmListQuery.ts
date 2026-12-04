/**
 * How the web asks for the DM list, everywhere it does (channelStore's two
 * reads and the boot script's, whose answer the first of them takes: the URL
 * has to be the same). `include=lounges` asks for the Lounges of agents this
 * person has no DM with beside the DMs (readDmListAnswer, agentLoungeRequests):
 * the answer is then an object, where a server without the parameter still
 * answers the bare array of DMs. No imports: the Vite config loads the boot
 * script's module.
 */
export const DM_LIST_PARAMS = { include: "lounges" } as const;

/** The DM list's path with its query, as the boot script sends it. */
export const DM_LIST_PATH = `/channels/dm?include=${DM_LIST_PARAMS.include}`;

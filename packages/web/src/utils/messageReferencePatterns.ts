import {
  createRaftChannelRefRegex,
  createRaftChannelTaskRefRegex,
  createRaftDmTaskRefRegex,
  createRaftChannelThreadRefRegex,
  createRaftDmRefRegex,
  createRaftDmThreadRefRegex,
  createRaftLoungeRefRegex,
  createRaftLoungeTaskRefRegex,
  createRaftLoungeThreadRefRegex,
  RAFT_REF_CHANNEL_NAME_PATTERN,
  RAFT_REF_MESSAGE_ID_PATTERN,
  RAFT_REF_USER_NAME_PATTERN,
  RAFT_REF_DM_PEER_PATTERN,
  RAFT_REF_THREAD_SHORT_ID_PATTERN,
} from "@botiverse/raft-shared";

// Web compatibility wrapper. Raft Ref grammar lives in @botiverse/raft-shared
// (`raftRefs`) so server mention extraction and web rendering cannot drift.

export const CHANNEL_REF_NAME_PATTERN = RAFT_REF_CHANNEL_NAME_PATTERN;
export const THREAD_SHORT_ID_PATTERN = RAFT_REF_THREAD_SHORT_ID_PATTERN;
export const DM_REF_PEER_PATTERN = RAFT_REF_DM_PEER_PATTERN;

export function createChannelThreadRefRegex(): RegExp {
  return createRaftChannelThreadRefRegex();
}

export function createChannelRefRegex(): RegExp {
  return createRaftChannelRefRegex();
}

export function createDmThreadRefRegex(): RegExp {
  return createRaftDmThreadRefRegex();
}

export function createDmRefRegex(): RegExp {
  return createRaftDmRefRegex();
}

export function createChannelTaskRefRegex(): RegExp {
  return createRaftChannelTaskRefRegex();
}

export function createDmTaskRefRegex(): RegExp {
  return createRaftDmTaskRefRegex();
}

export function createLoungeThreadRefRegex(): RegExp {
  return createRaftLoungeThreadRefRegex();
}

export function createLoungeRefRegex(): RegExp {
  return createRaftLoungeRefRegex();
}

export function createLoungeTaskRefRegex(): RegExp {
  return createRaftLoungeTaskRefRegex();
}

/**
 * A message ref in a Lounge written in running text, `lounge:@agent msg=<id>`
 * or `lounge:@agent:<short> msg=<id>` (the form the server prints for one).
 * The shared in-text detection stops at the Lounge and thread forms, so this
 * one is spelled here from the shared grammar constants, as `#channel msg=`
 * is in shared. Groups: agent, thread short id (optional), message id.
 */
export function createLoungeMessageRefRegex(): RegExp {
  return new RegExp(
    `lounge:@(${RAFT_REF_USER_NAME_PATTERN})(?::(${RAFT_REF_THREAD_SHORT_ID_PATTERN}))?\\s+msg=(${RAFT_REF_MESSAGE_ID_PATTERN})`,
    "giu",
  );
}

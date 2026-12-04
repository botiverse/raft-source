/**
 * #wg-rbac:#133 rule 2: the answer to a removal that took out only the
 * removing server's side of a person's joint channel membership
 * (ChannelMemberRemoval.stillInChannelThrough), so the admin does not think
 * the person is gone. One sentence for the web route and the agent API.
 */
export function stillInChannelThroughText(personName: string, servers: ReadonlyArray<{ name: string }>): string {
  const names = servers.map((server) => server.name);
  const list = names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${personName} is still in the channel through ${list}. Only your server's side of their membership was removed.`;
}

/** The response field of such a removal: the servers and the sentence. */
export function stillInChannelBody(personName: string, servers: ReadonlyArray<{ id: string; name: string }> | undefined) {
  if (!servers?.length) return {};
  return {
    stillInChannel: {
      through: servers.map((server) => ({ id: server.id, name: server.name })),
      text: stillInChannelThroughText(personName, servers),
    },
  };
}

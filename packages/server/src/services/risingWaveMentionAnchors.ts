// The serving page contains visible local IDs, never the hidden storage
// channel. Thread/task projections don't have a channelType on that page.
// Resolve those and unknown types conservatively, even for an ordinary parent.
export function mentionAnchorQuery(
  userId: string,
  targets: readonly { targetId: string; doneThroughSeq: bigint; channelType: string | null | undefined }[],
) {
  const values: (string | string[])[] = [
    userId,
    targets.map(t => t.targetId),
    targets.map(t => t.doneThroughSeq.toString()),
    targets.reduce((min, t) => t.doneThroughSeq < min ? t.doneThroughSeq : min, targets[0]!.doneThroughSeq).toString(),
  ];
  const direct: string[] = [];
  const projected: string[] = [];
  for (const { targetId, channelType } of targets) {
    // A subquery over unnest alone leaves RW scanning every mention of
    // the user. Bind the page IDs as individual scan keys as well.
    const key = `$${values.push(targetId)}::varchar`;
    if (channelType === "channel" || channelType === "private" || channelType === "dm") direct.push(key);
    else projected.push(key);
  }

  const ctes = [`req AS (
    SELECT t.target_id, ($3::bigint[])[CAST(t.ord AS INT)] AS done_through_seq
    FROM unnest($2::varchar[]) WITH ORDINALITY AS t(target_id, ord)
  )`];
  const branches: string[] = [];
  const mentions = `m.target_type = 'user' AND m.target_id = $1
      AND (m.notifiable_at_send OR m.notified_at IS NOT NULL)
      AND m.message_seq > $4::bigint AND m.message_seq > t.done_through_seq`;
  if (direct.length) {
    branches.push(`SELECT t.target_id, first_value(m.message_id ORDER BY m.message_seq) AS message_id
    FROM req t JOIN rw_message_mentions_v2 m ON m.channel_id = t.target_id
    WHERE ${mentions} AND m.channel_id IN (${direct.join(", ")})
    GROUP BY t.target_id`);
  }
  if (projected.length) {
    const ids = projected.join(", ");
    // The local projection and the canonical channel are both valid
    // mention sources, as are active siblings. Emit canonical once, on
    // the requested projection's row. Without an active joint use self.
    ctes.push(`active AS (
      SELECT s.local_channel_id, j.id, j.canonical_channel_id
      FROM rw_joint_channel_servers s
      JOIN rw_joint_channels j ON j.id = s.joint_channel_id AND j.status = 'active'
      WHERE s.status = 'active' AND s.local_channel_id IN (${ids})
    )`, `sources AS (
      SELECT r.target_id, r.done_through_seq,
        unnest(ARRAY[COALESCE(sibling.local_channel_id, r.target_id),
          CASE WHEN sibling.local_channel_id = r.target_id THEN p.canonical_channel_id END]) AS channel_id
      FROM req r LEFT JOIN active p ON p.local_channel_id = r.target_id
      LEFT JOIN rw_joint_channel_servers sibling ON sibling.joint_channel_id = p.id AND sibling.status = 'active'
      WHERE r.target_id IN (${ids})
    )`);
    branches.push(`SELECT t.target_id, first_value(m.message_id ORDER BY m.message_seq) AS message_id
    FROM sources t JOIN rw_message_mentions_v2 m ON m.channel_id = t.channel_id
    WHERE ${mentions}
    GROUP BY t.target_id`);
  }
  return { text: `WITH ${ctes.join(",\n")}\n${branches.join("\nUNION ALL\n")}`, values };
}

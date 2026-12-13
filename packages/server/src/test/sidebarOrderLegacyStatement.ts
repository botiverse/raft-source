import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { sqlUuidOrNull } from "../db/sqlUuid";

/**
 * The sanitized sidebar-order statement as it was before the visible-channel
 * CTE (serverService sanitizedMemberSidebarOrderSql): the member channel
 * predicate inlined once per array (channelOrder, pinnedChannelIds,
 * pinnedOrder). Kept only as the parity reference for
 * sidebarOrderVisibleCte.parity.test.ts; never used by the server.
 */
export function legacySanitizedMemberSidebarOrderSql(serverId: string, userId: string, sidebarMember: SQLWrapper): SQL {
  const sidebarElementUuid = sqlUuidOrNull(sql.raw("e.id"));
  return sql`
    SELECT
      COALESCE((
        SELECT array_agg(id ORDER BY ord)
        FROM json_array_elements_text(COALESCE(sm.sidebar_channel_order, '[]'::json)) WITH ORDINALITY e(id, ord)
        CROSS JOIN LATERAL (SELECT ${sidebarElementUuid} AS uid) e_uuid
        WHERE EXISTS (
          SELECT 1
          FROM channels c
          WHERE c.id = e_uuid.uid
            AND c.server_id = ${serverId}
            AND (
              c.type = 'channel'
              OR (
                c.type IN ('private', 'joint')
                AND ${sidebarMember}
              )
            )
            AND c.deleted_at IS NULL
            AND c.archived_at IS NULL
        )
      ), ARRAY[]::text[]) AS "channelOrder",
      COALESCE((
        SELECT array_agg(id ORDER BY ord)
        FROM json_array_elements_text(COALESCE(sm.sidebar_agent_order, '[]'::json)) WITH ORDINALITY e(id, ord)
        CROSS JOIN LATERAL (SELECT ${sidebarElementUuid} AS uid) e_uuid
        WHERE EXISTS (
          SELECT 1
          FROM agents a
          WHERE a.id = e_uuid.uid
            AND a.server_id = ${serverId}
            AND a.deleted_at IS NULL
        )
      ), ARRAY[]::text[]) AS "agentOrder",
      COALESCE((
        SELECT array_agg(id ORDER BY ord)
        FROM json_array_elements_text(COALESCE(sm.sidebar_dm_order, '[]'::json)) WITH ORDINALITY e(id, ord)
        CROSS JOIN LATERAL (SELECT ${sidebarElementUuid} AS uid) e_uuid
        WHERE EXISTS (
          SELECT 1
          FROM channels c
          INNER JOIN channel_humans ch
            ON ch.channel_id = c.id
           AND ch.user_id = ${userId}
          WHERE c.id = e_uuid.uid
            AND c.server_id = ${serverId}
            AND c.type = 'dm'
        )
      ), ARRAY[]::text[]) AS "dmOrder",
      COALESCE(sm.sidebar_channel_sort_mode, 'manual') AS "channelSortMode",
      COALESCE(sm.sidebar_joint_channel_sort_mode, 'manual') AS "jointChannelSortMode",
      COALESCE(sm.sidebar_dm_sort_mode, 'manual') AS "dmSortMode",
      COALESCE(sm.sidebar_pinned_sort_mode, 'manual') AS "pinnedSortMode",
      sm.pinned_refs AS "pinned",
      COALESCE((
        SELECT array_agg(id ORDER BY ord)
        FROM json_array_elements_text(COALESCE(sm.pinned_channel_ids, '[]'::json)) WITH ORDINALITY e(id, ord)
        CROSS JOIN LATERAL (SELECT ${sidebarElementUuid} AS uid) e_uuid
        WHERE EXISTS (
          SELECT 1
          FROM channels c
          WHERE c.id = e_uuid.uid
            AND c.server_id = ${serverId}
            AND (
              c.type = 'channel'
              OR (
                c.type IN ('private', 'joint')
                AND ${sidebarMember}
              )
            )
            AND c.deleted_at IS NULL
            AND c.archived_at IS NULL
        )
        OR EXISTS (
          SELECT 1
          FROM channels c
          INNER JOIN channel_humans ch
            ON ch.channel_id = c.id
           AND ch.user_id = ${userId}
          WHERE c.id = e_uuid.uid
            AND c.server_id = ${serverId}
            AND c.type = 'dm'
        )
      ), ARRAY[]::text[]) AS "pinnedChannelIds",
      COALESCE((
        SELECT array_agg(id ORDER BY ord)
        FROM json_array_elements_text(COALESCE(sm.pinned_agent_ids, '[]'::json)) WITH ORDINALITY e(id, ord)
        CROSS JOIN LATERAL (SELECT ${sidebarElementUuid} AS uid) e_uuid
        WHERE EXISTS (
          SELECT 1
          FROM agents a
          WHERE a.id = e_uuid.uid
            AND a.server_id = ${serverId}
            AND a.deleted_at IS NULL
        )
      ), ARRAY[]::text[]) AS "pinnedAgentIds",
      COALESCE((
        SELECT array_agg(id ORDER BY ord)
        FROM json_array_elements_text(COALESCE(sm.pinned_order, '[]'::json)) WITH ORDINALITY e(id, ord)
        CROSS JOIN LATERAL (SELECT ${sidebarElementUuid} AS uid) e_uuid
        WHERE EXISTS (
          SELECT 1
          FROM channels c
          WHERE c.id = e_uuid.uid
            AND c.server_id = ${serverId}
            AND (
              c.type = 'channel'
              OR (
                c.type IN ('private', 'joint')
                AND ${sidebarMember}
              )
            )
            AND c.deleted_at IS NULL
            AND c.archived_at IS NULL
        )
        OR EXISTS (
          SELECT 1
          FROM channels c
          INNER JOIN channel_humans ch
            ON ch.channel_id = c.id
           AND ch.user_id = ${userId}
          WHERE c.id = e_uuid.uid
            AND c.server_id = ${serverId}
            AND c.type = 'dm'
        )
        OR EXISTS (
          SELECT 1
          FROM agents a
          WHERE a.id = e_uuid.uid
            AND a.server_id = ${serverId}
            AND a.deleted_at IS NULL
        )
      ), ARRAY[]::text[]) AS "pinnedOrder",
      COALESCE((
        SELECT array_agg(id ORDER BY ord)
        FROM json_array_elements_text(COALESCE(sm.hidden_dm_ids, '[]'::json)) WITH ORDINALITY e(id, ord)
        CROSS JOIN LATERAL (SELECT ${sidebarElementUuid} AS uid) e_uuid
        WHERE EXISTS (
          SELECT 1
          FROM channels c
          INNER JOIN channel_humans ch
            ON ch.channel_id = c.id
           AND ch.user_id = ${userId}
          WHERE c.id = e_uuid.uid
            AND c.server_id = ${serverId}
            AND c.type = 'dm'
        )
        -- A closed agent lounge (#proj-chat:30a58e4d), while it lasts: its
        -- channel and agent are not gone. Who may read it is applied by
        -- the caller (hydrateSidebarPinnedResponse); closing never joins.
        OR EXISTS (
          SELECT 1
          FROM agent_lounges l
          INNER JOIN channels c ON c.id = l.channel_id
          INNER JOIN agents a ON a.id = l.agent_id
          WHERE l.channel_id = e_uuid.uid
            AND l.server_id = ${serverId}
            AND c.server_id = ${serverId}
            AND c.deleted_at IS NULL
            AND c.archived_at IS NULL
            AND a.deleted_at IS NULL
        )
      ), ARRAY[]::text[]) AS "hiddenDmIds",
      COALESCE((
        SELECT array_agg(id ORDER BY ord)
        FROM json_array_elements_text(COALESCE(sm.channel_panel_tab_order, '[]'::json)) WITH ORDINALITY e(id, ord)
        WHERE e.id = ANY(ARRAY['chat', 'tasks', 'files']::text[])
      ), ARRAY[]::text[]) AS "channelPanelTabOrder",
      COALESCE((
        SELECT array_agg(id ORDER BY ord)
        FROM json_array_elements_text(COALESCE(sm.agent_panel_tab_order, '[]'::json)) WITH ORDINALITY e(id, ord)
        WHERE e.id = ANY(ARRAY['profile', 'chat', 'dms', 'reminders', 'workspace', 'integrations', 'activity', 'usage']::text[])
      ), ARRAY[]::text[]) AS "agentPanelTabOrder",
      COALESCE(sm.pinned_version, 0) AS "pinnedVersion"
      ,COALESCE(sm.sidebar_custom_sections, '[]'::json) AS "customSections"
      ,COALESCE(sm.sidebar_section_order, '[]'::json) AS "sectionOrder"
      ,COALESCE(sm.sidebar_section_placements, '[]'::json) AS "sectionPlacements"
      ,COALESCE(sm.sidebar_sections_version, 0) AS "sectionsVersion"
      ,sm.channel_side_layout AS "channelSideLayout"
    FROM server_members sm
    INNER JOIN servers s
      ON s.id = sm.server_id
     AND s.deleted_at IS NULL
    WHERE sm.server_id = ${serverId}
      AND sm.user_id = ${userId}
  `;
}

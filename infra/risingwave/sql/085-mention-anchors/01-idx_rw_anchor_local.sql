-- Self-hosted only. Resolve active local projections on the requested page.
CREATE INDEX idx_rw_anchor_local
  ON rw_joint_channel_servers (local_channel_id)
  INCLUDE (joint_channel_id, status)
  DISTRIBUTED BY (local_channel_id);

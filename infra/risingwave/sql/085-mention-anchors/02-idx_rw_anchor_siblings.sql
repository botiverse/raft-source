-- Self-hosted only. Fetch the active siblings of each requested joint.
CREATE INDEX idx_rw_anchor_siblings
  ON rw_joint_channel_servers (joint_channel_id)
  INCLUDE (local_channel_id, status)
  DISTRIBUTED BY (joint_channel_id);

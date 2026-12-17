-- Keep operator-only records distinct from John's existing manual initiation history.
ALTER TABLE board_audit_events DROP CONSTRAINT board_audit_events_event_type_check;
ALTER TABLE board_audit_events ADD CONSTRAINT board_audit_events_event_type_check CHECK (
  event_type IN (
    'xo_lease_acquired','xo_lease_acquire_rejected','xo_lease_renewed',
    'xo_lease_renew_rejected','xo_lease_released','xo_lease_release_rejected',
    'board_recipient_resolved','board_recipient_deferred','canonical_motion_frozen',
    'canonical_approval_accepted','canonical_approval_rejected',
    'motion_notification_enqueued','motion_notification_deduplicated',
    'board_alias_resolved','board_petition_delivered',
    'execution_claim_authority_rejected','manual_initiation_recorded',
    'ce_scope_approval_recorded','ce_scope_approval_revoked','ce_scope_approval_rejected',
    'operator_merge_authorized','operator_merge_revoked','operator_merge_reserved',
    'operator_merge_verified','operator_merge_outcome'
  )
);

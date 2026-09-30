export type WiseDraftErrorCode =
  | "invalid_params"
  | "saved_recipient_not_found"
  | "wise_profile_not_found"
  | "wise_source_balance_not_found"
  | "wise_source_balance_ambiguous"
  | "wise_corridor_not_allowed"
  | "wise_recipient_ambiguous"
  | "wise_recipient_details_required"
  | "wise_transfer_details_required"
  | "wise_recipient_outcome_unknown"
  | "wise_quote_invalid"
  | "wise_quote_fee_exceeded"
  | "idempotency_conflict"
  | "draft_creation_in_progress"
  | "wise_draft_outcome_unknown"
  | "wise_auth_unavailable"
  | "rate_limited"
  | "wise_provider_error"
  | "wise_draft_verification_failed";

export class WiseDraftError extends Error {
  constructor(
    public readonly code: WiseDraftErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'WiseDraftError';
  }
}

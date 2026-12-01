/**
 * Maintenance freeze for answering. The Host publishes no push
 * event for its lifecycle state; the Client enters the frozen presentation only
 * when a submission returns `maintenance/paused`, and never polls
 * `/api/lifecycle/status`. Kept as the single decision point so a later status
 * source edits one place.
 */

/** A question submission refused by the Host, carrying its Remote error code. */
export class QuestionSubmitError extends Error {
  override readonly name = 'QuestionSubmitError'

  /**
   * @param code - structured Remote error code.
   * @param message - Host diagnostic text (shown only where raw text already shows).
   */
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

/**
 * Whether a submission failure means the Host is in a maintenance pause.
 * @param cause - the rejected submission's reason.
 * @returns true for `maintenance/paused`.
 */
export function isMaintenancePaused(cause: unknown): boolean {
  return cause instanceof QuestionSubmitError && cause.code === 'maintenance/paused'
}

/** How long the frozen presentation holds before the answer button re-arms for one more attempt. */
export const MAINTENANCE_REARM_MS = 30_000

/**
 * Autonomy gate for external writes (spec T4: "with approval above the
 * autonomy threshold").
 *
 * The in-app agent already refuses to move money above a threshold without a
 * human decision (`lib/ai/hitl/autonomy-policy.ts`, `DEFAULT_AUTONOMY_POLICY`:
 * `createTransaction`/`createTransfer` auto-approve below 100 major units).
 * The MCP server cannot poll that approval table — it must never touch the
 * database, only `/api/v1` — so it enforces the same threshold in-band: a
 * write at or above it is refused with a tool error until the caller passes
 * `approved: true`, which is the only honest way for an agent to say "the
 * human said yes" after asking.
 *
 * The number is deliberately mirrored rather than imported: `mcp/` is a
 * standalone package and cannot reach into the Next.js app. The parity test in
 * `tests/node/mcp/tools.test.ts` fails if the two ever disagree.
 */

/** Major units, matching the v1 write surface (`amountMajor`). */
export const DEFAULT_APPROVAL_THRESHOLD_MAJOR = 100;

export class ApprovalRequiredError extends Error {
  readonly actionType: string;
  readonly amountMajor: number;
  readonly thresholdMajor: number;

  constructor(actionType: string, amountMajor: number, thresholdMajor: number) {
    super(
      `Approval required: ${actionType} of ${amountMajor} is at or above the ${thresholdMajor} autonomy threshold (major units). Ask the user to approve it, then retry with approved: true and the same idempotencyKey.`
    );
    this.name = 'ApprovalRequiredError';
    this.actionType = actionType;
    this.amountMajor = amountMajor;
    this.thresholdMajor = thresholdMajor;
  }
}

/** True when the amount needs a human decision before it is sent. */
export function requiresApproval(
  amountMajor: number,
  thresholdMajor: number = DEFAULT_APPROVAL_THRESHOLD_MAJOR
): boolean {
  return Math.abs(amountMajor) >= thresholdMajor;
}

/** Throws unless the caller confirmed an amount above the threshold. */
export function assertWithinAutonomy(options: {
  actionType: string;
  amountMajor: number;
  approved: boolean;
  thresholdMajor?: number;
}): void {
  const thresholdMajor =
    options.thresholdMajor ?? DEFAULT_APPROVAL_THRESHOLD_MAJOR;

  if (options.approved) return;
  if (!requiresApproval(options.amountMajor, thresholdMajor)) return;

  throw new ApprovalRequiredError(
    options.actionType,
    options.amountMajor,
    thresholdMajor
  );
}

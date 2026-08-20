import {
  paymentLinkCommandSchema,
  type PaymentLinkCommand,
  type PaymentLinkCreationOutcome,
} from "./domain.js";

const IDEMPOTENCY_RETRY_WINDOW_MS = 23 * 60 * 60 * 1_000;

export interface StoredPaymentLinkOperation {
  command: PaymentLinkCommand;
  attempted: boolean;
  retryUntilMs: number;
  outcome?: PaymentLinkCreationOutcome;
}

export interface PaymentLinkOperationStore {
  withOperationLock<T>(
    operationId: string,
    operation: () => Promise<T>,
  ): Promise<T>;
  loadOrCreate(
    command: PaymentLinkCommand,
    retryUntilMs: number,
  ): Promise<StoredPaymentLinkOperation>;
  recordOutcome(
    operationId: string,
    outcome: PaymentLinkCreationOutcome,
  ): Promise<void>;
  markAttempted(operationId: string): Promise<void>;
}

export type PaymentLinkReconciliationOutcome =
  | PaymentLinkCreationOutcome
  | { status: "not_found" };

export interface PaymentLinkCreator {
  create(command: PaymentLinkCommand): Promise<PaymentLinkCreationOutcome>;
  reconcile(
    command: PaymentLinkCommand,
  ): Promise<PaymentLinkReconciliationOutcome>;
}

function sameCommand(
  left: PaymentLinkCommand,
  right: PaymentLinkCommand,
): boolean {
  return (
    left.operationId === right.operationId &&
    left.idempotencyKey === right.idempotencyKey &&
    left.details.product === right.details.product &&
    left.details.amountDecimal === right.details.amountDecimal &&
    left.details.amountMinor === right.details.amountMinor &&
    left.details.currency === right.details.currency
  );
}

class PaymentLinkOperationConflictError extends Error {
  constructor() {
    super("The payment-link operation identity is already bound to other details.");
    this.name = "PaymentLinkOperationConflictError";
  }
}

export class PaymentLinkOperationService {
  constructor(
    private readonly store: PaymentLinkOperationStore,
    private readonly creator: PaymentLinkCreator,
    private readonly now: () => number = Date.now,
  ) {}

  async create(
    commandInput: PaymentLinkCommand,
  ): Promise<PaymentLinkCreationOutcome> {
    const command = paymentLinkCommandSchema.parse(commandInput);
    return await this.store.withOperationLock(command.operationId, async () => {
      const operation = await this.store.loadOrCreate(
        command,
        this.now() + IDEMPOTENCY_RETRY_WINDOW_MS,
      );
      if (!sameCommand(operation.command, command)) {
        throw new PaymentLinkOperationConflictError();
      }
      if (
        operation.outcome?.status === "created" ||
        operation.outcome?.status === "failed"
      ) {
        return operation.outcome;
      }
      if (operation.attempted) {
        const reconciliation = await this.creator.reconcile(command);
        if (reconciliation.status !== "not_found") {
          await this.store.recordOutcome(command.operationId, reconciliation);
          return reconciliation;
        }
      }
      if (this.now() >= operation.retryUntilMs) {
        const outcome = {
          status: "failed",
          reason: "operator_required",
        } as const;
        await this.store.recordOutcome(command.operationId, outcome);
        return outcome;
      }

      await this.store.markAttempted(command.operationId);
      const outcome = await this.creator.create(command);
      await this.store.recordOutcome(command.operationId, outcome);
      return outcome;
    });
  }
}

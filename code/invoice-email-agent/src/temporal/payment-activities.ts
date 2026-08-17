import type { InvoiceEmailConfiguration } from "../config.js";
import type {
  FinanceDecisionSignal,
  JeffSubmissionView,
  PaymentRequestRevision,
  PaymentRequestState,
  PaymentRequestView,
  PaymentWorkflowInput,
  RequesterReplySignal,
} from "../domain.js";
import { stableIdentifier } from "../identifiers.js";
import type {
  GBrainInvoiceClient,
  InvoiceAgentClient,
} from "../service-clients.js";

interface PaymentDependencies {
  configuration: InvoiceEmailConfiguration;
  gbrain: GBrainInvoiceClient;
  invoiceAgent: InvoiceAgentClient;
}

type PaymentActor = {
  kind: "service" | "email_sender" | "telegram_employee" | "finance_approver" | "invoice_agent";
  reference: string;
  channel: "email" | "telegram" | "internal";
};

const MISSING_ITEM_LABELS: Readonly<Record<string, string>> = {
  supplierName: "supplier name",
  paymentRecipientName: "payment recipient name",
  amount: "invoice amount",
  currency: "invoice currency",
  paymentReference: "payment reference",
  invoiceAttachment: "invoice file as a PDF or supported image attachment",
};

function replySubject(subject: string): string {
  return /^re:/i.test(subject) ? subject : `Re: ${subject}`;
}

function financeDestination(configuration: InvoiceEmailConfiguration): string {
  return stableIdentifier("telegram", String(configuration.telegram.financeChatId));
}

function missingText(items: readonly string[]): string {
  return items.length === 0
    ? ""
    : `\n\nWe still need: ${items.map(item => MISSING_ITEM_LABELS[item] ?? item).join(", ")}. Please reply in this conversation with all available details.`;
}

function clarificationText(view: JeffSubmissionView): string {
  const questions = view.questions.map(item => item.question.trim()).filter(Boolean);
  return questions.length > 0
    ? `Thanks — we are reviewing your invoice. To continue, please answer: ${questions.join(" ")}`
    : `Thanks — we are reviewing your invoice.${missingText(view.missingItems)}`;
}

function requesterActor(reply: RequesterReplySignal): PaymentActor {
  return reply.channel === "email"
    ? {
        kind: "email_sender",
        reference: reply.actorReference,
        channel: "email",
      }
    : {
        kind: "telegram_employee",
        reference: reply.actorReference,
        channel: "telegram",
      };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").slice(-49)
    : [];
}

function workflowSafeView(view: JeffSubmissionView): JeffSubmissionView {
  return {
    schemaVersion: view.schemaVersion,
    submissionId: view.submissionId,
    paymentRequestId: view.paymentRequestId,
    revision: view.revision,
    state: view.state,
    nextAction: view.nextAction,
    missingItems: view.missingItems,
    questions: view.questions,
    providerOptions: view.providerOptions,
    messages: [],
    duplicate: view.duplicate,
  };
}

function requesterDelivery(
  request: PaymentRequestView,
  revision: PaymentRequestRevision,
  plainText: string,
): { destinationReference: string; payload: Record<string, unknown> } {
  const contractorConversation = revision.data.contractorConversationReference;
  const lastConversation = revision.data.lastRequesterConversationReference;
  const useContractor = revision.data.lastRequesterChannel === "email"
    && request.sourceChannel === "telegram"
    && typeof contractorConversation === "string"
    && lastConversation === contractorConversation;
  if (request.sourceChannel === "telegram" && !useContractor) {
    const chatId = revision.data.telegramChatId;
    if (typeof chatId !== "number" || !Number.isInteger(chatId)) {
      throw new Error("Telegram request has no stored chat.");
    }
    return {
      destinationReference: stableIdentifier("telegram", String(chatId)),
      payload: { channel: "telegram", chatId, text: plainText },
    };
  }
  const sourceInternetMessageId = revision.data.sourceInternetMessageReference;
  const subject = useContractor
    ? revision.data.contractorSubject
    : revision.data.sourceSubject;
  const threadId = useContractor
    ? contractorConversation
    : request.sourceConversationReference;
  const recipient = useContractor
    ? revision.data.contractorDestinationEmail
    : request.senderContact.replyTo ?? request.senderContact.email;
  const inReplyToInternetMessageId = useContractor
    ? revision.data.lastRequesterInternetMessageReference
      ?? revision.data.contractorInternetMessageReference
    : revision.data.lastRequesterInternetMessageReference
      ?? sourceInternetMessageId;
  if (
    (!useContractor && typeof sourceInternetMessageId !== "string")
    || typeof subject !== "string"
    || typeof threadId !== "string"
    || typeof recipient !== "string"
    || typeof inReplyToInternetMessageId !== "string"
  ) {
    throw new Error("Email request has incomplete conversation metadata.");
  }
  return {
    destinationReference: stableIdentifier("email", threadId),
    payload: {
      channel: "email",
      threadId,
      inReplyToInternetMessageId,
      recipient,
      subject: replySubject(subject),
      plainText,
    },
  };
}

function requestState(view: JeffSubmissionView): PaymentRequestState {
  if (view.state === "payment_sent") return "completed";
  if (view.state === "cancelled") return "cancelled";
  if (view.state === "awaiting_tax_form") return "awaiting_tax_form";
  if (view.state === "awaiting_recipient_approval") return "awaiting_recipient_approval";
  if (view.nextAction === "requester_clarification") return "awaiting_requester";
  if (view.nextAction === "finance_review") return "awaiting_finance_review";
  if (view.nextAction === "track_payment") return "placed_for_payment";
  if (view.nextAction === "operator") return "operator_required";
  return "awaiting_invoice_agent";
}

export function createPaymentActivities(dependencies: PaymentDependencies) {
  const enqueueRequester = async (
    input: PaymentWorkflowInput,
    purpose: string,
    idempotencyKey: string,
    text: string,
  ): Promise<void> => {
    const [request, revision] = await Promise.all([
      dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
      dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
    ]);
    const delivery = requesterDelivery(
      request,
      revision,
      `Reference: ${input.paymentRequestId}\n\n${text}`,
    );
    await dependencies.gbrain.enqueueNotification({
      paymentRequestId: input.paymentRequestId,
      idempotencyKey,
      category: "requester_notification",
      purpose,
      destinationReference: delivery.destinationReference,
      payload: delivery.payload,
    });
  };

  const enqueueFinance = async (
    input: PaymentWorkflowInput,
    purpose: string,
    idempotencyKey: string,
    text: string,
  ): Promise<void> => {
    await dependencies.gbrain.enqueueNotification({
      paymentRequestId: input.paymentRequestId,
      idempotencyKey,
      category: "finance_notification",
      purpose,
      destinationReference: financeDestination(dependencies.configuration),
      payload: {
        channel: "telegram",
        chatId: dependencies.configuration.telegram.financeChatId,
        text,
      },
    });
  };

  const project = async (
    input: PaymentWorkflowInput,
    view: JeffSubmissionView,
    options: {
      reason: string;
      actor?: PaymentActor;
      requesterReplyReference?: string;
      requesterChannel?: "email" | "telegram";
      requesterConversationReference?: string;
      requesterInternetMessageReference?: string;
      downstreamSubmitted?: boolean;
      suppressClarification?: boolean;
    },
  ): Promise<JeffSubmissionView> => {
    const [request, currentRevision] = await Promise.all([
      dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
      dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
    ]);
    const state = options.reason === "finance_reject" ? "rejected" : requestState(view);
    const terminalOutcome = state === "completed"
      ? "completed" as const
      : state === "cancelled"
        ? "cancelled" as const
        : state === "rejected"
          ? "rejected" as const
        : state === "operator_required"
          ? "operator_required" as const
          : undefined;
    const actor = options.actor ?? {
      kind: "invoice_agent",
      reference: dependencies.configuration.invoiceAgentProcessorClientId,
      channel: "internal",
    } as const;
    const requesterReplyReferences = options.requesterReplyReference
      ? [...new Set([
          ...stringList(currentRevision.data.requesterReplyReferences),
          options.requesterReplyReference,
        ])]
      : stringList(currentRevision.data.requesterReplyReferences);
    const revision = {
      ...currentRevision.data,
      schemaVersion: "1",
      reason: options.reason,
      submissionId: view.submissionId,
      submissionRevision: view.revision,
      nextAction: view.nextAction,
      missingItems: view.missingItems,
      ...(requesterReplyReferences.length > 0 ? { requesterReplyReferences } : {}),
      ...(options.downstreamSubmitted === undefined
        ? {}
        : { downstreamSubmitted: options.downstreamSubmitted }),
      ...(options.requesterReplyReference ? { reminderSchedule: null } : {}),
      ...(options.requesterChannel
        ? { lastRequesterChannel: options.requesterChannel }
        : {}),
      ...(options.requesterConversationReference
        ? { lastRequesterConversationReference: options.requesterConversationReference }
        : {}),
      ...(options.requesterInternetMessageReference
        ? { lastRequesterInternetMessageReference: options.requesterInternetMessageReference }
        : {}),
    };
    const alreadyAwaitingPayment = view.nextAction === "track_payment"
      && request.state === "awaiting_payment_status";
    const projectionAlreadyCurrent = (
      request.state === state || alreadyAwaitingPayment
    )
      && currentRevision.data.submissionId === view.submissionId
      && currentRevision.data.submissionRevision === view.revision
      && (
        options.downstreamSubmitted === undefined
        || currentRevision.data.downstreamSubmitted === options.downstreamSubmitted
      )
      && (
        !options.requesterReplyReference
        || requesterReplyReferences.includes(options.requesterReplyReference)
      );
    const projected = projectionAlreadyCurrent
      ? request
      : await dependencies.gbrain.appendPaymentRequest({
      requestId: input.paymentRequestId,
      expectedRevision: request.revision,
      idempotencyKey: stableIdentifier(
        "request_projection",
        view.submissionId,
        String(view.revision),
        state,
        options.reason,
        options.requesterReplyReference ?? "no_requester_reply",
      ),
      actor,
      state,
      missingItems: view.missingItems,
      revision,
      submissionId: view.submissionId,
      ...(state === "awaiting_finance_review"
        || state === "awaiting_tax_form"
        || state === "awaiting_recipient_approval"
        ? { reviewReference: stableIdentifier("review", input.paymentRequestId) }
        : {}),
      ...(terminalOutcome ? { terminalOutcome } : {}),
        });

    if (view.nextAction === "requester_clarification" && !options.suppressClarification) {
      await enqueueRequester(
        input,
        "clarification_required",
        stableIdentifier("notify", input.paymentRequestId, "clarification", String(view.revision)),
        clarificationText(view),
      );
    }
    if (view.nextAction === "finance_review") {
      const exactDecision = view.state === "awaiting_tax_form"
        ? "Provide or approve the required tax-form step in Invoice Agent."
        : view.state === "awaiting_recipient_approval"
          ? "Approve or reject the recipient step in Invoice Agent."
          : `Choose one draft provider: ${view.providerOptions.join(", ")}.`;
      await enqueueFinance(
        input,
        "finance_review",
        stableIdentifier("notify", input.paymentRequestId, "finance", String(view.revision)),
        [
          `Finance review: ${input.paymentRequestId}`,
          `State: ${view.state}`,
          `Concerns: ${view.missingItems.length > 0 ? view.missingItems.join(", ") : "none reported"}`,
          `Decision needed: ${exactDecision}`,
          "Use /process <request-id> <revolut|mercury|wise> or /reject <request-id>.",
        ].join("\n"),
      );
    }
    if (view.nextAction === "track_payment") {
      await enqueueRequester(
        input,
        "draft_placed",
        stableIdentifier("notify", input.paymentRequestId, "placed"),
        "Your invoice has been placed for payment as a bank draft. It has not yet been reported as paid.",
      );
      if (!alreadyAwaitingPayment) await dependencies.gbrain.appendPaymentRequest({
        requestId: input.paymentRequestId,
        expectedRevision: projected.revision,
        idempotencyKey: stableIdentifier(
          "request_projection",
          view.submissionId,
          String(view.revision),
          "awaiting_payment_status",
          options.reason,
        ),
        actor,
        state: "awaiting_payment_status",
        missingItems: view.missingItems,
        revision: {
          ...revision,
          reason: "draft_placement_recorded",
          nextAction: "track_payment",
        },
        submissionId: view.submissionId,
      });
    }
    if (view.state === "payment_sent") {
      await enqueueRequester(
        input,
        "payment_sent",
        stableIdentifier("notify", input.paymentRequestId, "payment_sent"),
        "Payment has now been reported as sent. Thank you.",
      );
    }
    if (view.nextAction === "operator") {
      await enqueueFinance(
        input,
        "operator_required",
        stableIdentifier("notify", input.paymentRequestId, "operator", String(view.revision)),
        `Operator action required for ${input.paymentRequestId}. State: ${view.state}. No payment status was inferred.`,
      );
    }
    return workflowSafeView(view);
  };

  const markReadyForSubmission = async (
    input: PaymentWorkflowInput,
    idempotencyReference: string,
    actor: PaymentActor,
  ) => {
    const [request, currentRevision] = await Promise.all([
      dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
      dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
    ]);
    return await dependencies.gbrain.appendPaymentRequest({
      requestId: input.paymentRequestId,
      expectedRevision: request.revision,
      idempotencyKey: stableIdentifier(
        "request_ready",
        input.paymentRequestId,
        idempotencyReference,
      ),
      actor,
      state: "ready_for_submission",
      missingItems: [],
      revision: {
        ...currentRevision.data,
        schemaVersion: "1",
        readiness: "invoice_prerequisites_collected",
      },
    });
  };

  const supplementalText = async (input: PaymentWorkflowInput): Promise<string | undefined> => {
    if (!input.supplementalPrivateObjectId) return undefined;
    return (await dependencies.gbrain.loadPrivateObject(
      input.supplementalPrivateObjectId,
      20_000,
    )).toString("utf8").slice(0, 20_000);
  };

  const submitInvoice = async (input: {
    workflow: PaymentWorkflowInput;
    submissionId: string;
    paymentRequestRevision: number;
    privateObjectId: string;
    mediaType: PaymentWorkflowInput["mediaType"];
    supplementalText?: string;
  }): Promise<JeffSubmissionView> => await dependencies.invoiceAgent.submit(
    input.submissionId,
    {
      schemaVersion: "1",
      paymentRequestId: input.workflow.paymentRequestId,
      paymentRequestRevision: input.paymentRequestRevision,
      idempotencyKey: stableIdentifier("invoice_submit", input.workflow.paymentRequestId),
      source: {
        kind: "private_object",
        privateObjectId: input.privateObjectId,
        mediaType: input.mediaType,
        ...(input.supplementalText ? { supplementalText: input.supplementalText } : {}),
      },
    },
  );

  return {
    async initializePaymentRequest(input: PaymentWorkflowInput): Promise<JeffSubmissionView> {
      await enqueueRequester(
        input,
        "receipt",
        stableIdentifier("notify", input.paymentRequestId, "receipt"),
        `Hi,\n\nWe received your invoice and will process it within five business days.${missingText(input.missingItems)}\n\nCIRQLE Finance`,
      );
      await dependencies.gbrain.registerStatusCallback({
        processorClientId: dependencies.configuration.invoiceAgentProcessorClientId,
        callbackReference: stableIdentifier("callback", dependencies.configuration.callback.publicUrl),
        signingKeyReference: dependencies.configuration.callback.signingKeyReference,
        enabled: true,
      });
      const proposedSubmissionId = stableIdentifier("submission", input.paymentRequestId);
      const resolved = await dependencies.gbrain.resolveSubmission({
        submissionId: proposedSubmissionId,
        callerRequestReference: input.paymentRequestId,
        paymentRequestReference: input.paymentRequestId,
        processorClientId: dependencies.configuration.invoiceAgentProcessorClientId,
        duplicateFingerprint: input.duplicateFingerprint,
        idempotencyKey: stableIdentifier("submission_resolve", input.paymentRequestId),
        revision: { schemaVersion: "1", sourcePrivateObjectReference: input.privateObjectId },
      });
      const submissionId = resolved.submission.submissionId;
      if (resolved.duplicate) {
        return await project(
          input,
          { ...(await dependencies.invoiceAgent.status(submissionId)), duplicate: true },
          { reason: "duplicate_resolved", downstreamSubmitted: true },
        );
      }
      if (!resolved.created && resolved.submission.state !== "received") {
        return await project(input, await dependencies.invoiceAgent.status(submissionId), {
          reason: "initialization_resumed",
          downstreamSubmitted: true,
        });
      }
      if (input.missingItems.length > 0) {
        const view: JeffSubmissionView = {
          schemaVersion: "1",
          submissionId,
          paymentRequestId: input.paymentRequestId,
          revision: resolved.submission.revision,
          state: "received",
          nextAction: "requester_clarification",
          missingItems: input.missingItems,
          questions: input.missingItems.map(field => ({
            field,
            question: `Please provide the ${MISSING_ITEM_LABELS[field] ?? field}.`,
          })),
          providerOptions: [],
          messages: [],
          duplicate: false,
        };
        return await project(input, view, {
          reason: "pre_submission_missing",
          downstreamSubmitted: false,
          suppressClarification: true,
          actor: {
            kind: "service",
            reference: dependencies.configuration.gbrain.clientId,
            channel: "internal",
          },
        });
      }
      const ready = await markReadyForSubmission(input, "initial", {
        kind: "service",
        reference: dependencies.configuration.gbrain.clientId,
        channel: "internal",
      });
      const initialSupplementalText = await supplementalText(input);
      const view = await submitInvoice({
        workflow: input,
        submissionId,
        paymentRequestRevision: ready.revision,
        privateObjectId: input.privateObjectId,
        mediaType: input.mediaType,
        ...(initialSupplementalText ? { supplementalText: initialSupplementalText } : {}),
      });
      return await project(input, view, {
        reason: "initialized",
        downstreamSubmitted: true,
      });
    },

    async answerRequester(
      input: PaymentWorkflowInput,
      submissionId: string,
      expectedRevision: number,
      reply: RequesterReplySignal,
    ): Promise<JeffSubmissionView> {
      const currentRevision = await dependencies.gbrain.getPaymentRequestRevision(
        input.paymentRequestId,
      );
      if (stringList(currentRevision.data.requesterReplyReferences).includes(reply.messageId)) {
        return workflowSafeView(await dependencies.invoiceAgent.status(submissionId));
      }
      const textObjectId = reply.mediaType === "text/plain"
        ? reply.privateObjectId
        : reply.supplementalPrivateObjectId;
      const text = textObjectId
        ? (await dependencies.gbrain.loadPrivateObject(textObjectId, 5_000)).toString("utf8")
        : "";
      const actor = requesterActor(reply);
      let view: JeffSubmissionView;
      if (currentRevision.data.downstreamSubmitted === false) {
        if (input.missingItems.includes("invoiceAttachment") && reply.mediaType === "text/plain") {
          return await project(input, {
            schemaVersion: "1",
            submissionId,
            paymentRequestId: input.paymentRequestId,
            revision: expectedRevision,
            state: "received",
            nextAction: "requester_clarification",
            missingItems: ["invoiceAttachment"],
            questions: [{
              field: "invoiceAttachment",
              question: "Please attach the invoice as a PDF or supported image.",
            }],
            providerOptions: [],
            messages: [],
            duplicate: false,
          }, {
            reason: "linked_invoice_attachment_still_missing",
            actor,
            requesterReplyReference: reply.messageId,
            requesterChannel: reply.channel,
            ...(reply.conversationReference
              ? { requesterConversationReference: reply.conversationReference }
              : {}),
            ...(reply.internetMessageReference
              ? { requesterInternetMessageReference: reply.internetMessageReference }
              : {}),
            downstreamSubmitted: false,
          });
        }
        const ready = await markReadyForSubmission(input, reply.messageId, actor);
        if (reply.mediaType !== "text/plain") {
          view = await submitInvoice({
            workflow: input,
            submissionId,
            paymentRequestRevision: ready.revision,
            privateObjectId: reply.privateObjectId,
            mediaType: reply.mediaType,
            ...(text ? { supplementalText: text.slice(0, 20_000) } : {}),
          });
        } else if (input.mediaType === "text/plain") {
          const original = (await dependencies.gbrain.loadPrivateObject(
            input.privateObjectId,
            100_000,
          )).toString("utf8");
          const combined = [
            "Original invoice request (untrusted):",
            original.slice(0, 90_000),
            "Requester follow-up (untrusted):",
            text,
          ].join("\n\n");
          const privateObjectId = stableIdentifier(
            "private",
            "requester_combined",
            input.paymentRequestId,
            reply.messageId,
          );
          await dependencies.gbrain.savePrivateObject({
            privateObjectId,
            idempotencyKey: stableIdentifier("private_write", privateObjectId),
            readerClientId: dependencies.configuration.invoiceAgentProcessorClientId,
            mediaType: "text/plain",
            bytes: Buffer.from(combined, "utf8"),
          });
          view = await submitInvoice({
            workflow: input,
            submissionId,
            paymentRequestRevision: ready.revision,
            privateObjectId,
            mediaType: "text/plain",
          });
        } else {
          const originalSupplemental = await supplementalText(input);
          view = await submitInvoice({
            workflow: input,
            submissionId,
            paymentRequestRevision: ready.revision,
            privateObjectId: input.privateObjectId,
            mediaType: input.mediaType,
            supplementalText: [originalSupplemental, text]
              .filter((value): value is string => Boolean(value))
              .join("\n\n")
              .slice(0, 20_000),
          });
        }
      } else {
        if (!text) throw new Error("A downstream clarification requires text.");
        view = await dependencies.invoiceAgent.answer(submissionId, {
          schemaVersion: "1",
          expectedRevision,
          idempotencyKey: reply.idempotencyKey,
          text,
        });
      }
      return await project(input, view, {
        reason: "requester_reply",
        actor,
        requesterReplyReference: reply.messageId,
        requesterChannel: reply.channel,
        ...(reply.conversationReference
          ? { requesterConversationReference: reply.conversationReference }
          : {}),
        ...(reply.internetMessageReference
          ? { requesterInternetMessageReference: reply.internetMessageReference }
          : {}),
        downstreamSubmitted: true,
      });
    },

    async applyFinanceDecision(
      input: PaymentWorkflowInput,
      submissionId: string,
      expectedRevision: number,
      decision: FinanceDecisionSignal,
    ): Promise<JeffSubmissionView> {
      const paymentRequest = await dependencies.gbrain.getPaymentRequest(
        input.paymentRequestId,
      );
      if (
        paymentRequest.state !== "awaiting_finance_review"
        || paymentRequest.revision !== decision.paymentRequestRevision
        || paymentRequest.reviewReference !== decision.reviewReference
      ) {
        await enqueueFinance(
          input,
          "stale_finance_decision",
          stableIdentifier("notify", decision.idempotencyKey, "stale"),
          `Finance instruction for ${input.paymentRequestId} was not applied because its review revision is no longer active.`,
        );
        return workflowSafeView(await dependencies.invoiceAgent.status(submissionId));
      }
      const view = decision.decision === "reject"
        ? await dependencies.invoiceAgent.cancel(submissionId, {
            schemaVersion: "1",
            expectedRevision,
            idempotencyKey: decision.idempotencyKey,
          })
        : await dependencies.invoiceAgent.chooseProvider(submissionId, {
            schemaVersion: "1",
            expectedRevision,
            idempotencyKey: decision.idempotencyKey,
            provider: decision.provider,
          });
      return await project(input, view, {
        reason: decision.decision === "reject" ? "finance_reject" : "finance_decision",
        actor: {
          kind: "finance_approver",
          reference: decision.approverReference,
          channel: "telegram",
        },
      });
    },

    async refreshPaymentStatus(
      input: PaymentWorkflowInput,
      submissionId: string,
    ): Promise<JeffSubmissionView> {
      return await project(input, await dependencies.invoiceAgent.status(submissionId), {
        reason: "status_refresh",
      });
    },

    async enqueueReminder(
      input: PaymentWorkflowInput,
      kind: "first" | "second",
      missingItems: readonly string[],
      cycle: number,
    ): Promise<void> {
      await enqueueRequester(
        input,
        `${kind}_reminder`,
        stableIdentifier("notify", input.paymentRequestId, kind, String(cycle)),
        `A quick reminder about your invoice.${missingText(missingItems)}`,
      );
    },

    async recordReminderDue(
      input: PaymentWorkflowInput,
      kind: "first_reminder" | "second_reminder" | "stalled_escalation",
      dueAt: string,
      cycle: number,
    ): Promise<void> {
      const [request, currentRevision] = await Promise.all([
        dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
        dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
      ]);
      await dependencies.gbrain.appendPaymentRequest({
        requestId: input.paymentRequestId,
        expectedRevision: request.revision,
        idempotencyKey: stableIdentifier(
          "reminder_due",
          input.paymentRequestId,
          kind,
          String(cycle),
          dueAt,
        ),
        actor: {
          kind: "service",
          reference: dependencies.configuration.gbrain.clientId,
          channel: "internal",
        },
        state: request.state,
        missingItems: request.missingItems,
        revision: {
          ...currentRevision.data,
          schemaVersion: "1",
          reminderSchedule: { kind, dueAt, cycle },
        },
        ...(request.submissionId ? { submissionId: request.submissionId } : {}),
        ...(request.reviewReference ? { reviewReference: request.reviewReference } : {}),
      });
    },

    async escalateStalled(
      input: PaymentWorkflowInput,
      missingItems: readonly string[],
      cycle: number,
    ): Promise<void> {
      await enqueueFinance(
        input,
        "stalled_request",
        stableIdentifier("notify", input.paymentRequestId, "stalled", String(cycle)),
        `Payment request ${input.paymentRequestId} remains open awaiting requester data: ${missingItems.join(", ")}.`,
      );
    },

    async reportSequenceGap(
      input: PaymentWorkflowInput,
      expectedSequence: number,
      receivedSequence: number,
    ): Promise<void> {
      await enqueueFinance(
        input,
        "status_sequence_gap",
        stableIdentifier(
          "notify",
          input.paymentRequestId,
          "status_gap",
          String(expectedSequence),
          String(receivedSequence),
        ),
        `Status callback sequence gap for ${input.paymentRequestId}: expected ${expectedSequence}, received ${receivedSequence}. Delivery is held for operator review.`,
      );
    },
  };
}

export type PaymentActivities = ReturnType<typeof createPaymentActivities>;

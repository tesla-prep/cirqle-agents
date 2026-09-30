import { z } from "zod";
import type { FinanceDecisionSignal, PaymentRequestRevision, PaymentRequestView, PaymentWorkflowInput } from "../domain.js";
import type { FinanceChatAgent } from "../finance-chat-agent.js";
import { financeChatOutputSchema, financeReplyBindingSchema, type FinanceChatMessage } from "../finance-chat-contracts.js";
import { sha256, stableIdentifier, financeReplyBindingId } from "../identifiers.js";
import { operatorReasonFact, providerLabel } from "../invoice-display.js";
import type { TelegramProvider } from "../ports.js";
import type { PaymentDependencies } from "./payment-activity-dependencies.js";
import { submittedInFinanceChat } from "./payment-notifications.js";

const storedTurnSchema = z.object({
  // Turns stored before chat intake have no invoice field.
  userText: z.string(), output: financeChatOutputSchema.partial({ invoice: true }),
  reviewReference: z.string().nullable().optional(),
  decision: z.object({
    idempotencyKey: z.string(), approverReference: z.string(),
    paymentRequestRevision: z.number(), reviewReference: z.string(),
    decision: z.enum(["process", "reject", "correct", "clarify_sender"]),
    provider: z.enum(["revolut", "mercury", "wise"]).optional(),
    correctionPrivateObjectId: z.string().optional(),
    correctionMediaType: z.enum(["application/pdf", "image/jpeg", "image/png", "image/webp"]).optional(),
    correctionSupplementalPrivateObjectId: z.string().optional(),
  }).optional(),
});
type StoredTurn = z.infer<typeof storedTurnSchema>;
type InvoiceContext = { request: PaymentRequestView; revision: PaymentRequestRevision };

export function financeActionTargets(
  text: string,
  invoices: readonly InvoiceContext[],
  boundRequestId?: string,
  // The invoice this chat was last talking about. A bare "yes" belongs to the
  // question just asked, so refusing it because several invoices are open
  // makes the assistant look broken rather than careful.
  recentRequestId?: string,
): string[] {
  if (boundRequestId) return [boundRequestId];
  const normalized = text.toLocaleLowerCase();
  const explicit = invoices.filter(({ request, revision }) => {
    if (normalized.includes(request.requestId.toLocaleLowerCase())) return true;
    const facts = revision.data.facts as Record<string, unknown> | undefined;
    const number = facts?.invoiceNumber;
    // Match complete invoice identifiers, not '1' inside a bank account or 1001.
    if (typeof number !== "string" || !number.trim()) return false;
    const escaped = number.toLocaleLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^\\p{L}\\p{N}]|инвойс|invoice)${escaped}(?=$|[^\\p{L}\\p{N}])`, "u").test(normalized);
  });
  if (explicit.length) return explicit.map(item => item.request.requestId);
  if (invoices.length === 1) return [invoices[0]!.request.requestId];
  if (recentRequestId && invoices.some(item => item.request.requestId === recentRequestId)) {
    return [recentRequestId];
  }
  return [];
}

export function createFinanceChatActivities(
  dependencies: PaymentDependencies & { finance: FinanceChatAgent; telegram: TelegramProvider },
) {
  const { gbrain, configuration } = dependencies;
  const save = async (id: string, value: unknown) => await gbrain.savePrivateObject({
    privateObjectId: id, idempotencyKey: stableIdentifier("private_write", id),
    // GBrain private objects accept only pdf, jpeg, png, webp and text/plain.
    // This is JSON.stringify output read back with JSON.parse, so text/plain
    // is the honest declaration; "application/json" is rejected with 422.
    readerClientId: configuration.gbrain.clientId, mediaType: "text/plain",
    bytes: Buffer.from(JSON.stringify(value)),
  });
  const readTurn = async (id: string) => storedTurnSchema.parse(JSON.parse((await gbrain.loadPrivateObject(id)).toString("utf8")));
  // Invoice sources and notes are read by Invoice Agent, not by Jeff alone.
  const saveForInvoiceAgent = async (id: string, mediaType: PaymentWorkflowInput["mediaType"], bytes: Buffer) => {
    await gbrain.savePrivateObject({ privateObjectId: id, idempotencyKey: stableIdentifier("private_write", id),
      readerClientId: configuration.invoiceAgentProcessorClientId, mediaType, bytes });
    return id;
  };
  // One download per message, however many steps need the file.
  const attachedFile = (message: FinanceChatMessage) => {
    let bytes: Promise<Buffer> | undefined;
    return () => bytes ??= dependencies.telegram.downloadFile(message.attachment!.fileId, configuration.limits.maxAttachmentBytes);
  };
  const intakeRequestId = (message: FinanceChatMessage) => stableIdentifier("payment_request", "telegram", message.updateId);

  // An approver's own invoice enters like an emailed one, minus the supplier.
  // The bank they named with it is their decision, so no card asks for it.
  const submitChatInvoice = async (
    message: FinanceChatMessage, turn: StoredTurn, file: () => Promise<Buffer>,
  ): Promise<PaymentWorkflowInput> => {
    const sourceId = stableIdentifier("private", "telegram_finance", message.updateId);
    const mediaType = message.attachment?.mediaType ?? "text/plain";
    const bytes = message.attachment ? await file() : Buffer.from(turn.userText);
    const privateObjectId = await saveForInvoiceAgent(sourceId, mediaType, bytes);
    const supplementalPrivateObjectId = message.attachment && turn.userText.trim()
      ? await saveForInvoiceAgent(stableIdentifier("private", "telegram_finance_note", message.updateId), "text/plain", Buffer.from(turn.userText))
      : undefined;
    const sourceConversationReference = stableIdentifier("telegram_thread", String(message.chatId), String(message.userId));
    const duplicateFingerprint = sha256(bytes);
    const resolved = await gbrain.resolvePaymentRequest({
      requestId: intakeRequestId(message),
      sourceRequestKey: stableIdentifier("telegram_source", message.updateId),
      sourceChannel: "telegram", sourceConversationReference, senderContact: {},
      state: "verifying", missingItems: [],
      idempotencyKey: stableIdentifier("request_create", "telegram", message.updateId),
      revision: {
        schemaVersion: "1",
        sourceMessageReference: String(message.messageId),
        sourcePrivateObjectReference: privateObjectId,
        ...(supplementalPrivateObjectId ? { supplementalPrivateObjectReference: supplementalPrivateObjectId } : {}),
        mediaType,
        telegramChatId: message.chatId,
        financeApproverReference: stableIdentifier("finance_approver", String(message.userId)),
        duplicateFingerprint,
        ...(turn.output.invoice ? { facts: turn.output.invoice } : {}),
      },
    });
    return {
      paymentRequestId: resolved.paymentRequest.requestId,
      sourceChannel: "telegram", sourceConversationReference,
      sourceMessageId: String(message.messageId),
      privateObjectId,
      ...(supplementalPrivateObjectId ? { supplementalPrivateObjectId } : {}),
      mediaType, missingItems: [], duplicateFingerprint,
      businessTimeZone: configuration.business.timeZone,
      businessHolidays: [...configuration.business.holidays],
      statusPollMs: configuration.limits.statusPollMs,
      reportingPollMs: configuration.limits.reportingPollMs,
      ...(turn.output.provider ? { requestedProvider: turn.output.provider } : {}),
    };
  };
  return {
    async prepareFinanceTurn(message: FinanceChatMessage, history: readonly string[]) {
      if (message.chatId !== configuration.telegram.financeChatId
        || !configuration.telegram.financeApproverUserIds.has(message.userId)) throw new Error("Finance access denied.");
      try {
        const file = attachedFile(message);
        const resultReference = stableIdentifier("finance_turn", message.updateId);
        if (!await gbrain.findPrivateObject(resultReference)) {
          const userText = message.privateObjectId
            ? (await gbrain.loadPrivateObject(message.privateObjectId, 20_000)).toString("utf8") : "";
          const prior = await Promise.all(history.slice(-12).map(readTurn));
          let binding: z.infer<typeof financeReplyBindingSchema> | undefined;
          if (message.replyToMessageId) {
            const id = financeReplyBindingId(message.chatId, String(message.replyToMessageId));
            if (await gbrain.findPrivateObject(id)) binding = financeReplyBindingSchema.parse(JSON.parse((await gbrain.loadPrivateObject(id)).toString("utf8")));
          }
          const requests = [...await gbrain.listPaymentRequests({ openOnly: true, limit: 100 })];
          if (binding && !requests.some(item => item.requestId === binding.paymentRequestId)) requests.push(await gbrain.getPaymentRequest(binding.paymentRequestId));
          const invoices = await Promise.all(requests.map(async request => ({ request,
            revision: await gbrain.getPaymentRequestRevision(request.requestId) })));
          const recentRequestId = [...prior].reverse()
            .map(turn => turn.output.paymentRequestId)
            .find((id): id is string => typeof id === "string" && id.length > 0);
          const eligible = financeActionTargets(
            userText, invoices, binding?.paymentRequestId, recentRequestId,
          );
          const loaded = new Map<string, InvoiceContext>();
          const output = await dependencies.finance.converse({
            context: { currentHumanMessage: userText,
              attachment: message.attachment ? { mediaType: message.attachment.mediaType } : null,
              conversation: prior.map(turn => ({ user: turn.userText, assistant: turn.output.text })),
              replyBinding: binding ?? null,
              actionableInvoiceIds: eligible,
              invoices: invoices.map(({ request, revision }) => ({ requestId: request.requestId,
                state: request.state,
                sender: request.senderContact.email
                  ?? (submittedInFinanceChat(request, revision, configuration) ? "submitted in this chat" : undefined),
                facts: revision.data.facts, subject: revision.data.sourceSubject })),
            },
            ...(message.attachment ? { readAttachment: async () => await dependencies.finance.inspectSource(
              message.attachment!.mediaType, await file()) } : {}),
            readInvoice: async (id, inspectSource) => {
              const item = invoices.find(item => item.request.requestId === id);
              if (!item) return { error: "Invoice is outside the supplied finance context." };
              loaded.set(id, item);
              const reference = item.revision.data.clarificationReference;
              const source = item.revision.data.currentInvoicePrivateObjectReference
                ?? item.revision.data.sourcePrivateObjectReference;
              const mediaType = item.revision.data.currentInvoiceMediaType ?? item.revision.data.mediaType;
              const selectedProvider = item.revision.data.selectedProvider;
              const bank = typeof selectedProvider === "string" ? selectedProvider : null;
              return { ...item.request, facts: item.revision.data.facts,
                selectedBank: bank ? providerLabel(bank) : null,
                manualReviewReason: item.request.state === "operator_required"
                  ? operatorReasonFact(typeof item.revision.data.operatorReason === "string"
                    ? item.revision.data.operatorReason : undefined, bank)
                  : null,
                clarificationDelivery: typeof reference !== "string" ? "none"
                  : item.revision.data.sentClarificationReference === reference ? "sent"
                  : item.revision.data.approvedClarificationReference === reference ? "queued"
                  : "awaiting_human_approval",
                proposedQuestions: typeof reference === "string"
                  ? (await gbrain.loadPrivateObject(reference)).toString("utf8") : null,
                inspection: inspectSource && typeof source === "string" && typeof mediaType === "string"
                  ? await dependencies.finance.inspectSource(mediaType,
                    await gbrain.loadPrivateObject(source, configuration.limits.maxAttachmentBytes)) : null,
              };
            },
          });
          let decision: FinanceDecisionSignal | undefined;
          if (output.action === "submit_invoice") {
            output.paymentRequestId = intakeRequestId(message);
          } else if (output.action !== "none") {
            const item = output.paymentRequestId ? loaded.get(output.paymentRequestId) : undefined;
            const reference = item?.request.reviewReference;
            if (!item || eligible.length !== 1 || !eligible.includes(item.request.requestId)
              || !reference || (binding?.reviewReference && binding.reviewReference !== reference)
              || item.request.terminalOutcome !== null) {
              output.action = "none";
              output.text = "Specify which invoice this instruction is about: reply to the Jeff message for that invoice, or name its number. No action was taken.";
            } else {
              decision = { idempotencyKey: stableIdentifier("finance_command", message.updateId),
                approverReference: stableIdentifier("finance_approver", String(message.userId)),
                paymentRequestRevision: item.request.revision, reviewReference: reference,
                decision: output.action,
                ...(output.provider ? { provider: output.provider } : {}),
              };
              const note = output.action === "correct" && output.correction
                ? await saveForInvoiceAgent(stableIdentifier("finance_correction", message.updateId), "text/plain", Buffer.from(output.correction))
                : undefined;
              if (output.action === "correct" && message.attachment) {
                // The file itself is the correction: it replaces the invoice.
                decision.correctionPrivateObjectId = await saveForInvoiceAgent(
                  stableIdentifier("private", "telegram_finance", message.updateId),
                  message.attachment.mediaType, await file());
                decision.correctionMediaType = message.attachment.mediaType;
                if (note) decision.correctionSupplementalPrivateObjectId = note;
              } else if (note) decision.correctionPrivateObjectId = note;
              if ((output.action === "correct" && !decision.correctionPrivateObjectId)
                || (output.action === "process" && !decision.provider)) {
                decision = undefined; output.action = "none";
                output.text = "Specify the correction or the bank for this invoice. No action was taken yet.";
              }
            }
          }
          if (output.action !== "submit_invoice" && output.paymentRequestId && !loaded.has(output.paymentRequestId)) output.paymentRequestId = null;
          await save(resultReference, { userText, output,
            reviewReference: output.paymentRequestId ? loaded.get(output.paymentRequestId)?.request.reviewReference ?? null : null,
            ...(decision ? { decision } : {}),
          });
        }
        const turn = await readTurn(resultReference);
        // Runs from the stored turn, so a retry submits the same invoice once.
        const intake = turn.output.action === "submit_invoice" ? await submitChatInvoice(message, turn, file) : undefined;
        return { resultReference,
          ...(turn.decision && turn.output.paymentRequestId
            ? { paymentRequestId: turn.output.paymentRequestId, decision: turn.decision } : {}),
          ...(intake ? { intake } : {}),
        };
      } catch {
        // SDK/tool exceptions can contain invoice content; keep Temporal failures private.
        throw new Error("Jeff finance conversation failed; retry or operator recovery required.");
      }
    },

    async reportFinanceFailure(message: FinanceChatMessage): Promise<void> {
      if (!configuration.features.outbound) return;
      console.warn("jeff_finance_turn_unconfirmed", { updateId: message.updateId });
      const id = stableIdentifier("finance_failure", message.updateId);
      if (await gbrain.findPrivateObject(id)) return;
      await save(id, { updateId: message.updateId });
      await dependencies.telegram.sendMessage(message.chatId,
        "Could not confirm that your message was processed. Check the current invoice status before repeating the instruction.", message.messageId);
    },

    async deliverFinanceTurn(message: FinanceChatMessage, resultReference: string): Promise<void> {
      if (!configuration.features.outbound) return;
      // Do not repeat a Telegram send after an unknown result or worker crash.
      const intent = stableIdentifier("finance_reply_intent", message.updateId);
      if (await gbrain.findPrivateObject(intent)) return;
      const turn = await readTurn(resultReference);
      await save(intent, { resultReference });
      // The human reads exactly what the model said, so chat and stored history agree.
      const sent = await dependencies.telegram.sendMessage(message.chatId, turn.output.text, message.messageId);
      if (turn.output.paymentRequestId) await save(financeReplyBindingId(message.chatId, sent.providerMessageId), {
        paymentRequestId: turn.output.paymentRequestId,
        reviewReference: turn.reviewReference ?? null,
      });
      await save(stableIdentifier("finance_reply_receipt", message.updateId), { providerMessageId: sent.providerMessageId });
    },
  };
}
export type FinanceChatActivities = ReturnType<typeof createFinanceChatActivities>;

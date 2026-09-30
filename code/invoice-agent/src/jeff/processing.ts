import { z } from "zod";

import type { InvoiceAgentRuntime } from "../invoice-agent.js";
import type { PaymentDraftProvider } from "../payment-draft-domain.js";
import { InvoiceHttpError } from "../invoice/http-client.js";
import type { InvoiceWorkerClient } from "../invoice/worker-client.js";
import { jeffCommandSchema, jeffSubmissionStateSchema, type JeffCommand, type JeffCommandJob, type JeffOperatorReason, type JeffTrackedDraft } from "./contracts.js";
import type { JeffGBrainClient } from "./gbrain-client.js";
import { actorId, stableKey } from "./identifiers.js";
import { jeffConversationSchema, type JeffConversation } from "./state.js";

const resultSchema = z.object({
  state: jeffSubmissionStateSchema,
  kind: z.enum(["clarification_required", "finance_review_required", "draft_created", "draft_missing", "payment_sent", "cancelled", "operator_required"]),
  data: jeffConversationSchema,
  observedAt: z.string().datetime(),
  terminalOutcome: z.enum(["payment_sent", "cancelled", "operator_required"]).optional(),
}).strict();
type CommandResult = z.infer<typeof resultSchema>;
function operatorReason(draft: Awaited<ReturnType<InvoiceAgentRuntime["run"]>>["draftResult"]): JeffOperatorReason {
  if (draft?.status === "operator_required") return draft.reason;
  if (draft?.status === "reconciliation_pending") return "unknown_outcome";
  if (draft?.status === "not_invoice") return "not_invoice";
  return "unexpected_outcome";
}
type Target = Pick<JeffGBrainClient, "processorClientId" | "getSubmission" | "getSubmissionRevision" | "loadPrivateObject" | "savePrivateObject" | "recordTrackedDraft" | "publishStatus">;

export function createJeffActivities(dependencies: {
  target: Target;
  invoiceApi: Pick<InvoiceWorkerClient, "createTextSource" | "createAttachmentSource">;
  runtime: Pick<InvoiceAgentRuntime, "run">;
  banksWithDraftReceipts: (inputRevisionId: string) => Promise<readonly PaymentDraftProvider[]>;
}) {
  const { target, invoiceApi, runtime, banksWithDraftReceipts } = dependencies;

  type InvoiceSource = Extract<JeffCommand, { action: "submit" }>["input"]["source"];
  async function openSource(source: InvoiceSource, identity: { channel: "mcp"; actorId: string; requestId: string }) {
    const bytes = source.kind === "private_object"
      ? await target.loadPrivateObject({ privateObjectId: source.privateObjectId, maxBytes: 10 * 1024 * 1024 })
      : undefined;
    const opened = source.kind === "text"
      ? await invoiceApi.createTextSource(identity, source.text)
      : source.mediaType === "text/plain"
        ? await invoiceApi.createTextSource(identity, z.string().min(1).max(100_000).parse(bytes!.toString("utf8")))
        : await invoiceApi.createAttachmentSource(identity, { mediaType: source.mediaType, bytes: bytes! }, source.supplementalText);
    if (opened.status === "busy") throw new Error("Invoice source is busy.");
    return { runId: opened.runId, snapshotId: opened.snapshotId, inputRevisionId: opened.inputRevisionId };
  }

  async function evaluate(job: JeffCommandJob, command: JeffCommand, previous: JeffConversation): Promise<CommandResult> {
    const data = { ...previous, pendingCommandId: null, question: "" };
    const observedAt = new Date().toISOString();
    const result = (state: CommandResult["state"], kind: CommandResult["kind"]): CommandResult => ({ state, kind, data, observedAt });
    const stopForOperator = (reason: JeffOperatorReason): CommandResult => {
      data.operatorReason = reason;
      return { ...result("operator_required", "operator_required"), terminalOutcome: "operator_required" };
    };
    if (command.action === "cancel") return { ...result("cancelled", "cancelled"), terminalOutcome: "cancelled" };
    if (command.action === "provider-status") {
      const observation = command.input;
      if (!data.draft || data.draft.provider !== observation.provider || data.draft.draftReference !== observation.draftReference) {
        throw new Error("Provider observation does not match the recorded draft.");
      }
      data.draft = { ...data.draft, status: observation.status };
      data.lastObservedAt = new Date(observation.observedAt).toISOString();
      if (observation.status === "missing") data.operatorReason = "draft_missing";
      const state = observation.status === "payment_sent" ? "payment_sent" : observation.status === "missing" ? "operator_required" : "awaiting_payment_status";
      return {
        ...result(state, observation.status === "payment_sent" ? "payment_sent" : observation.status === "missing" ? "draft_missing" : "draft_created"),
        observedAt: new Date(observation.observedAt).toISOString(),
        ...(state === "payment_sent" || state === "operator_required" ? { terminalOutcome: state } : {}),
      };
    }
    const sourceIdentity = { channel: "mcp" as const, actorId: actorId(job.submissionId), requestId: job.submissionId };
    if (command.action === "submit") {
      const source = command.input.source;
      data.invoiceReference = await openSource(source, sourceIdentity);
      if (source.kind === "private_object" && source.mediaType === "text/plain" && source.supplementalText) {
        data.conversation = [{ role: "user", text: source.supplementalText }];
      }
      // Email content never selects our bank. Finance must choose it explicitly,
      // either later or together with an invoice it submits itself.
      if (!command.input.provider) return result("awaiting_finance_review", "finance_review_required");
      data.approvedProvider = command.input.provider;
    }
    if (command.action === "answer" && command.input.source) {
      // Bank idempotency is keyed by the source revision, so a bank that may
      // hold a draft for the earlier version must not see a new one.
      if (data.invoiceReference && (await banksWithDraftReceipts(data.invoiceReference.inputRevisionId)).length > 0) {
        return stopForOperator("earlier_version_draft");
      }
      // A new request id makes GBrain open a new source; the same actor closes
      // the earlier one.
      data.invoiceReference = await openSource(command.input.source, {
        ...sourceIdentity, requestId: stableKey("jeff_source", job.submissionId, job.commandId),
      });
    }
    if (command.action === "answer" && !data.approvedProvider && data.invoiceReference) {
      // A human can correct the source before choosing our bank. Retain the
      // correction for the subsequent analysis without granting bank authority.
      data.conversation = [...data.conversation, { role: "user" as const, text: command.input.text }].slice(-10);
      return result("awaiting_finance_review", "finance_review_required");
    }
    const previousProvider = data.approvedProvider;
    if (command.action === "choose-provider") {
      // One invoice never gets drafts in two banks. A receipt left in another
      // bank means a draft there exists or may exist, so a human decides.
      if (data.invoiceReference && (await banksWithDraftReceipts(data.invoiceReference.inputRevisionId))
        .some(provider => provider !== command.input.provider)) {
        return stopForOperator("other_bank_draft");
      }
      data.approvedProvider = command.input.provider;
    }
    if (!data.approvedProvider || !data.invoiceReference) throw new Error("Invoice source and finance authorization are required.");
    const switched = previousProvider && previousProvider !== data.approvedProvider
      ? ` Finance switched from ${previousProvider}; questions only ${previousProvider} required no longer apply.`
      : "";
    const currentMessage = command.action === "answer"
      ? command.input.text
      : `Finance authorized a draft in ${data.approvedProvider}.${switched} Analyze the saved invoice and create one unfunded, unsent draft, or ask for missing invoice details.`;
    const turn = await runtime.run({
      sourceIdentity,
      invoiceReference: data.invoiceReference,
      approvedProvider: data.approvedProvider,
      currentMessage,
      conversation: data.conversation,
    });
    data.conversation = [...data.conversation, { role: "user" as const, text: currentMessage }, { role: "assistant" as const, text: turn.message }].slice(-10);
    const draft = turn.draftResult;
    if (draft?.status === "draft_created") {
      if (draft.provider !== data.approvedProvider) throw new Error("Draft provider did not match finance authorization.");
      data.draft = { provider: draft.provider, draftReference: draft.draftId, status: "drafted" };
      data.lastObservedAt = observedAt;
      return result("awaiting_payment_status", "draft_created");
    }
    if (turn.outcome !== "active" || (draft && !["needs_information", "source_required"].includes(draft.status))) {
      return stopForOperator(operatorReason(draft));
    }
    data.question = turn.message;
    return result("awaiting_clarification", "clarification_required");
  }

  async function context(job: JeffCommandJob) {
    const submission = await target.getSubmission(job.submissionId);
    if (submission.processorClientId !== target.processorClientId) throw new Error("Submission processor mismatch.");
    const revision = await target.getSubmissionRevision(job.submissionId);
    const data = jeffConversationSchema.parse(revision.data);
    if (data.pendingCommandId !== job.commandId || submission.terminalOutcome) return undefined;
    if (data.commandFingerprint !== job.fingerprint || data.commandPrivateObjectId !== job.privateObjectId) {
      throw new Error("Command identity mismatch.");
    }
    return { revision, data };
  }

  // Read from the stored submission, so a retried command that was already
  // delivered still reports the draft that needs watching.
  async function trackedDraft(submissionId: string): Promise<JeffTrackedDraft | undefined> {
    const submission = await target.getSubmission(submissionId);
    const data = jeffConversationSchema.parse((await target.getSubmissionRevision(submissionId)).data);
    return submission.state === "awaiting_payment_status" && data.draft?.status === "drafted"
      ? { submissionId, provider: data.draft.provider, draftReference: data.draft.draftReference }
      : undefined;
  }

  async function deliver(job: JeffCommandJob, expectedRevision: number, result: CommandResult): Promise<void> {
    if (result.data.draft) {
      await target.recordTrackedDraft({
        submissionId: job.submissionId, expectedRevision,
        idempotencyKey: stableKey("jeff_draft", job.commandId),
        provider: result.data.draft.provider, draftReference: result.data.draft.draftReference,
        state: result.data.draft.status, observedAt: result.observedAt,
      });
    }
    await target.publishStatus({
      submissionId: job.submissionId, expectedRevision,
      idempotencyKey: stableKey("jeff_status", job.commandId),
      kind: result.kind, state: result.state, data: result.data,
      ...(result.terminalOutcome ? { terminalOutcome: result.terminalOutcome } : {}),
    });
  }

  return {
    async processJeffCommand(job: JeffCommandJob): Promise<JeffTrackedDraft | undefined> {
      try {
        const current = await context(job);
        if (!current) return await trackedDraft(job.submissionId);
        const resultId = stableKey("jeff_result", job.submissionId, job.commandId);
        let saved: Buffer | undefined;
        try { saved = await target.loadPrivateObject({ privateObjectId: resultId, maxBytes: 512 * 1024 }); }
        catch (error) { if (!(error instanceof InvoiceHttpError && error.code === "not_found")) throw error; }
        let result: CommandResult;
        if (saved) result = resultSchema.parse(JSON.parse(saved.toString("utf8")));
        else {
          const command = jeffCommandSchema.parse(JSON.parse((await target.loadPrivateObject({ privateObjectId: job.privateObjectId, maxBytes: 512 * 1024 })).toString("utf8")));
          result = resultSchema.parse(await evaluate(job, command, current.data));
          // Persist the exact timestamp and result before an outbox or tracked-draft write.
          await target.savePrivateObject(resultId, Buffer.from(JSON.stringify(result)));
        }
        await deliver(job, current.revision.revision, result);
        return await trackedDraft(job.submissionId);
      } catch {
        // Model/provider exceptions may contain private invoice values.
        throw new Error("Jeff invoice command failed; retry or operator recovery required.");
      }
    },
    async failJeffCommand(job: JeffCommandJob): Promise<void> {
      const current = await context(job);
      if (!current) return;
      await target.publishStatus({
        submissionId: job.submissionId, expectedRevision: current.revision.revision,
        idempotencyKey: stableKey("jeff_failure", job.commandId),
        kind: "operator_required", state: "operator_required",
        data: { ...current.data, pendingCommandId: null, question: "", operatorReason: "command_failed" },
        terminalOutcome: "operator_required",
      });
    },
  };
}

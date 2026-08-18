import type { InvoiceMcpApplication } from "../mcp/invoice-mcp-application.js";
import type {
  JeffAnswer,
  JeffCancel,
  JeffProviderChoice,
  JeffProviderStatus,
  JeffSubmissionResponse,
  JeffSubmissionState,
  JeffSubmit,
} from "./contracts.js";
import {
  JeffGBrainClient,
  type JeffStoredSubmission,
} from "./gbrain-client.js";
import { actorId, commandFingerprint, stableKey } from "./identifiers.js";
import { JeffSubmissionSynchronizer } from "./submission-synchronizer.js";

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export class JeffInvoiceApplication {
  private readonly synchronizer: JeffSubmissionSynchronizer;

  constructor(
    private readonly target: JeffGBrainClient,
    private readonly legacy: InvoiceMcpApplication,
    private readonly maxAttachmentBytes: number,
  ) {
    this.synchronizer = new JeffSubmissionSynchronizer(target);
  }

  async submit(
    submissionId: string,
    input: JeffSubmit,
  ): Promise<JeffSubmissionResponse> {
    const mutationKey = stableKey("submission", input.idempotencyKey);
    const fingerprint = commandFingerprint(input);
    const replay = await this.replayContext(submissionId, mutationKey, fingerprint);
    if (replay) return await this.synchronizer.synchronize(submissionId, replay.runId, replay.owner);
    const submission = await this.requireSubmission(
      submissionId,
      input.paymentRequestId,
    );
    const currentRevision = await this.target.getSubmissionRevision(submissionId);
    const owner = actorId(submissionId);
    const source = input.source.kind === "text"
      ? { text: input.source.text }
      : await this.privateSource(input.source);
    const started = await this.legacy.submitInvoice({
      actorId: owner,
      requestId: stableKey("submit", submissionId, input.idempotencyKey),
      ...source,
      ...(input.provider ? { provider: input.provider } : {}),
    });
    await this.target.appendSubmissionRevision({
      submissionId,
      expectedRevision: submission.revision,
      idempotencyKey: mutationKey,
      state: "analyzing",
      data: {
        ...currentRevision.data,
        schemaVersion: "1",
        legacyRunId: started.runId,
        legacyActorId: owner,
        paymentRequestRevision: input.paymentRequestRevision,
        commandFingerprint: fingerprint,
      },
    });
    return await this.synchronizer.synchronize(submissionId, started.runId, owner);
  }

  async answer(
    submissionId: string,
    input: JeffAnswer,
  ): Promise<JeffSubmissionResponse> {
    const mutationKey = stableKey("answer", input.idempotencyKey);
    const fingerprint = commandFingerprint(input);
    const replay = await this.replayContext(submissionId, mutationKey, fingerprint);
    if (replay) return await this.synchronizer.synchronize(submissionId, replay.runId, replay.owner);
    const { submission, runId, owner, revisionData } = await this.context(submissionId);
    this.requireRevision(submission, input.expectedRevision);
    await this.legacy.answerClarification({
      actorId: owner,
      runId,
      text: input.text,
      requestId: stableKey("legacy_answer", submissionId, input.idempotencyKey),
    });
    await this.target.appendSubmissionRevision({
      submissionId,
      expectedRevision: submission.revision,
      idempotencyKey: mutationKey,
      state: "analyzing",
      data: {
        ...revisionData,
        schemaVersion: "1",
        legacyRunId: runId,
        legacyActorId: owner,
        commandFingerprint: fingerprint,
      },
    });
    return await this.synchronizer.synchronize(submissionId, runId, owner);
  }

  async chooseProvider(
    submissionId: string,
    input: JeffProviderChoice,
  ): Promise<JeffSubmissionResponse> {
    const mutationKey = stableKey("provider", input.idempotencyKey);
    const fingerprint = commandFingerprint(input);
    const replay = await this.replayContext(submissionId, mutationKey, fingerprint);
    if (replay) return await this.synchronizer.synchronize(submissionId, replay.runId, replay.owner);
    const { submission, runId, owner, revisionData } = await this.context(submissionId);
    this.requireRevision(submission, input.expectedRevision);
    await this.legacy.choosePaymentProvider({
      actorId: owner,
      runId,
      provider: input.provider,
      requestId: stableKey("legacy_provider", submissionId, input.idempotencyKey),
    });
    await this.target.appendSubmissionRevision({
      submissionId,
      expectedRevision: submission.revision,
      idempotencyKey: mutationKey,
      state: "creating_draft",
      data: {
        ...revisionData,
        schemaVersion: "1",
        legacyRunId: runId,
        legacyActorId: owner,
        provider: input.provider,
        commandFingerprint: fingerprint,
      },
    });
    return await this.synchronizer.synchronize(submissionId, runId, owner);
  }

  async cancel(
    submissionId: string,
    input: JeffCancel,
  ): Promise<JeffSubmissionResponse> {
    const mutationKey = stableKey("cancel", input.idempotencyKey);
    const fingerprint = commandFingerprint(input);
    const replay = await this.replayContext(submissionId, mutationKey, fingerprint);
    if (replay) return await this.synchronizer.synchronize(submissionId, replay.runId, replay.owner);
    const { submission, runId, owner, revisionData } = await this.context(submissionId);
    this.requireRevision(submission, input.expectedRevision);
    await this.legacy.cancelRun({
      actorId: owner,
      runId,
      requestId: stableKey("legacy_cancel", submissionId, input.idempotencyKey),
    });
    await this.target.appendSubmissionRevision({
      submissionId,
      expectedRevision: submission.revision,
      idempotencyKey: mutationKey,
      state: submission.state,
      data: {
        ...revisionData,
        schemaVersion: "1",
        legacyRunId: runId,
        legacyActorId: owner,
        commandFingerprint: fingerprint,
      },
    });
    return await this.synchronizer.synchronize(submissionId, runId, owner);
  }

  async status(submissionId: string): Promise<JeffSubmissionResponse> {
    const { runId, owner } = await this.context(submissionId);
    return await this.synchronizer.synchronize(submissionId, runId, owner);
  }

  async recordProviderStatus(
    submissionId: string,
    input: JeffProviderStatus,
  ): Promise<JeffSubmissionResponse> {
    const eventKey = stableKey("provider_status", input.idempotencyKey);
    const fingerprint = commandFingerprint(input);
    const replay = await this.target.findSubmissionRevision(submissionId, eventKey);
    if (replay) {
      if (replay.data.commandFingerprint !== fingerprint) {
        throw new Error("Provider-status idempotency key was reused with different data.");
      }
      const current = await this.requireSubmission(submissionId);
      return this.synchronizer.response(current, {
        runId: "provider_status",
        state: "completed",
        inputRevisionId: null,
        terminalOutcome: current.terminalOutcome,
        missingItems: [],
        questions: [],
        providerOptions: [],
        messages: [],
        draft: {
          provider: input.provider,
          draftReference: input.draftReference,
          state: "drafted",
        },
      }, input.status);
    }
    const submission = await this.requireSubmission(submissionId);
    this.requireRevision(submission, input.expectedRevision);
    const currentRevision = await this.target.getSubmissionRevision(submissionId);
    const currentProvider = asString(currentRevision.data.provider);
    const currentDraftReference = asString(currentRevision.data.draftReference);
    if (
      !["drafted", "awaiting_payment_status"].includes(submission.state)
      || currentProvider !== input.provider
      || currentDraftReference !== input.draftReference
      || Date.parse(input.observedAt) > Date.now() + 5 * 60 * 1_000
    ) {
      throw new Error("Provider observation does not match the tracked draft.");
    }
    await this.target.recordTrackedDraft({
      submissionId,
      expectedRevision: submission.revision,
      idempotencyKey: stableKey("provider_observation", input.idempotencyKey),
      provider: input.provider,
      draftReference: input.draftReference,
      state: input.status,
      observedAt: input.observedAt,
    });
    const kind = input.status === "payment_sent"
      ? "payment_sent"
      : input.status === "missing"
        ? "draft_missing"
        : "draft_created";
    const state: JeffSubmissionState = input.status === "payment_sent"
      ? "payment_sent"
      : input.status === "missing"
        ? "operator_required"
        : "drafted";
    await this.target.publishStatus({
      submissionId,
      expectedRevision: submission.revision,
      idempotencyKey: stableKey("provider_status", input.idempotencyKey),
      kind,
      state,
      data: {
        ...currentRevision.data,
        schemaVersion: "1",
        provider: input.provider,
        draftReference: input.draftReference,
        observedAt: input.observedAt,
        commandFingerprint: fingerprint,
      },
      ...(state === "payment_sent"
        ? { terminalOutcome: "payment_sent" as const }
        : state === "operator_required"
          ? { terminalOutcome: "operator_required" as const }
          : {}),
    });
    const updated = await this.target.getSubmission(submissionId);
    return this.synchronizer.response(updated, {
      runId: "provider_status",
      state: "completed",
      inputRevisionId: null,
      terminalOutcome: updated.terminalOutcome,
      missingItems: [],
      questions: [],
      providerOptions: [],
      messages: [],
      draft: {
        provider: input.provider,
        draftReference: input.draftReference,
        state: "drafted",
      },
    }, input.status);
  }

  private async context(submissionId: string): Promise<{
    submission: JeffStoredSubmission;
    runId: string;
    owner: string;
    revisionData: Record<string, unknown>;
  }> {
    const submission = await this.requireSubmission(submissionId);
    const revision = await this.target.getSubmissionRevision(submissionId);
    const runId = asString(revision.data.legacyRunId);
    const owner = asString(revision.data.legacyActorId) ?? actorId(submissionId);
    if (!runId) throw new Error("Invoice submission has no downstream run.");
    return { submission, runId, owner, revisionData: revision.data };
  }

  private async replayContext(
    submissionId: string,
    mutationKey: string,
    fingerprint: string,
  ): Promise<{ runId: string; owner: string } | undefined> {
    const revision = await this.target.findSubmissionRevision(submissionId, mutationKey);
    if (!revision) return undefined;
    if (revision.data.commandFingerprint !== fingerprint) {
      throw new Error("Invoice command idempotency key was reused with different data.");
    }
    const runId = asString(revision.data.legacyRunId);
    const owner = asString(revision.data.legacyActorId) ?? actorId(submissionId);
    if (!runId) throw new Error("Replayed invoice command has no downstream run.");
    return { runId, owner };
  }

  private async privateSource(source: Extract<JeffSubmit["source"], {
    kind: "private_object";
  }>): Promise<{
    text: string;
  } | {
    attachment: { mediaType: string; bytes: Buffer };
    supplementalText?: string;
  }> {
    const bytes = await this.target.loadPrivateObject({
      privateObjectId: source.privateObjectId,
      maxBytes: this.maxAttachmentBytes,
    });
    if (source.mediaType === "text/plain") {
      const text = bytes.toString("utf8").trim();
      if (!text) throw new Error("Invoice text object is empty.");
      return { text };
    }
    return {
      attachment: { mediaType: source.mediaType, bytes },
      ...(source.supplementalText
        ? { supplementalText: source.supplementalText }
        : {}),
    };
  }

  private async requireSubmission(
    submissionId: string,
    paymentRequestId?: string,
  ): Promise<JeffStoredSubmission> {
    const submission = await this.target.getSubmission(submissionId);
    if (
      submission.processorClientId !== this.target.processorClientId
      || (paymentRequestId !== undefined && submission.paymentRequestId !== paymentRequestId)
    ) {
      throw new Error("Invoice submission ownership is invalid.");
    }
    return submission;
  }

  private requireRevision(
    submission: JeffStoredSubmission,
    expectedRevision: number,
  ): void {
    if (submission.revision !== expectedRevision) {
      throw new Error("Invoice submission revision is no longer current.");
    }
  }
}

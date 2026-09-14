import type { JeffCommand, JeffCommandJob, JeffSubmissionResponse } from "./contracts.js";
import type { JeffGBrainClient } from "./gbrain-client.js";
import { commandFingerprint, stableKey } from "./identifiers.js";
import { assertJeffCommandAllowed, JeffConflictError, jeffConversationSchema, jeffSubmissionResponse } from "./state.js";
import { JeffAuthenticationError } from "./auth.js";

export class JeffInvoiceApplication {
  constructor(
    private readonly target: JeffGBrainClient,
    private readonly startCommand: (job: JeffCommandJob) => Promise<void>,
  ) {}

  async preflight(): Promise<void> { await this.target.preflight(); }

  async status(submissionId: string, callerId: string, reporter = false): Promise<JeffSubmissionResponse> {
    const { submission, data } = await this.context(submissionId, callerId, reporter);
    return jeffSubmissionResponse(submission, data);
  }

  async command(submissionId: string, callerId: string, command: JeffCommand): Promise<JeffSubmissionResponse> {
    const reporter = command.action === "provider-status";
    const { submission, data } = await this.context(submissionId, callerId, reporter);
    const commandId = stableKey("jeff_command", command.action, command.input.idempotencyKey);
    const fingerprint = commandFingerprint({ callerId, command });
    const privateObjectId = stableKey("jeff_command_body", submissionId, commandId);
    const job: JeffCommandJob = { submissionId, commandId, privateObjectId, fingerprint };
    const replay = await this.target.findSubmissionRevision(submissionId, commandId);
    if (replay) {
      if (replay.data.commandFingerprint !== fingerprint) throw new JeffConflictError();
      if (data.pendingCommandId === commandId) await this.startCommand(job);
      return await this.status(submissionId, callerId, reporter);
    }
    assertJeffCommandAllowed(submission, data, command);
    await this.target.savePrivateObject(privateObjectId, Buffer.from(JSON.stringify(command)));
    await this.target.appendSubmissionRevision({
      submissionId, expectedRevision: submission.revision, idempotencyKey: commandId,
      state: command.action === "choose-provider" ? "creating_draft" : "analyzing",
      data: { ...data, pendingCommandId: commandId, commandFingerprint: fingerprint, commandPrivateObjectId: privateObjectId },
    });
    await this.startCommand(job);
    return await this.status(submissionId, callerId, reporter);
  }

  private async context(submissionId: string, callerId: string, reporter: boolean) {
    const submission = await this.target.getSubmission(submissionId);
    const revision = await this.target.getSubmissionRevision(submissionId);
    const data = jeffConversationSchema.parse(revision.data);
    if (submission.processorClientId !== this.target.processorClientId || (!reporter && data.callerClientId !== callerId)) {
      throw new JeffAuthenticationError();
    }
    if (submission.revision !== revision.revision) throw new JeffConflictError();
    return { submission, data };
  }
}

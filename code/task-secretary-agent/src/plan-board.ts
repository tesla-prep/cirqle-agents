import { z } from "zod";

import type { PlanBoardConfiguration } from "./config.js";
import {
  proposalSourceMarker,
  type CreatedPlanIssue,
  type TaskProposalDraft,
} from "./task-proposals.js";

const projectSchema = z.object({
  project: z.object({ teamRef: z.string().min(1) }),
  columns: z.array(z.object({ id: z.number(), stateType: z.string() })),
});
const issueSchema = z.object({
  identifier: z.string().min(1),
  title: z.string(),
  columnId: z.number(),
});

export function planIssueDescription(proposal: TaskProposalDraft): string {
  return [
    proposal.summary,
    "",
    ...(proposal.assignee ? [`Исполнитель: ${proposal.assignee}`, ""] : []),
    `${proposal.author} в чате «${proposal.chatTitle}»:`,
    ...proposal.quote.split("\n").map(line => `> ${line}`),
    "",
    ...(proposal.messageLink ? [proposal.messageLink] : []),
    `[${proposalSourceMarker(proposal)}]`,
  ].join("\n");
}

export class PlanBoard {
  private constructor(
    private readonly configuration: PlanBoardConfiguration,
    private readonly teamRef: string,
    private readonly backlogColumnId: number,
    private readonly closedColumnIds: ReadonlySet<number>,
  ) {}

  static async open(configuration: PlanBoardConfiguration): Promise<PlanBoard> {
    const { project, columns } = projectSchema.parse(
      await planRequest(configuration, `/projects/${configuration.projectKey}`),
    );
    const backlog = columns.find(column => column.stateType === "backlog");
    if (!backlog) throw new Error("It's a Plan project has no Backlog column.");
    return new PlanBoard(
      configuration,
      project.teamRef,
      backlog.id,
      new Set(
        columns
          .filter(column => ["completed", "canceled"].includes(column.stateType))
          .map(column => column.id),
      ),
    );
  }

  async listOpenIssueTitles(): Promise<string[]> {
    const issues = z
      .array(issueSchema)
      .parse(
        await planRequest(
          this.configuration,
          `/projects/${this.configuration.projectKey}/issues?limit=500`,
        ),
      );
    return issues
      .filter(issue => !this.closedColumnIds.has(issue.columnId))
      .map(issue => issue.title);
  }

  async createIssue(proposal: TaskProposalDraft): Promise<CreatedPlanIssue> {
    const projectPath = `/projects/${this.configuration.projectKey}/issues`;
    const search = new URLSearchParams({
      q: `[${proposalSourceMarker(proposal)}]`,
      limit: "1",
    });
    const [existing] = z
      .array(issueSchema)
      .parse(await planRequest(this.configuration, `${projectPath}/search?${search}`));
    const issue =
      existing ??
      issueSchema.parse(
        await planRequest(this.configuration, projectPath, {
          method: "POST",
          body: JSON.stringify({
            columnId: this.backlogColumnId,
            title: proposal.title,
            description: planIssueDescription(proposal),
            dueDate: proposal.dueDate,
          }),
        }),
      );
    return {
      identifier: issue.identifier,
      url: new URL(
        `/${this.teamRef}/issue/${issue.identifier}`,
        this.configuration.webUrl,
      ).toString(),
    };
  }
}

async function planRequest(
  configuration: PlanBoardConfiguration,
  path: string,
  init?: RequestInit,
) {
  const response = await fetch(new URL(path, configuration.apiUrl), {
    ...init,
    headers: {
      "content-type": "application/json",
      "x-api-key": configuration.apiKey,
    },
  });
  if (!response.ok) {
    throw new Error(`It's a Plan request failed with status ${response.status}.`);
  }
  return await response.json();
}

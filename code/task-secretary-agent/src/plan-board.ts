import { z } from "zod";

import type { PlanBoardConfiguration } from "./config.js";
import {
  proposalSourceMarker,
  type CreatedPlanIssue,
  type KnownTask,
  type TaskProposalDraft,
} from "./task-proposals.js";

const projectSchema = z.object({
  project: z.object({ teamRef: z.string().min(1) }),
  columns: z.array(z.object({ id: z.number(), stateType: z.string() })),
  assignees: z.array(
    z.object({
      userId: z.string().min(1),
      name: z.string(),
      username: z.string().nullable(),
      kind: z.string(),
    }),
  ),
});

type BoardMember = z.infer<typeof projectSchema>["assignees"][number];

function personKey(name: string): string {
  return name.trim().replace(/^@/, "").toLowerCase().replaceAll("ё", "е");
}

function boardMemberUserId(
  members: readonly BoardMember[],
  assignee: string | null,
): string | null {
  if (!assignee) return null;
  const wanted = personKey(assignee);
  const matches = members.filter(member =>
    [member.name, member.name.trim().split(/\s+/)[0], member.username].some(
      name => name && personKey(name) === wanted,
    ),
  );
  return matches.length === 1 ? (matches[0]?.userId ?? null) : null;
}

const issueSchema = z.object({
  identifier: z.string().min(1),
  title: z.string(),
  columnId: z.number(),
});

const openIssueSchema = issueSchema.extend({
  id: z.number(),
  assigneeUserId: z.string().nullable(),
  dueDate: z.string().nullable(),
});
const issueDescriptionSchema = z.object({ description: z.string().nullable() });

const SUMMARY_LIMIT = 300;

function knownTaskFromDescription(description: string): Pick<KnownTask, "assignee" | "summary"> {
  return {
    assignee: /^Исполнитель: (.+)$/m.exec(description)?.[1]?.trim() ?? null,
    summary: (description.split("\n\n")[0] ?? "").trim().slice(0, SUMMARY_LIMIT),
  };
}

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

  async listOpenTasks(): Promise<KnownTask[]> {
    const issues = z
      .array(openIssueSchema)
      .parse(
        await planRequest(
          this.configuration,
          `/projects/${this.configuration.projectKey}/issues?limit=500`,
        ),
      )
      .filter(issue => !this.closedColumnIds.has(issue.columnId));
    if (issues.length === 0) return [];
    const { assignees } = projectSchema.parse(
      await planRequest(this.configuration, `/projects/${this.configuration.projectKey}`),
    );
    const names = new Map(assignees.map(assignee => [assignee.userId, assignee.name]));
    return await Promise.all(
      issues.map(async issue => {
        const { description } = issueDescriptionSchema.parse(
          await planRequest(this.configuration, `/issues/${issue.id}`),
        );
        const described = knownTaskFromDescription(description ?? "");
        return {
          title: issue.title,
          assignee: (issue.assigneeUserId && names.get(issue.assigneeUserId)) || described.assignee,
          dueDate: issue.dueDate,
          summary: described.summary,
        };
      }),
    );
  }

  private async memberUserId(assignee: string | null): Promise<string | null> {
    if (!assignee) return null;
    const { assignees } = projectSchema.parse(
      await planRequest(this.configuration, `/projects/${this.configuration.projectKey}`),
    );
    return boardMemberUserId(
      assignees.filter(member => member.kind === "member"),
      assignee,
    );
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
    const assigneeUserId = existing ? null : await this.memberUserId(proposal.assignee);
    const issue =
      existing ??
      issueSchema.parse(
        await planRequest(this.configuration, projectPath, {
          method: "POST",
          body: JSON.stringify({
            columnId: this.backlogColumnId,
            assigneeUserId,
            title: proposal.title,
            description: planIssueDescription(
              assigneeUserId ? { ...proposal, assignee: null } : proposal,
            ),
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

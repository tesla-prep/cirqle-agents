import { z } from "zod";

import type { OfficialHubSpotConfiguration } from "./config.js";
import { HubSpotOAuthProvider } from "./hubspot-oauth.js";
import {
  HubSpotMutationPortError,
  type HubSpotMutationPort,
  type HubSpotMutationReceipt,
} from "./mutation-gateway.js";
import type { CrmProposalOperation } from "./proposals.js";
import type { JsonObject, JsonValue } from "./reconciliation.js";

type CrmObjectType = "contact" | "company" | "deal" | "ticket";

const objectResponseSchema = z
  .object({
    id: z.union([z.string().min(1), z.number()]).transform(String),
    properties: z.record(z.string(), z.union([z.string(), z.null()])).optional(),
  })
  .passthrough();
const searchResponseSchema = z
  .object({ results: z.array(objectResponseSchema) })
  .passthrough();
const tokenResponseSchema = z
  .object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    token_type: z.string().min(1),
    expires_in: z.number().positive().optional(),
  })
  .passthrough();

const API_ORIGIN = "https://api.hubapi.com";

function pluralObjectType(objectType: CrmObjectType | "task"): string {
  return `${objectType}s`;
}

function exactIdentifiers(
  objectType: CrmObjectType,
  properties: Record<string, string>,
): Array<[string, string]> {
  const supported =
    objectType === "contact"
      ? ["email", "phone", "mobilephone"]
      : objectType === "company"
        ? ["domain"]
        : [];
  return supported.flatMap(property => {
    const value = properties[property];
    return value ? [[property, value] as [string, string]] : [];
  });
}

function activityProperties(operation: Extract<
  CrmProposalOperation,
  { kind: "attach_activity" }
>): Record<string, string> {
  const timestamp = operation.occurredAt
    ? { hs_timestamp: operation.occurredAt }
    : {};
  if (operation.activityType === "note") {
    return { hs_note_body: operation.body, ...timestamp };
  }
  if (operation.activityType === "call") {
    return {
      hs_call_body: operation.body,
      ...timestamp,
    };
  }
  if (operation.activityType === "email") {
    return {
      hs_email_text: operation.body,
      ...timestamp,
    };
  }
  return {
    hs_meeting_body: operation.body,
    ...timestamp,
  };
}

function parseMutationObject(value: JsonValue) {
  try {
    return objectResponseSchema.parse(value);
  } catch {
    throw new HubSpotMutationPortError("unknown");
  }
}

export class HubSpotRestMutationPort implements HubSpotMutationPort {
  private readonly oauth: HubSpotOAuthProvider;

  constructor(private readonly configuration: OfficialHubSpotConfiguration) {
    this.oauth = new HubSpotOAuthProvider(configuration);
  }

  async readProperties(input: {
    objectType: CrmObjectType | "task";
    recordId: string;
    propertyNames: string[];
  }): Promise<Record<string, string | null>> {
    const query = new URLSearchParams();
    if (input.propertyNames.length > 0) {
      query.set("properties", input.propertyNames.join(","));
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    const result = objectResponseSchema.parse(
      await this.request(
        "GET",
        `/crm/v3/objects/${pluralObjectType(input.objectType)}/${encodeURIComponent(input.recordId)}${suffix}`,
        undefined,
        false,
      ),
    );
    return Object.fromEntries(
      input.propertyNames.map(property => [
        property,
        result.properties?.[property] ?? null,
      ]),
    );
  }

  async findExistingForCreate(input: {
    objectType: CrmObjectType;
    properties: Record<string, string>;
  }): Promise<string[]> {
    const ids = new Set<string>();
    for (const [propertyName, value] of exactIdentifiers(
      input.objectType,
      input.properties,
    )) {
      const result = searchResponseSchema.parse(
        await this.request(
          "POST",
          `/crm/v3/objects/${pluralObjectType(input.objectType)}/search`,
          {
            filterGroups: [
              {
                filters: [{ propertyName, operator: "EQ", value }],
              },
            ],
            properties: [propertyName],
            limit: 10,
          },
          false,
        ),
      );
      for (const record of result.results) ids.add(record.id);
    }
    return [...ids].sort();
  }

  async readTaskProperties(input: {
    taskId: string;
    propertyNames: string[];
  }): Promise<Record<string, string | null>> {
    return await this.readProperties({
      objectType: "task",
      recordId: input.taskId,
      propertyNames: input.propertyNames,
    });
  }

  async mutate(input: {
    objectType: CrmObjectType;
    targetRecordId: string | null;
    operation: CrmProposalOperation;
  }): Promise<HubSpotMutationReceipt> {
    const objectPath = `/crm/v3/objects/${pluralObjectType(input.objectType)}`;
    if (input.operation.kind === "create_record") {
      const created = parseMutationObject(
        await this.request(
          "POST",
          objectPath,
          { properties: input.operation.properties },
          true,
        ),
      );
      return { recordId: created.id };
    }
    if (!input.targetRecordId) {
      throw new HubSpotMutationPortError("failed");
    }
    if (input.operation.kind === "set_property") {
      const updated = parseMutationObject(
        await this.request(
          "PATCH",
          `${objectPath}/${encodeURIComponent(input.targetRecordId)}`,
          {
            properties: {
              [input.operation.propertyName]: input.operation.proposedValue,
            },
          },
          true,
        ),
      );
      return { recordId: updated.id };
    }

    const activityType =
      input.operation.kind === "upsert_task"
        ? "tasks"
        : `${input.operation.activityType}s`;
    const properties =
      input.operation.kind === "upsert_task"
        ? {
            hs_task_subject: input.operation.subject,
            hs_task_body: `Channel: ${input.operation.channel}`,
            hs_timestamp: input.operation.dueAt,
            hubspot_owner_id: input.operation.ownerId,
            hs_task_status: input.operation.status,
          }
        : activityProperties(input.operation);
    const taskUpdateId =
      input.operation.kind === "upsert_task" ? input.operation.taskId : null;
    const created = parseMutationObject(
      await this.request(
        taskUpdateId ? "PATCH" : "POST",
        taskUpdateId
          ? `/crm/v3/objects/tasks/${encodeURIComponent(taskUpdateId)}`
          : `/crm/v3/objects/${activityType}`,
        { properties },
        true,
      ),
    );
    if (taskUpdateId) {
      return { recordId: input.targetRecordId, taskId: created.id };
    }
    try {
      await this.request(
        "PUT",
        `/crm/v4/objects/${activityType}/${encodeURIComponent(created.id)}/associations/default/${pluralObjectType(input.objectType)}/${encodeURIComponent(input.targetRecordId)}`,
        undefined,
        true,
      );
    } catch {
      throw new HubSpotMutationPortError("unknown");
    }
    return input.operation.kind === "upsert_task"
      ? { recordId: input.targetRecordId, taskId: created.id }
      : { recordId: input.targetRecordId, activityId: created.id };
  }

  private async request(
    method: "GET" | "POST" | "PATCH" | "PUT",
    path: string,
    body: JsonObject | undefined,
    mutation: boolean,
  ): Promise<JsonValue> {
    let tokens = await this.oauth.tokens();
    if (!tokens?.access_token) throw new HubSpotMutationPortError("failed");
    let response = await this.fetch(method, path, body, tokens.access_token, mutation);
    if (response.status === 401) {
      if (!tokens.refresh_token) throw new HubSpotMutationPortError("failed");
      tokens = await this.refreshTokens(tokens.refresh_token);
      response = await this.fetch(method, path, body, tokens.access_token, mutation);
    }
    if (!response.ok) throw new HubSpotMutationPortError("failed");
    if (response.status === 204) return {};
    try {
      return z.json().parse(await response.json()) as JsonValue;
    } catch {
      throw new HubSpotMutationPortError(mutation ? "unknown" : "failed");
    }
  }

  private async fetch(
    method: "GET" | "POST" | "PATCH" | "PUT",
    path: string,
    body: JsonObject | undefined,
    accessToken: string,
    mutation: boolean,
  ): Promise<Response> {
    try {
      return await fetch(`${API_ORIGIN}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new HubSpotMutationPortError(mutation ? "unknown" : "failed");
    }
  }

  private async refreshTokens(refreshToken: string) {
    let response: Response;
    try {
      response = await fetch(`${API_ORIGIN}/oauth/v1/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: this.configuration.clientId,
          client_secret: this.configuration.clientSecret,
          refresh_token: refreshToken,
        }),
      });
    } catch {
      throw new HubSpotMutationPortError("failed");
    }
    if (!response.ok) throw new HubSpotMutationPortError("failed");
    const refreshed = tokenResponseSchema.parse(await response.json());
    await this.oauth.saveTokens({
      ...refreshed,
      refresh_token: refreshed.refresh_token ?? refreshToken,
    });
    const tokens = await this.oauth.tokens();
    if (!tokens) throw new HubSpotMutationPortError("failed");
    return tokens;
  }
}

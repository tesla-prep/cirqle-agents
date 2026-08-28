import type {
  SalesAutomationConfiguration,
  SalesConversionGoalConfiguration,
} from "./config.js";
import type { AgentContentSnapshot } from "./contracts.js";

export function salesAutomationFromContent(
  content: AgentContentSnapshot,
  deployment: SalesAutomationConfiguration,
): SalesAutomationConfiguration {
  const version = content.versions.find(
    candidate => candidate.slot === "sales_configuration",
  );
  if (version == null) return deployment;
  const goals = conversionGoals(version.payload);
  return {
    ...deployment,
    qualificationFields: [
      ...new Set([
        ...deployment.qualificationFields,
        ...goals.flatMap(goal => goal.requiredQualificationFields),
      ]),
    ],
    conversionGoals: goals,
  };
}

function conversionGoals(payload: unknown): SalesConversionGoalConfiguration[] {
  const compiled = record(record(payload)?.compiled);
  const rawGoals = compiled?.conversionGoals;
  if (!Array.isArray(rawGoals)) throw new Error("Sales Conversion Goals are invalid.");
  const legacy =
    Array.isArray(compiled?.qualificationFields) ||
    compiled?.recoveryPolicy != null;
  const goals = rawGoals.map((value, index) =>
    conversionGoal(value, index, legacy),
  );
  if (new Set(goals.map(goal => goal.id)).size !== goals.length) {
    throw new Error("Sales Conversion Goal IDs must be unique.");
  }
  return goals;
}

function conversionGoal(
  value: unknown,
  index: number,
  legacy: boolean,
): SalesConversionGoalConfiguration {
  const goal = record(value);
  const id = text(goal?.id);
  const name = text(goal?.name) || (legacy ? id : "");
  const eligibility =
    text(goal?.eligibility) ||
    (legacy ? "A sales manager should review this outcome." : "");
  const requiredQualificationFields = stringArray(
    goal?.requiredQualificationFields,
  );
  if (
    !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(id) ||
    name.length === 0 ||
    eligibility.length === 0 ||
    (!legacy && typeof goal?.enabled !== "boolean")
  ) {
    throw new Error(`Sales Conversion Goal ${index + 1} is invalid.`);
  }
  return {
    id,
    name,
    enabled: typeof goal?.enabled === "boolean" ? goal.enabled : true,
    eligibility,
    requiredQualificationFields,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items = value.map(text);
  if (items.some(item => item.length === 0)) {
    throw new Error("Conversion Goal qualification fields are invalid.");
  }
  return [...new Set(items)];
}

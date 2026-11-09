import { z } from "zod";

import type { GBrainClientCredentials } from "./gbrain-client-credentials.js";

const responsesOutputSchema = z.object({
  output: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(z.object({ type: z.string(), text: z.string().optional() }))
        .optional(),
    }),
  ),
});

export interface StructuredRequest<Schema extends z.ZodType> {
  name: string;
  instructions: string;
  input: string;
  schema: Schema;
}

export async function requestStructuredOutput<Schema extends z.ZodType>(
  gbrainUrl: string,
  credentials: GBrainClientCredentials,
  { name, instructions, input, schema }: StructuredRequest<Schema>,
): Promise<z.infer<Schema>> {
  const jsonSchema = Object.fromEntries(
    Object.entries(z.toJSONSchema(schema)).filter(([keyword]) => keyword !== "$schema"),
  );
  const response = await credentials.fetch(
    "model_invocation",
    new URL("/v1/responses", gbrainUrl),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "codex",
        instructions,
        input: [{ role: "user", content: input }],
        text: { format: { type: "json_schema", name, schema: jsonSchema, strict: true } },
        store: false,
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`Model request ${name} failed with status ${response.status}.`);
  }
  const text = responsesOutputSchema
    .parse(await response.json())
    .output.flatMap(item => item.content ?? [])
    .find(content => content.type === "output_text")?.text;
  if (text === undefined) throw new Error(`Model request ${name} returned no text.`);
  return schema.parse(JSON.parse(text));
}

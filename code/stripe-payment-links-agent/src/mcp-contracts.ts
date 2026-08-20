import { z } from "zod";

const boundedText = z.string().trim().min(1).max(20_000);
const conversationTurnSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: boundedText,
  })
  .strict();

// The MCP caller owns conversation history. A requestId identifies one durable
// turn, so retrying it replays the completed result instead of acting twice.
export const stripeQuestionSchema = z
  .object({
    requestId: z.string().trim().min(1).max(200),
    question: boundedText,
    conversation: z.array(conversationTurnSchema).max(20).optional(),
  })
  .strict();

export type StripeQuestion = z.infer<typeof stripeQuestionSchema>;

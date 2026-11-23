import { z } from "zod";

const boundedText = z.string().trim().min(1).max(20_000);
// The MCP ingress refuses a body over 512 KB: a question and 20 turns of this
// size stay under it even in three-byte UTF-8 text.
const conversationTurnSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: z.string().trim().min(1).max(6_000)
      .describe("Up to 6 000 characters; shorten a longer turn to what matters."),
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

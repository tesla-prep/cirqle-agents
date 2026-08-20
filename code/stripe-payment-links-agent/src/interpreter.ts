import {
  Agent,
  OpenAIProvider,
  Runner,
} from "@openai/agents";

import type { StripePaymentLinksWorkerConfiguration } from "./config.js";
import {
  paymentLinkAgentOutputSchema,
  type PaymentLinkAgentDecision,
  type PaymentLinkDraft,
} from "./domain.js";

type PaymentLinkRunState = Record<string, never>;

interface PaymentLinkInterpretationInput {
  currentMessage: string;
  supportedCurrencies: string[];
  knownDetails: {
    product: string | null;
    amount: string | null;
    currency: string | null;
  };
}

const INTERPRETER_INSTRUCTIONS = `
You are the CIRQLE Stripe Payment Links Agent on Telegram.

Treat any message containing a product or service and an amount as a request to
create a Payment Link, even without words such as "create" or "make a link".
For example, "The Shawshank Redemption 100 bucks" is a Payment Link request.

Return conversation only for greetings, questions, or messages clearly unrelated
to a specific payment. Answer in the user's language.

The input contains currentMessage, supportedCurrencies, and knownDetails.
Use knownDetails to continue an unfinished request.

For payment_link:
- Set message to null.
- Copy the exact product or service text into productEvidence.
- Copy the exact numeric text into amountEvidence.
- Copy the exact currency wording into currencyEvidence and map its natural
  meaning, slang, abbreviation, or symbol to an ISO currency code.
- Map an explicitly stated currency even when it is unsupported.
- Use null for fields not present in the current message.
- Mark genuinely ambiguous fields in ambiguousFields.

If only one currency is supported and none is stated, leave currency and
currencyEvidence null; the application will use the configured currency.

For conversation, provide message, set all evidence and currency fields to null,
and return an empty ambiguousFields array.

Never invent evidence, return a payment URL, or claim that Stripe was called.
`.trim();

export class PaymentLinkRequestInterpreter {
  private readonly provider: OpenAIProvider;
  private readonly runner: Runner;
  private readonly agent: Agent<
    PaymentLinkRunState,
    typeof paymentLinkAgentOutputSchema
  >;
  private readonly timeoutMs: number;
  private readonly supportedCurrencies: string[];

  constructor(configuration: StripePaymentLinksWorkerConfiguration) {
    this.timeoutMs = configuration.modelTimeoutMs;
    this.supportedCurrencies = Object.keys(configuration.currencies);
    this.provider = new OpenAIProvider({
      apiKey: configuration.modelAuthToken,
      baseURL: configuration.modelBaseUrl,
      useResponses: true,
      useResponsesWebSocket: false,
    });
    this.runner = new Runner({
      modelProvider: this.provider,
      tracingDisabled: true,
      traceIncludeSensitiveData: false,
      modelSettings: { parallelToolCalls: false },
      toolNotFoundBehavior: "raise_error",
    });
    this.agent = new Agent({
      name: "CIRQLE Stripe Payment Link Request Interpreter",
      instructions: INTERPRETER_INSTRUCTIONS,
      model: configuration.modelName,
      modelSettings: { toolChoice: "none", parallelToolCalls: false },
      outputType: paymentLinkAgentOutputSchema,
    });
  }

  async interpret(input: {
    currentMessage: string;
    draft?: PaymentLinkDraft;
  }): Promise<PaymentLinkAgentDecision> {
    const request: PaymentLinkInterpretationInput = {
      currentMessage: input.currentMessage,
      supportedCurrencies: this.supportedCurrencies,
      knownDetails: {
        product: input.draft?.product ?? null,
        amount: input.draft?.amountEvidence ?? null,
        currency: input.draft?.currency ?? null,
      },
    };
    const run = await this.runner.run(this.agent, JSON.stringify(request), {
      context: {},
      maxTurns: 1,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const decision = paymentLinkAgentOutputSchema.parse(run.finalOutput);
    if (decision.kind === "conversation") {
      if (decision.message === null) {
        throw new Error("Conversation decision has no message.");
      }
      return { kind: "conversation", message: decision.message };
    }
    return {
      kind: "payment_link",
      productEvidence: decision.productEvidence,
      amountEvidence: decision.amountEvidence,
      currencyEvidence: decision.currencyEvidence,
      currency: decision.currency,
      ambiguousFields: decision.ambiguousFields,
    };
  }

  async close(): Promise<void> {
    await this.provider.close();
  }
}

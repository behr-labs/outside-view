import { describe, expect, it } from "vitest";
import { PROMPT_VERSION } from "../src/config/prompts.ts";
import { parseUserConfig } from "../src/config/schema.ts";
import { GuardError } from "../src/guard.ts";
import { ModelCallError } from "../src/openrouter/client.ts";
import { runIndependentView, ToolInputError } from "../src/tools/independent-view.ts";
import { servedModel } from "./helpers.ts";

// Invented content throughout. The model provider is mocked.
const QUESTION = "INVENTED-QUESTION should we lease or buy the delivery vans?";
const CONTEXT = "INVENTED-CONTEXT twelve vans, five-year horizon.";

const reply = {
  answer:
    "Lease. Twelve vans over five years is a short enough horizon that preserving cash matters more " +
    "than the lower lifetime cost of buying.",
  claims: [{ claim: "Leasing preserves cash.", type: "fact", confidence: 70 }],
  weakest_assumption: "Residual values hold.",
  opposing_case: "Buying is cheaper over ten years.",
  would_change_my_mind: "A longer horizon.",
};

interface Sent {
  url: string;
  body: Record<string, unknown>;
}

function harness(rawConfig: Record<string, unknown> = {}, model = "google/gemini-4-neon") {
  const sent: Sent[] = [];
  const context = {
    config: parseUserConfig(JSON.stringify(rawConfig)),
    apiKey: "test-key-not-real",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return Response.json({
        model: servedModel(model),
        provider: model.startsWith("google/") ? "Google" : "Azure",
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 5, completion_tokens: 9, cost: 0.002 },
      });
    }) as typeof fetch,
  };
  return { sent, context };
}

function systemPrompt(sent: Sent[]): string {
  const messages = sent[0]?.body.messages as { role: string; content: string }[];
  return messages.find((message) => message.role === "system")?.content ?? "";
}

function userMessage(sent: Sent[]): string {
  const messages = sent[0]?.body.messages as { role: string; content: string }[];
  return messages.find((message) => message.role === "user")?.content ?? "";
}

describe("independent_view", () => {
  it("calls the second model with the neutral lens and low effort by default", async () => {
    const { sent, context } = harness();
    const result = await runIndependentView({ question: QUESTION }, context);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body.model).toBe("google/gemini-4-neon");
    expect(sent[0]?.body.reasoning).toEqual({ effort: "low" });
    expect(result.lens).toBe("neutral");
    expect(result.effort).toBe("low");
    expect(result.prompt_version).toBe(PROMPT_VERSION);
    expect(result.response).toEqual(reply);
    expect(result.call_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.provider_served).toBe("Google");
    expect(result.retention).toBe("safety");
    expect(result.endpoint).toBe("global");
  });

  it("sends the question verbatim and the context only when given", async () => {
    const first = harness();
    await runIndependentView({ question: QUESTION }, first.context);
    expect(userMessage(first.sent)).toContain(QUESTION);
    expect(userMessage(first.sent)).not.toContain("Context");

    const second = harness();
    await runIndependentView({ question: QUESTION, context: CONTEXT }, second.context);
    expect(userMessage(second.sent)).toContain(CONTEXT);
  });

  it("does not echo the inputs in the result", async () => {
    const { context } = harness();
    const result = await runIndependentView({ question: QUESTION, context: CONTEXT }, context);
    const text = JSON.stringify(result);
    expect(text).not.toContain("INVENTED-QUESTION");
    expect(text).not.toContain("INVENTED-CONTEXT");
  });

  it("uses the configured persona and a configured lens", async () => {
    const { sent, context } = harness({
      persona: "an invented reader",
      lenses: { owl: "Think like an owl." },
    });
    const result = await runIndependentView({ question: QUESTION, lens: "owl" }, context);
    expect(systemPrompt(sent)).toContain("an invented reader");
    expect(systemPrompt(sent).startsWith("Think like an owl.")).toBe(true);
    expect(result.lens).toBe("owl");
  });

  it("refuses an unknown lens without sending anything", async () => {
    const { sent, context } = harness();
    await expect(runIndependentView({ question: QUESTION, lens: "nope" }, context)).rejects.toThrow(
      ToolInputError,
    );
    expect(sent).toHaveLength(0);
  });

  it("honours effort and an allowlisted model override", async () => {
    const { sent, context } = harness({}, "~openai/gpt-astra-latest");
    const result = await runIndependentView(
      { question: QUESTION, effort: "high", model: "~openai/gpt-astra-latest" },
      context,
    );
    expect(sent[0]?.body.model).toBe("~openai/gpt-astra-latest");
    expect(result.retention).toBe("safety");
    expect(result.effort).toBe("high");
  });

  it("refuses a model that is not on the allowlist without sending anything", async () => {
    const { sent, context } = harness();
    await expect(
      runIndependentView({ question: QUESTION, model: "google/other-model" }, context),
    ).rejects.toThrow(ModelCallError);
    expect(sent).toHaveLength(0);
  });

  it("stops at the tripwire unless the call confirms the material is not confidential", async () => {
    const blocked = harness({ denylist: ["vans"] });
    await expect(runIndependentView({ question: QUESTION }, blocked.context)).rejects.toThrow(GuardError);
    expect(blocked.sent).toHaveLength(0);

    const inContext = harness({ denylist: ["twelve"] });
    await expect(
      runIndependentView({ question: "plain", context: CONTEXT }, inContext.context),
    ).rejects.toThrow(GuardError);
    expect(inContext.sent).toHaveLength(0);

    const confirmed = harness({ denylist: ["vans"] });
    await runIndependentView({ question: QUESTION, confirm_non_confidential: true }, confirmed.context);
    expect(confirmed.sent).toHaveLength(1);
  });

  it("enforces the input cap across question and context", async () => {
    const { sent, context } = harness({ caps: { max_input_chars: 50 } });
    await expect(
      runIndependentView({ question: "q".repeat(30), context: "c".repeat(21) }, context),
    ).rejects.toThrow(GuardError);
    expect(sent).toHaveLength(0);
  });
});

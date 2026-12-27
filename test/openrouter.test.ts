import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildRequest, callModel, type ModelCallDeps, ModelCallError } from "../src/openrouter/client.ts";
import { policyFor } from "../src/openrouter/policy.ts";

// Invented models, questions and answers throughout. Nothing here touches the network.
const OPENAI = "openai/test-judge";
const GOOGLE = "google/test-second";
const output = z.strictObject({ answer: z.string().min(1) });

const SECRET_QUESTION = "INVENTED-QUESTION-TEXT";
const SECRET_ANSWER = "INVENTED-ANSWER-TEXT";

function request(model: string) {
  return {
    model,
    effort: "high" as const,
    system: "system text",
    user: SECRET_QUESTION,
    output,
    outputName: "test_output",
  };
}

interface Seen {
  url: string;
  init: RequestInit;
}

function deps(reply: () => Response | Promise<Response>, seen: Seen[] = []): ModelCallDeps {
  return {
    apiKey: "test-key-not-real",
    region: "global",
    allowedModels: [OPENAI, GOOGLE, "other/unlisted-vendor"],
    maxOutputTokens: 1234,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), init: init ?? {} });
      return reply();
    }) as typeof fetch,
  };
}

function completion(overrides: Record<string, unknown> = {}): Response {
  return Response.json({
    model: `${OPENAI}-20260101`,
    provider: "Azure",
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ answer: SECRET_ANSWER }) } }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 20,
      cost: 0.0123,
      completion_tokens_details: { reasoning_tokens: 7 },
    },
    ...overrides,
  });
}

async function failure(promise: Promise<unknown>): Promise<ModelCallError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ModelCallError);
    return error as ModelCallError;
  }
  throw new Error("expected the call to fail");
}

describe("retention policy", () => {
  it("pins OpenAI models to Azure as safety retention", () => {
    expect(policyFor(OPENAI, "global")).toEqual({
      providerTag: "azure",
      providerName: "Azure",
      retention: "safety",
      maxTokensParam: "max_completion_tokens",
      outputModes: ["native", "prompted"],
    });
    expect(policyFor(OPENAI, "eu")?.providerTag).toBe("azure/eu");
  });

  it("pins Google models to Vertex, never AI Studio, as safety retention", () => {
    for (const region of ["global", "eu"] as const) {
      const policy = policyFor(GOOGLE, region);
      expect(policy?.providerTag.startsWith("google-vertex/")).toBe(true);
      expect(policy?.providerTag).not.toContain("ai-studio");
      expect(policy?.retention).toBe("safety");
    }
  });

  it("gives an alias its vendor's policy", () => {
    expect(policyFor("~openai/gpt-astra-latest", "global")).toEqual(policyFor(OPENAI, "global"));
    expect(policyFor("~openai/gpt-astra-latest:online", "global")).toBeUndefined();
    expect(policyFor("~other/some-latest", "global")).toBeUndefined();
  });

  it("has no policy for other vendors, variant suffixes or malformed IDs", () => {
    expect(policyFor("other/unlisted-vendor", "global")).toBeUndefined();
    expect(policyFor(`${OPENAI}:online`, "global")).toBeUndefined();
    expect(policyFor("novendor", "global")).toBeUndefined();
  });
});

describe("every outgoing request", () => {
  it.each([
    [OPENAI, "azure", "max_completion_tokens"],
    [GOOGLE, "google-vertex/global", "max_tokens"],
  ])("for %s carries the pinned provider, retention and no fallbacks", (model, tag, tokensParam) => {
    const { body } = buildRequest(
      request(model),
      deps(() => completion()),
    );
    expect(body.provider).toEqual({
      only: [tag],
      order: [tag],
      allow_fallbacks: false,
      data_collection: "deny",
      zdr: true,
      require_parameters: true,
    });
    expect(body.model).toBe(model);
    expect(body[tokensParam]).toBe(1234);
    expect(body.stream).toBe(false);
  });

  it("never carries tools, model fallbacks or an enabled plugin", () => {
    for (const model of [OPENAI, GOOGLE]) {
      const { body } = buildRequest(
        request(model),
        deps(() => completion()),
      );
      expect(body).not.toHaveProperty("tools");
      expect(body).not.toHaveProperty("tool_choice");
      expect(body).not.toHaveProperty("models");
      expect(body).not.toHaveProperty("route");
      const plugins = body.plugins as { id: string; enabled: boolean }[];
      expect(plugins.length).toBeGreaterThan(0);
      expect(plugins.every((plugin) => plugin.enabled === false)).toBe(true);
      expect(plugins.map((plugin) => plugin.id)).toContain("web");
    }
  });

  it("asks for the fixed output shape", () => {
    const { body } = buildRequest(
      request(OPENAI),
      deps(() => completion()),
    );
    expect(body.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "test_output",
        strict: true,
        schema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
          additionalProperties: false,
        },
      },
    });
  });

  it("uses the pinned regional tags and host when the region is eu", async () => {
    const seen: Seen[] = [];
    const euDeps = { ...deps(() => completion(), seen), region: "eu" as const };
    expect((buildRequest(request(GOOGLE), euDeps).body.provider as { only: string[] }).only).toEqual([
      "google-vertex/eu",
    ]);
    await callModel(request(OPENAI), euDeps);
    expect(seen[0]?.url).toBe("https://eu.openrouter.ai/api/v1/chat/completions");
  });

  it("is refused before sending when the model is not allowlisted or has no policy", async () => {
    const seen: Seen[] = [];
    const d = deps(() => completion(), seen);
    expect((await failure(callModel(request("openai/not-listed"), d))).code).toBe("model_not_allowed");
    expect((await failure(callModel(request("other/unlisted-vendor"), d))).code).toBe("no_policy");
    expect(seen).toHaveLength(0);
  });

  it("puts content only in the POST body, never in the URL", async () => {
    const seen: Seen[] = [];
    await callModel(
      request(OPENAI),
      deps(() => completion(), seen),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(seen[0]?.init.method).toBe("POST");
    expect(String(seen[0]?.init.body)).toContain(SECRET_QUESTION);
    expect(String(seen[0]?.init.body)).not.toContain("test-key-not-real");
  });
});

describe("a model reply", () => {
  it("is returned with provenance, retention class and usage", async () => {
    const result = await callModel(
      request(OPENAI),
      deps(() => completion()),
    );
    expect(result.response).toEqual({ answer: SECRET_ANSWER });
    expect(result.parse_failed).toBe(false);
    expect(result).not.toHaveProperty("raw_text");
    expect(result.model).toBe(OPENAI);
    expect(result.model_version_served).toBe(`${OPENAI}-20260101`);
    expect(result.provider_served).toBe("Azure");
    expect(result.retention).toBe("safety");
    expect(result.endpoint).toBe("global");
    expect(result.usage).toEqual({
      prompt_tokens: 10,
      completion_tokens: 20,
      reasoning_tokens: 7,
      cost_usd: 0.0123,
    });
  });

  it("does not echo the inputs back", async () => {
    const result = await callModel(
      request(OPENAI),
      deps(() => completion()),
    );
    expect(JSON.stringify(result)).not.toContain(SECRET_QUESTION);
  });

  it.each([
    ["another provider", { provider: "OpenAI" }],
    ["AI Studio for a Google model", { provider: "Google AI Studio", model: GOOGLE }],
    ["no provider at all", { provider: null }],
  ])("from %s is discarded", async (_label, overrides) => {
    const model = "model" in overrides ? GOOGLE : OPENAI;
    const error = await failure(
      callModel(
        request(model),
        deps(() => completion(overrides)),
      ),
    );
    expect(error.code).toBe("wrong_provider");
    expect(error.message).not.toContain(SECRET_ANSWER);
    expect(JSON.stringify(error)).not.toContain(SECRET_ANSWER);
  });

  it.each([
    ["a sibling model that shares the prefix", `${OPENAI}-mini`],
    ["a longer model name", `${OPENAI}x`],
    ["a numbered variant that is not a date", `${OPENAI}-4-32k`],
  ])("from %s is discarded", async (_label, model) => {
    const error = await failure(
      callModel(
        request(OPENAI),
        deps(() => completion({ model })),
      ),
    );
    expect(error.code).toBe("wrong_model");
  });

  it("is accepted from the exact model ID or a dated version of it", async () => {
    for (const model of [OPENAI, `${OPENAI}-20260101`, `${OPENAI}-2026-01-01`]) {
      const result = await callModel(
        request(OPENAI),
        deps(() => completion({ model })),
      );
      expect(result.model_version_served).toBe(model);
    }
  });

  it("to an alias is accepted from a numbered version of that family only", async () => {
    const alias = "~openai/gpt-astra-latest";
    const call = (model: string) =>
      callModel(request(alias), { ...deps(() => completion({ model })), allowedModels: [alias] });
    for (const model of ["openai/gpt-6.3-astra", "openai/gpt-6.3-astra-20261211", "openai/gpt-7-astra"]) {
      const result = await call(model);
      expect(result.model).toBe(alias);
      expect(result.model_version_served).toBe(model);
    }
    for (const model of [
      "openai/gpt-6.3-sol",
      "openai/gpt-6.3-astra-pro",
      "openai/gpt-6.3-astra-mini-20261211",
      "openai/gpt-astra",
      "google/gpt-6.3-astra",
      alias,
    ]) {
      expect((await failure(call(model))).code).toBe("wrong_model");
    }
  });

  it("from a different model is discarded", async () => {
    const error = await failure(
      callModel(
        request(OPENAI),
        deps(() => completion({ model: "openai/something-else" })),
      ),
    );
    expect(error.code).toBe("wrong_model");
  });

  it.each([
    ["the output budget ran out", [{ finish_reason: "length", message: { content: '{"answer":"par' } }]],
    ["the content is empty", [{ finish_reason: "stop", message: { content: "" } }]],
    ["the content is missing", [{ finish_reason: "length", message: { content: null } }]],
  ])("is an error, not a result, when %s", async (_label, choices) => {
    const error = await failure(
      callModel(
        request(OPENAI),
        deps(() => completion({ choices })),
      ),
    );
    expect(error.code).toBe("truncated");
  });

  it("that the model refused is an error", async () => {
    const choices = [{ finish_reason: "content_filter", message: { content: null, refusal: "no" } }];
    expect(
      (
        await failure(
          callModel(
            request(OPENAI),
            deps(() => completion({ choices })),
          ),
        )
      ).code,
    ).toBe("content_filtered");
  });

  it.each([
    ["is not JSON", "not json at all"],
    ["has the wrong shape", JSON.stringify({ answer: 5, extra: true })],
  ])("comes back as raw text with a parse-failure flag when it %s", async (_label, content) => {
    const choices = [{ finish_reason: "stop", message: { content } }];
    const seen: Seen[] = [];
    const result = await callModel(
      request(OPENAI),
      deps(() => completion({ choices }), seen),
    );
    expect(result.parse_failed).toBe(true);
    expect(result.structured_output).toBe("failed");
    expect(result.response).toBeNull();
    expect(result.raw_text).toBe(content);
    // One native attempt, one prompted retry, then it gives up.
    expect(seen).toHaveLength(2);
    expect(result.attempts).toBe(2);
    // Usage is the sum of both attempts.
    expect(result.usage.cost_usd).toBeCloseTo(0.0246);
  });

  it("is accepted inside a Markdown code fence", async () => {
    const content = `\`\`\`json\n${JSON.stringify({ answer: "fenced" })}\n\`\`\``;
    const choices = [{ finish_reason: "stop", message: { content } }];
    const result = await callModel(
      request(OPENAI),
      deps(() => completion({ choices })),
    );
    expect(result.response).toEqual({ answer: "fenced" });
  });
});

describe("the structured-output fallback", () => {
  const good = () => completion();
  const bad = () => completion({ choices: [{ finish_reason: "stop", message: { content: "not json" } }] });

  function sequence(...replies: (() => Response)[]): { d: ModelCallDeps; seen: Seen[] } {
    const seen: Seen[] = [];
    let index = 0;
    const d = deps(() => {
      const reply = replies[Math.min(index, replies.length - 1)];
      index += 1;
      if (reply === undefined) {
        throw new Error("no reply configured");
      }
      return reply();
    }, seen);
    return { d, seen };
  }

  function bodyOf(seen: Seen[], index: number): Record<string, unknown> {
    return JSON.parse(String(seen[index]?.init.body)) as Record<string, unknown>;
  }

  it("makes one call when the provider honours the schema", async () => {
    const { d, seen } = sequence(good);
    const result = await callModel(request(OPENAI), d);
    expect(seen).toHaveLength(1);
    expect(result.structured_output).toBe("native");
    expect(result.attempts).toBe(1);
  });

  it("retries once with the schema in the prompt when the first reply does not fit", async () => {
    const { d, seen } = sequence(bad, good);
    const result = await callModel(request(OPENAI), d);
    expect(seen).toHaveLength(2);
    expect(result.structured_output).toBe("prompted");
    expect(result.parse_failed).toBe(false);
    expect(result.response).toEqual({ answer: SECRET_ANSWER });

    const first = bodyOf(seen, 0);
    const retry = bodyOf(seen, 1);
    expect(first).toHaveProperty("response_format");
    expect(retry).not.toHaveProperty("response_format");
    const system = (retry.messages as { role: string; content: string }[])[0]?.content ?? "";
    expect(system).toContain("JSON Schema");
    expect(system).toContain('"answer"');
    // The retry is held to exactly the same routing policy.
    expect(retry.provider).toEqual(first.provider);
    expect(retry).not.toHaveProperty("tools");
    expect(retry.plugins).toEqual(first.plugins);
  });

  it("retries with the prompt when the pinned endpoint cannot enforce a schema", async () => {
    const { d, seen } = sequence(() => Response.json({ error: { code: 404 } }, { status: 404 }), good);
    const result = await callModel(request(OPENAI), d);
    expect(seen).toHaveLength(2);
    expect(result.structured_output).toBe("prompted");
  });

  it("fails closed when the pinned endpoint is unavailable for both attempts", async () => {
    const { d, seen } = sequence(() => Response.json({ error: { code: 503 } }, { status: 503 }));
    const error = await failure(callModel(request(OPENAI), d));
    expect(error.code).toBe("no_compliant_endpoint");
    expect(seen).toHaveLength(2);
  });

  it("does not retry other failures", async () => {
    for (const status of [401, 402, 403, 429, 500]) {
      const { d, seen } = sequence(() => Response.json({ error: { code: status } }, { status }));
      await failure(callModel(request(OPENAI), d));
      expect(seen).toHaveLength(1);
    }
  });

  it("still checks the provider on the retry and discards a wrong one", async () => {
    const { d } = sequence(bad, () => completion({ provider: "OpenAI" }));
    expect((await failure(callModel(request(OPENAI), d))).code).toBe("wrong_provider");
  });
});

describe("the output mode order", () => {
  it("is native first for OpenAI and prompted first for Google", () => {
    expect(policyFor(OPENAI, "global")?.outputModes).toEqual(["native", "prompted"]);
    expect(policyFor(GOOGLE, "global")?.outputModes).toEqual(["prompted", "native"]);
    const fake = deps(() => completion());
    expect(buildRequest(request(OPENAI), fake).body).toHaveProperty("response_format");
    expect(buildRequest(request(GOOGLE), fake).body).not.toHaveProperty("response_format");
  });
});

describe("a reply that fits the shape but holds no answer", () => {
  const withCheck = { ...request(OPENAI), isEmpty: (value: { answer: string }) => value.answer === "EMPTY" };
  const reply = (answer: string) => () =>
    completion({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ answer }) } }] });

  function sequence(...replies: (() => Response)[]): { d: ModelCallDeps; seen: Seen[] } {
    const seen: Seen[] = [];
    let index = 0;
    const d = deps(() => {
      const next = replies[Math.min(index, replies.length - 1)];
      index += 1;
      if (next === undefined) {
        throw new Error("no reply configured");
      }
      return next();
    }, seen);
    return { d, seen };
  }

  it("is retried once in the other output mode", async () => {
    const { d, seen } = sequence(reply("EMPTY"), reply(SECRET_ANSWER));
    const result = await callModel(withCheck, d);
    expect(seen).toHaveLength(2);
    expect(result).toMatchObject({
      response: { answer: SECRET_ANSWER },
      empty_answer: false,
      parse_failed: false,
      structured_output: "prompted",
      attempts: 2,
    });
    // Both attempts are paid for and both are counted.
    expect(result.usage.cost_usd).toBeCloseTo(0.0246);
  });

  it("comes back flagged, with the reply dropped, when the retry is empty too", async () => {
    const { d, seen } = sequence(reply("EMPTY"));
    const result = await callModel(withCheck, d);
    expect(seen).toHaveLength(2);
    expect(result).toMatchObject({
      response: null,
      empty_answer: true,
      parse_failed: false,
      structured_output: "failed",
      attempts: 2,
    });
    expect(result).not.toHaveProperty("raw_text");
  });

  it("comes back flagged, not as a timeout, when the retry runs out of time", async () => {
    const { d, seen } = sequence(reply("EMPTY"), () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    const result = await callModel(withCheck, d);
    expect(seen).toHaveLength(2);
    expect(result).toMatchObject({ response: null, empty_answer: true, structured_output: "failed" });
  });

  it("is not retried when the retry could not finish before the deadline", async () => {
    const seen: Seen[] = [];
    const d: ModelCallDeps = {
      ...deps(async () => {
        // The first reply takes 60 ms and leaves 40 ms: too little for another 60 ms call.
        await new Promise((resolve) => setTimeout(resolve, 60));
        return reply("EMPTY")();
      }, seen),
      deadlineAt: Date.now() + 100,
    };
    const result = await callModel(withCheck, d);
    expect(seen).toHaveLength(1);
    expect(result).toMatchObject({ response: null, empty_answer: true, attempts: 1 });
  });

  it("is accepted when the request sets no check", async () => {
    const { d, seen } = sequence(reply("EMPTY"));
    const result = await callModel(request(OPENAI), d);
    expect(seen).toHaveLength(1);
    expect(result.empty_answer).toBe(false);
  });
});

describe("the call deadline", () => {
  it("refuses to start a call when no time is left", async () => {
    const seen: Seen[] = [];
    const d = { ...deps(() => completion(), seen), deadlineAt: Date.now() - 1 };
    expect((await failure(callModel(request(OPENAI), d))).code).toBe("timeout");
    expect(seen).toHaveLength(0);
  });
});

describe("upstream failures", () => {
  const upstreamText = "UPSTREAM-TEXT-THAT-MAY-ECHO-INPUT";

  it.each([
    [401, "upstream_auth"],
    [402, "upstream_credits"],
    [403, "upstream_refused"],
    [404, "no_compliant_endpoint"],
    [503, "no_compliant_endpoint"],
    [429, "upstream_rate_limited"],
    [504, "timeout"],
    [500, "upstream_error"],
  ])("HTTP %i becomes %s without passing on upstream text", async (status, code) => {
    const reply = () => Response.json({ error: { code: status, message: upstreamText } }, { status });
    const error = await failure(callModel(request(OPENAI), deps(reply)));
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
    expect(error.message).not.toContain(upstreamText);
  });

  it("treats an error object inside HTTP 200 as a failure", async () => {
    const reply = () =>
      Response.json({ error: { code: 503, message: upstreamText, metadata: { raw: upstreamText } } });
    const error = await failure(callModel(request(OPENAI), deps(reply)));
    expect(error.code).toBe("no_compliant_endpoint");
    expect(error.message).not.toContain(upstreamText);
  });

  it("reports an unexpected reply shape and a non-JSON reply", async () => {
    expect(
      (
        await failure(
          callModel(
            request(OPENAI),
            deps(() => Response.json({ hello: 1 })),
          ),
        )
      ).code,
    ).toBe("bad_response");
    expect(
      (
        await failure(
          callModel(
            request(OPENAI),
            deps(() => new Response("<html>")),
          ),
        )
      ).code,
    ).toBe("bad_response");
  });

  it("reports a timeout that fires while the reply body is still being read", async () => {
    const slowBody = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new DOMException("The operation timed out.", "TimeoutError"));
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const error = await failure(callModel(request(OPENAI), deps(slowBody)));
    expect(error.code).toBe("timeout");
  });

  it("reports a network failure and a timeout without detail", async () => {
    const network = deps(() => {
      throw new TypeError(`fetch failed: ${upstreamText}`);
    });
    const networkError = await failure(callModel(request(OPENAI), network));
    expect(networkError.code).toBe("network");
    expect(networkError.message).not.toContain(upstreamText);
    expect(networkError.causeCode).toBe("TypeError");

    const reset = deps(() => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: { code: "ECONNRESET", message: upstreamText },
      });
    });
    const resetError = await failure(callModel(request(OPENAI), reset));
    expect(resetError.causeCode).toBe("ECONNRESET");
    expect(JSON.stringify({ ...resetError })).not.toContain(upstreamText);

    const slow = deps(() => {
      throw new DOMException("timed out", "TimeoutError");
    });
    expect((await failure(callModel(request(OPENAI), slow))).code).toBe("timeout");
  });
});

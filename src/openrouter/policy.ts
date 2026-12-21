// Per-model routing and retention policy.
//
// Every model call is pinned to one upstream provider and carries a retention
// requirement. The policy is decided here, in code, from the model's vendor.
// It does not rely on any setting in the OpenRouter account.
//
// - OpenAI models: served by Azure only, strict zero data retention.
// - Google models: served by Vertex only, never AI Studio. Vertex is a
//   "safety retention" endpoint: prompts and responses may be kept for abuse
//   monitoring and are not used for training. That is accepted for Google
//   models and nothing weaker is.
// - Anthropic models: served by Anthropic only, on the account owner's own
//   Anthropic key (OpenRouter BYOK). Anthropic does not train on API data and
//   keeps only content flagged for abuse, so this is "safety" retention. Such
//   a key is not declared zero-retention, so these requests do not demand
//   ZDR; data collection is still denied and fallbacks are still off. The
//   main server's tools never call these models (`assertVendorIndependence`
//   and the default allowlist); the pull-request reviewer in `pr-review/` does.
// - Any other vendor: no policy, so the model cannot be called.
//
// The code pins the provider and checks which provider answered. It cannot
// verify what a provider actually retains.

export type Region = "global" | "eu";

/**
 * How the fixed output shape is obtained. "native": the provider enforces the
 * JSON schema. "prompted": the schema goes into the system prompt. Either way
 * the reply is validated in full before it is returned.
 */
export type OutputMode = "native" | "prompted";

/** "zdr": strict zero data retention. "safety": retention for abuse monitoring only. */
export type RetentionClass = "zdr" | "safety";

export interface ModelPolicy {
  /** OpenRouter endpoint tag the request is pinned to. */
  readonly providerTag: string;
  /** Provider name OpenRouter reports in the response when that endpoint served the call. */
  readonly providerName: string;
  readonly retention: RetentionClass;
  /** Name of the output-budget parameter this endpoint accepts. */
  readonly maxTokensParam: "max_tokens" | "max_completion_tokens";
  /** The output modes to try, in order. The second is used only when the first reply is unusable. */
  readonly outputModes: readonly [OutputMode, OutputMode];
  /** Whether the request demands zero-retention endpoints (`provider.zdr`). */
  readonly requireZdr: boolean;
}

interface VendorPolicy {
  readonly tags: Readonly<Record<Region, string>>;
  readonly providerName: string;
  readonly retention: RetentionClass;
  readonly maxTokensParam: ModelPolicy["maxTokensParam"];
  readonly outputModes: ModelPolicy["outputModes"];
  readonly requireZdr: boolean;
}

const VENDOR_POLICIES: Readonly<Record<string, VendorPolicy>> = {
  openai: {
    tags: { global: "azure", eu: "azure/eu" },
    providerName: "Azure",
    retention: "zdr",
    maxTokensParam: "max_completion_tokens",
    outputModes: ["native", "prompted"],
    requireZdr: true,
  },
  google: {
    tags: { global: "google-vertex/global", eu: "google-vertex/eu" },
    providerName: "Google",
    retention: "safety",
    maxTokensParam: "max_tokens",
    // Prompted first. With the schema enforced by Vertex and high reasoning
    // effort, the model at times returned a well-formed object holding a few
    // stray words and no answer: 8 of 28 live calls on one long input in
    // November 2026, against 0 of 19 with the schema in the prompt.
    outputModes: ["prompted", "native"],
    requireZdr: true,
  },
  anthropic: {
    // OpenRouter has no EU endpoint for Anthropic: the EU region pins the same one.
    tags: { global: "anthropic", eu: "anthropic" },
    providerName: "Anthropic",
    retention: "safety",
    maxTokensParam: "max_tokens",
    outputModes: ["prompted", "native"],
    // A BYOK key is not a ZDR endpoint; demanding ZDR would filter it out.
    requireZdr: false,
  },
};

/** The vendor part of an OpenRouter model ID: "openai" for "openai/some-model". */
export function vendorOf(modelId: string): string {
  const slash = modelId.indexOf("/");
  return (slash === -1 ? modelId : modelId.slice(0, slash)).toLowerCase();
}

/** The policy for a model in a region, or undefined if the model may not be called at all. */
export function policyFor(modelId: string, region: Region): ModelPolicy | undefined {
  // Variant suffixes such as ":online" change routing or add plugins. Refuse them.
  if (modelId.includes(":") || !modelId.includes("/")) {
    return undefined;
  }
  const vendor = VENDOR_POLICIES[vendorOf(modelId)];
  if (vendor === undefined) {
    return undefined;
  }
  return {
    providerTag: vendor.tags[region],
    providerName: vendor.providerName,
    retention: vendor.retention,
    maxTokensParam: vendor.maxTokensParam,
    outputModes: vendor.outputModes,
    requireZdr: vendor.requireZdr,
  };
}

/** Vendors that have a policy, for error messages and documentation. */
export const SUPPORTED_VENDORS: readonly string[] = Object.keys(VENDOR_POLICIES);

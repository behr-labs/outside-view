// Per-model routing and retention policy.
//
// Every model call is pinned to one upstream provider and carries a retention
// requirement. The policy is decided here, in code, from the model's vendor.
// It does not rely on any setting in the OpenRouter account.
//
// - OpenAI models: served by Azure only.
// - Google models: served by Vertex only, never AI Studio.
// - Both are "safety retention" endpoints: prompts and responses may be kept
//   for abuse monitoring and are not used for training. Nothing weaker is
//   accepted. Azure's OpenAI endpoints were zero retention until late 2026;
//   OpenRouter's public list marks them as safety retention (read on
//   27 December 2026).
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
}

interface VendorPolicy {
  readonly tags: Readonly<Record<Region, string>>;
  readonly providerName: string;
  readonly retention: RetentionClass;
  readonly maxTokensParam: ModelPolicy["maxTokensParam"];
  readonly outputModes: ModelPolicy["outputModes"];
}

const VENDOR_POLICIES: Readonly<Record<string, VendorPolicy>> = {
  openai: {
    tags: { global: "azure", eu: "azure/eu" },
    providerName: "Azure",
    retention: "safety",
    maxTokensParam: "max_completion_tokens",
    outputModes: ["native", "prompted"],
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
  },
};

/**
 * The vendor part of an OpenRouter model ID: "openai" for "openai/some-model"
 * and for the alias "~openai/some-family-latest". The alias mark must not
 * survive here: with it, a chairman would look like a different vendor from
 * the answers it judges.
 */
export function vendorOf(modelId: string): string {
  const id = modelId.startsWith("~") ? modelId.slice(1) : modelId;
  const slash = id.indexOf("/");
  return (slash === -1 ? id : id.slice(0, slash)).toLowerCase();
}

/**
 * Whether a model that answered (or is listed) is the one requested.
 *
 * For a model ID: that ID itself, or it with a date suffix such as -20260131.
 * For an alias such as "~openai/gpt-astra-latest": any numbered version of
 * exactly that family, so "openai/gpt-6.3-astra" but not "openai/gpt-6.3-sol"
 * or "openai/gpt-6.3-astra-pro". The alias itself does not count, because it
 * does not say which version answered.
 */
export function isRequestedModel(served: string, requested: string): boolean {
  const a = served.trim().toLowerCase();
  const b = requested.toLowerCase();
  const alias = /^~(.+)-latest$/.exec(b);
  if (alias !== null) {
    // Drop the parts that are only numbers: the version, and a date if there is one.
    const family = a.replace(/-\d+(?:\.\d+)*(?=-|$)/g, "");
    return family !== a && family === alias[1];
  }
  if (a === b) {
    return true;
  }
  return a.startsWith(b) && /^-\d{4}-?\d{2}-?\d{2}$/.test(a.slice(b.length));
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
  };
}

/** Vendors that have a policy, for error messages and documentation. */
export const SUPPORTED_VENDORS: readonly string[] = Object.keys(VENDOR_POLICIES);

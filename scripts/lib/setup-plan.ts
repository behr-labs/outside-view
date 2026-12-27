// The decisions `just setup` makes, apart from the commands it runs. Pure, so
// they can be tested without a terminal, a network or a Cloudflare account.

/** The secrets a deployment cannot work without that scripts/secrets.ts asks for. */
export const REQUIRED_SECRETS = ["OPENROUTER_API_KEY"] as const;

export const MIN_NODE_MAJOR = 24;

/** True if `version` (process.versions.node, such as "24.3.0") is new enough to run the scripts. */
export function nodeIsNewEnough(version: string): boolean {
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  return Number.isInteger(major) && major >= MIN_NODE_MAJOR;
}

/**
 * The names in the output of `wrangler secret list --format json`, or undefined
 * when the output is not that list. Only names are read: Cloudflare never
 * returns a secret's value.
 */
export function secretNames(output: string): readonly string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const names: string[] = [];
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== "object" || entry === null || !("name" in entry) || typeof entry.name !== "string") {
      return undefined;
    }
    names.push(entry.name);
  }
  return names;
}

/** The required secrets that `present` does not hold. An unreadable list counts as all of them missing. */
export function missingSecrets(present: readonly string[] | undefined): readonly string[] {
  if (present === undefined) {
    return [...REQUIRED_SECRETS];
  }
  return REQUIRED_SECRETS.filter((name) => !present.includes(name));
}

/**
 * The file that lets one person sign in, from what they typed: the Access
 * application's audience tag and the address they sign in with. Undefined if
 * the Worker would not accept it, so the question is asked again. It keeps to
 * the Worker's own rules (src/config/schema.ts) without importing them, because
 * setup has to start, and say so, before the dependencies are installed.
 */
export function accessConfigText(typedAud: string, typedEmail: string): string | undefined {
  const aud = typedAud.trim().toLowerCase();
  const email = typedEmail.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(aud) || !/^(?=[\x21-\x7e]+$)[^@*]+@[^@*]+$/.test(email)) {
    return undefined;
  }
  return `${JSON.stringify({ aud, allowed_emails: [email] }, null, 2)}\n`;
}

/** A yes-or-no answer. Empty takes the default; anything unclear is undefined, so the question is asked again. */
export function readYesNo(typed: string, fallback: boolean): boolean | undefined {
  const text = typed.trim().toLowerCase();
  if (text === "") {
    return fallback;
  }
  if (text === "y" || text === "yes") {
    return true;
  }
  if (text === "n" || text === "no") {
    return false;
  }
  return undefined;
}

export interface DeployRecord {
  readonly commit: string;
  readonly workerUrl: string;
  readonly connectorUrl: string;
}

/** What scripts/deploy.ts wrote to deploy.json, or undefined if the text is not that. */
export function readDeployRecord(text: string): DeployRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const { commit, worker_url: workerUrl, connector_url: connectorUrl } = parsed as Record<string, unknown>;
  if (
    typeof commit !== "string" ||
    commit === "" ||
    typeof workerUrl !== "string" ||
    !workerUrl.startsWith("https://") ||
    typeof connectorUrl !== "string" ||
    connectorUrl === ""
  ) {
    return undefined;
  }
  return { commit, workerUrl, connectorUrl };
}

/** True if `record` is a deploy of `commit`, so the deploy step has nothing to do. */
export function alreadyDeployed(record: DeployRecord | undefined, commit: string): boolean {
  return record !== undefined && commit !== "" && record.commit === commit;
}

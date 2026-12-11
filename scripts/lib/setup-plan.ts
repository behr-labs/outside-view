// The decisions `just setup` makes, apart from the commands it runs. Pure, so
// they can be tested without a terminal, a network or a Cloudflare account.

/** The secrets a deployment cannot work without, in the order scripts/secrets.ts asks for them. */
export const REQUIRED_SECRETS = ["OPENROUTER_API_KEY", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"] as const;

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

export type Account =
  | { readonly kind: "id"; readonly id: number }
  | { readonly kind: "login"; readonly login: string }
  | { readonly kind: "invalid" };

// GitHub's own rule for a login: letters, digits and single hyphens, not at either end, at most 39.
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const NUMERIC_ID = /^[1-9][0-9]{0,14}$/;

/**
 * What the person typed when asked for their GitHub account: the numeric user
 * ID itself, or a login to look the ID up from. A leading "@" is accepted.
 * A login made only of digits is read as an ID; type "@123" to mean the login.
 */
export function readAccount(typed: string): Account {
  const text = typed.trim();
  if (NUMERIC_ID.test(text)) {
    return { kind: "id", id: Number(text) };
  }
  const login = text.startsWith("@") ? text.slice(1) : text;
  return LOGIN.test(login) ? { kind: "login", login } : { kind: "invalid" };
}

/** Where GitHub's public API describes one account. The login is validated first, so it needs no escaping. */
export function accountUrl(login: string): string {
  if (!LOGIN.test(login)) {
    throw new Error("not a GitHub login");
  }
  return `https://api.github.com/users/${login}`;
}

/** Where GitHub's public API describes the account with this numeric ID. */
export function accountByIdUrl(id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error("not a GitHub user ID");
  }
  return `https://api.github.com/user/${id}`;
}

export interface FoundAccount {
  readonly id: number;
  readonly login: string;
}

/**
 * The account in GitHub's reply. Undefined unless it is a person's account
 * with a positive whole-number ID: an organisation cannot sign in.
 */
export function foundAccount(body: unknown): FoundAccount | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const { id, login, type } = body as Record<string, unknown>;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    return undefined;
  }
  if (typeof login !== "string" || !LOGIN.test(login) || type !== "User") {
    return undefined;
  }
  return { id, login };
}

/** The smallest configuration that lets one account sign in. Every other setting keeps its default. */
export function firstConfigText(id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error("not a GitHub user ID");
  }
  return `${JSON.stringify({ allowed_github_ids: [id] }, null, 2)}\n`;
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
  readonly appName: string;
  readonly callbackUrl: string;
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
  const {
    commit,
    worker_url: workerUrl,
    connector_url: connectorUrl,
    github_oauth_app: app,
  } = parsed as Record<string, unknown>;
  if (typeof app !== "object" || app === null) {
    return undefined;
  }
  const { application_name: appName, authorization_callback_url: callbackUrl } = app as Record<
    string,
    unknown
  >;
  const values = [commit, workerUrl, connectorUrl, appName, callbackUrl];
  if (!values.every((value): value is string => typeof value === "string" && value !== "")) {
    return undefined;
  }
  const [a, b, c, d, e] = values as string[];
  if (!/^https:\/\//.test(b ?? "")) {
    return undefined;
  }
  return {
    commit: a ?? "",
    workerUrl: b ?? "",
    connectorUrl: c ?? "",
    appName: d ?? "",
    callbackUrl: e ?? "",
  };
}

/** True if `record` is a deploy of `commit`, so the deploy step has nothing to do. */
export function alreadyDeployed(record: DeployRecord | undefined, commit: string): boolean {
  return record !== undefined && commit !== "" && record.commit === commit;
}

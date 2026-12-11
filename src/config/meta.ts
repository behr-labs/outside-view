// Identity of this Worker as reported by the health route.
import pkg from "../../package.json" with { type: "json" };

export const NAME: string = pkg.name;
export const VERSION: string = pkg.version;

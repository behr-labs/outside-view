// Identity of this Worker as reported to MCP clients and by the stats tool.
import pkg from "../../package.json" with { type: "json" };

export const NAME: string = pkg.name;
export const VERSION: string = pkg.version;

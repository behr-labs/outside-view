// Worker entry point. The routing lives in app.ts.

import { handleRequest } from "./app.ts";

// The Durable Object that runs background jobs. The runtime finds it by this export.
export { ReviewJob } from "./jobs/job.ts";

export default {
  fetch(request, env, ctx): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

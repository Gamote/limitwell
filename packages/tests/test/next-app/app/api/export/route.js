import { byAddress, limiter } from "../../../lib/limits.js";

/** Sends a piece, and then stays open until its caller leaves. */
export const GET = limiter({ exports: byAddress }, async (request) => {
  const { signal } = limiter.held(request);
  const is = request.nextUrl.searchParams.get("is");
  const pieces = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("piece"));
      if (is === "short") controller.close();
      else if (is !== "deaf") signal.addEventListener("abort", () => controller.close());
    },
  });
  return new Response(pieces);
});

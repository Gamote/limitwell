import { byAddress, limiter } from "../../../../lib/limits.js";

export const GET = limiter({ perVisitor: byAddress }, async (request, { params }) => {
  const { id } = await params;
  return Response.json({ id, left: limiter.held(request)?.limits.perVisitor.left });
});

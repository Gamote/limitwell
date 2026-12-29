import { unauthorized } from "next/navigation";
import { byAddress, limiter } from "../../../lib/limits.js";

export const POST = limiter({ signIns: byAddress }, async (request) => {
  const { password } = await request.json();
  if (password !== "right") unauthorized();
  return Response.json({ user: "ada" });
});

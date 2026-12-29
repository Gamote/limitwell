import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { byAddress, limiter } from "../../../lib/limits.js";

export const GET = limiter({ perVisitor: byAddress }, async () => {
  (await cookies()).set("seen", "yes");
  redirect("/api/things?page=1;2");
});

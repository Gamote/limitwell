import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { limiter } from "../../../lib/limits.js";

const byUser = async () => {
  const user = (await cookies()).get("user")?.value;
  if (user === undefined) redirect("/login");
  return user;
};

export const GET = limiter({ perUser: byUser }, async () => Response.json(["mine"]));

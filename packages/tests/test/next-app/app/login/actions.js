"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { byAddress, limits } from "../../lib/limits.js";

export async function login(_previous, form) {
  const answer = await limits.run(
    { signIns: byAddress({ headers: await headers() }) },
    () => (form.get("password") === "right" ? { id: "ada" } : undefined),
    { failed: (user) => user === undefined },
  );
  if (!answer.ok) return "Too many attempts";
  if (answer.value === undefined) return "Wrong password";
  redirect("/things/1");
}

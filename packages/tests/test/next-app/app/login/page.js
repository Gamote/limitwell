"use client";

import { createElement, useActionState } from "react";
import { login } from "./actions.js";

export default function Login() {
  const [said, action] = useActionState(login, "");
  return createElement(
    "form",
    { action },
    createElement("input", { name: "password" }),
    createElement("p", null, said),
  );
}

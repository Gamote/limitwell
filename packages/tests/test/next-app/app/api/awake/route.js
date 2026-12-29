export const dynamic = "force-dynamic";

/** How much keeps the host awake. */
export const GET = () => Response.json(globalThis.keptAwakeFor);

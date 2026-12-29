import type { ModulesContainer } from "@nestjs/core";

/** Does the app let NestJS ask guards and interceptors for the fields of its types? By itself it asks none there. */
export function areFieldsGuarded(modules: ModulesContainer): boolean {
  return [...modules.values()].some(({ providers }) => {
    const options = providers.get("GqlModuleOptions")?.instance as GraphqlOptions | undefined;
    const asked = options?.fieldResolverEnhancers ?? [];
    return asked.includes("guards") && asked.includes("interceptors");
  });
}

interface GraphqlOptions {
  readonly fieldResolverEnhancers?: readonly string[];
}

import type { Type } from "@nestjs/common";
import { MetadataScanner, type ModulesContainer } from "@nestjs/core";

/** A method of a class that NestJS has made. */
export interface ListedMethod {
  readonly host: Type;
  readonly prototype: object;
  readonly name: string;
  // biome-ignore lint/complexity/noBannedTypes: NestJS names it so
  readonly method: Function;
}

/** Those of all controllers and providers. NestJS knows all of them before it makes the first. */
export function listMethods(modules: ModulesContainer): readonly ListedMethod[] {
  const hosts = listWrappers(modules).flatMap(({ metatype, isNotMetatype }) =>
    isNotMetatype || typeof metatype !== "function" ? [] : [metatype as Type],
  );
  return [...new Set(hosts)].flatMap(listMethodsOf);
}

/** Those of what `useFactory` and `useValue` provide. Nobody knows their class before they are made. */
export function listMadeMethods(modules: ModulesContainer): readonly ListedMethod[] {
  const hosts = listWrappers(modules).flatMap(({ instance, isNotMetatype }) => {
    const host = isNotMetatype ? Object(instance).constructor : undefined;
    return typeof host === "function" && host !== Object ? [host as Type] : [];
  });
  return [...new Set(hosts)].flatMap(listMethodsOf);
}

function listWrappers(modules: ModulesContainer) {
  return [...modules.values()].flatMap(({ controllers, providers }) => [
    ...controllers.values(),
    ...providers.values(),
  ]);
}

const scanner = new MetadataScanner();

function listMethodsOf(host: Type): readonly ListedMethod[] {
  const { prototype } = host;
  if (prototype === undefined || prototype === null) return [];
  return scanner
    .getAllMethodNames(prototype)
    .map((name) => ({ host, prototype, name, method: prototype[name] }));
}

interface NodeCrypto {
  hash(algorithm: "sha256", text: string, encoding: "base64url"): string;
}
declare const process: { getBuiltinModule(name: "node:crypto"): NodeCrypto };

/** 96 bits. Among a billion texts, the chance that any two of them share a hash is below one in a hundred billion. */
const LENGTH = 16;

/** Looked up with the first text and then kept, since to look it up costs a quarter of a hash. */
let nodeCrypto: NodeCrypto | undefined;

/** The start of a text's SHA-256. */
export function shortHash(text: string): string {
  nodeCrypto ??= process.getBuiltinModule("node:crypto");
  return nodeCrypto.hash("sha256", text, "base64url").slice(0, LENGTH);
}

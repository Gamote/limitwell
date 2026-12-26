/**
 * What HTTP calls each status. An `import` of `node:http` would read everything in it, and for that Node also loads its
 * WebSocket client, which takes some milliseconds at the start of every app.
 */
export const { STATUS_CODES } = process.getBuiltinModule("node:http");

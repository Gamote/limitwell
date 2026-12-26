/** The clock of the server, in milliseconds with a fraction. Every time in the scripts comes from here. */
export const TIME = `
local clock = redis.call('TIME')
local now = clock[1] * 1000 + clock[2] / 1000
`;

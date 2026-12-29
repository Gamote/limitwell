/** What Node calls each status with which a request is refused. Not every platform has its list. */
export const STATUS_CODES: Readonly<Record<number, string>> = {
  400: "Bad Request",
  403: "Forbidden",
  413: "Payload Too Large",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

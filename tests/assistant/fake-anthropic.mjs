// Stands in for Anthropic's library in the tests: records what it was asked and answers with
// whatever the test queued up.
export const asked = [];
export const queue = [];

class APIError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
class AuthenticationError extends APIError {}
class PermissionDeniedError extends APIError {}
class RateLimitError extends APIError {}

const answer = (path) => async (params) => {
  asked.push({ path, params });
  const next = queue.shift();
  if (next instanceof Error) throw next;
  return next;
};

export default class Anthropic {
  static APIError = APIError;
  static AuthenticationError = AuthenticationError;
  static PermissionDeniedError = PermissionDeniedError;
  static RateLimitError = RateLimitError;
  constructor(options) {
    this.options = options;
    asked.push({ path: "client", params: options });
    this.messages = { create: answer("messages") };
    this.beta = { messages: { create: answer("beta.messages") } };
  }
}

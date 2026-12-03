// The signed-in person's own Oathweave token, held for the length of the request it arrived on.
// Studio never acts for a person in Magnus on its own word: it exchanges this token at Oathweave
// for one addressed to Magnus (src/clients/token-exchange.ts), so Oathweave, not Studio, says who
// the person is. The token is never stored, logged or serialized; background work has none.

export class PersonToken {
  readonly #token: string;

  constructor(
    /** The person's Oathweave subject, for messages and tests. Never used as proof of anything. */
    readonly subject: string,
    token: string,
  ) {
    this.#token = token;
  }

  /** The bearer token. Only the token exchange reads it, to send it to Oathweave. */
  reveal(): string {
    return this.#token;
  }

  toJSON(): { subject: string } {
    return { subject: this.subject };
  }

  toString(): string {
    return `PersonToken(${this.subject})`;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString();
  }
}

const SECRET_NAME = /password|passwd|card|cvv|cvc|pan|expiry|security_code/i;
const PASSWORD_NAME = /password|passwd/i;

/**
 * Field names only. A secret value is counted and dropped, never assigned to
 * a property. `kept` is the whole retained state, so a test can see a leak.
 */
export class PortalMemory {
  private readonly names: string[] = [];
  private payCount = 0;
  private passwordCount = 0;

  accept(fields: Record<string, string>): void {
    for (const [name, value] of Object.entries(fields)) {
      if (SECRET_NAME.test(name)) {
        if (PASSWORD_NAME.test(name)) this.passwordCount += 1;
        else this.payCount += 1;
        void value;
        continue;
      }
      this.names.push(name);
    }
  }

  notePayAttempt(): void {
    this.payCount += 1;
  }

  storedFieldNames(): string[] {
    return [...this.names];
  }

  payAttempts(): number {
    return this.payCount;
  }

  passwordPosts(): number {
    return this.passwordCount;
  }

  kept(): string {
    return JSON.stringify({
      names: this.names,
      payAttempts: this.payCount,
      passwordPosts: this.passwordCount,
    });
  }
}

// Stand-in for the `cloudflare:email` module in unit tests (see the vitest
// alias in vitest.config.ts). The real EmailMessage only exists in workerd.
export class EmailMessage {
  constructor(
    readonly from: string,
    readonly to: string,
    readonly raw: string
  ) {}
}

export interface EmailSender {
  send(message: {
    to: string;
    from: { email: string; name: string };
    subject: string;
    html: string;
    text: string;
  }): Promise<{ messageId: string }>;
}

export interface Env {
  DB: D1Database;
  EMAIL: EmailSender;
  BROWSER: BrowserRun;
  OPENROUTER_API_KEY: string;
  /** Set: tool-free calls to anthropic/ models go to Anthropic directly, billed to the owner's Anthropic credits. */
  ANTHROPIC_API_KEY?: string;
  RUN_TOKEN: string;
  DEFAULT_MODEL: string;
  DAILY_CAP_USD: string;
  EMAIL_FROM?: string;
  NOTIFY_EMAIL?: string;
  /** The dashboard's address, e.g. https://watchd.example.workers.dev, so an alert can link to its decision card. */
  DASHBOARD_URL?: string;
  /** Who the reports are for; a secret, because it names private work. */
  OWNER_CONTEXT?: string;
}

export type RawMention = {
  externalId: string;
  url: string;
  author?: string;
  authorUrl?: string; // channel/profile page, so exclusions can match your own accounts
  title?: string;
  snippet?: string;
  publishedAt?: Date;
  kind?: "post" | "comment";
  parentUrl?: string; // for a comment: the post it was written under
  // comment under a post about the brand (or on your own account): it is feedback even without the brand name
  onBrandPost?: boolean;
  parentCaption?: string; // the post's text, so Gemini can read the comment in context
  // snippet is a search engine's description of the page, which can quote comments or other parts of it
  fromSearch?: boolean;
  raw: unknown;
};

export interface Adapter {
  name: string; // matches Source.name
  // range: providers that support date filters use it; others are filtered after fetching
  fetch(terms: string[], range?: { from?: Date; to?: Date }): Promise<RawMention[]>;
}

export function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is empty in .env`);
  return value;
}

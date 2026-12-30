const GOOGLE_ANTIGRAVITY_MODEL = /^(?:(?:google|models)\/)?(?:gemini|gemma)(?:[-._]|$)/i;

/** Hobotnica restricts Antigravity to Google models so third-party models run on their native providers. */
export function isAntigravityGoogleModel(slug: string): boolean {
  return GOOGLE_ANTIGRAVITY_MODEL.test(slug.trim());
}

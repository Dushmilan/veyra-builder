/**
 * Dev-only seeded login credential — WORKER-SIDE ONLY.
 *
 * Holds the plaintext password for preview seeded users (the matching
 * argon2id hash lives in lib/seed.ts as SEED_PASSWORD_HASH, which stays
 * the only credential material production code paths may touch). This
 * module exists so the review-capture worker (worker/capture-review.ts)
 * can log in to a preview as a seeded user. It must NEVER be imported
 * from app/, API routes, or anything customer-facing: a customer-facing
 * commit or artifact must not carry this plaintext.
 *
 * `SEED_USER_EMAIL` is the first seeded user (`users[0]`) of the
 * canonical consulting seed profile: consultingTemplate's first team
 * member ("Ava Stone") at the consulting profile's business slug
 * ("acme-consulting"). Pinned against buildSeedPlan in tests so the
 * constant cannot drift from the seed generator.
 */
export const SEED_DEV_PASSWORD = "Preview123!";

export const SEED_USER_EMAIL = "ava.stone@acme-consulting.example.com";

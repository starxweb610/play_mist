/**
 * utils/moderation.js
 * Player safety: blocks, reports and the word filter for free text
 * (App Store guideline 1.2, Play's user-generated content policy).
 * Tables: utils/socialSchema.js. Endpoints: controllers/api/moderationApi.js.
 */
const { getBlockedWords } = require('./displayName');

// SQL condition on the player in u.id: neither they nor the viewer has
// blocked the other. A block hides both sides from each other everywhere
// players are listed. Takes the viewer's id twice.
exports.NOT_BLOCKED = `NOT EXISTS(SELECT 1 FROM user_blocks ub
    WHERE (ub.blocker_id = ? AND ub.blocked_id = u.id)
       OR (ub.blocker_id = u.id AND ub.blocked_id = ?))`;

// Reason keys the app may send, with the label shown to admins. Keep in step
// with REPORT_REASONS in the app (components/PlayerSafetySheet.jsx).
const REPORT_REASONS = {
  name: 'Offensive name',
  photo: 'Inappropriate picture',
  bio: 'Offensive description',
  impersonation: 'Pretending to be someone else',
  cheating: 'Cheating',
  other: 'Something else',
};
exports.REPORT_REASONS = REPORT_REASONS;
exports.REPORT_DETAILS_MAX = 500;

/** Returns { reason, details } or null when the reason isn't one we offer. */
exports.parseReport = (body) => {
  const reason = String(body?.reason ?? '');
  if (!Object.hasOwn(REPORT_REASONS, reason)) return null;
  const details = String(body?.details ?? '').trim().slice(0, exports.REPORT_DETAILS_MAX);
  return { reason, details: details || null };
};

/**
 * Whether free text (an About text, a username) contains a blocked word.
 * Matches whole words, so "closer", "class" and "hello" pass; longer terms
 * also match as the start of a word ("bitches"). Like the name filter, it is
 * a first line only: reports catch what it misses.
 */
exports.containsBlockedWord = (text) => {
  const words = new Set(
    String(text ?? '').normalize('NFKC').toLowerCase()
      .split(/[^a-z0-9]+/).flatMap((w) => [w, ...w.split(/[0-9]+/)]).filter(Boolean)
  );
  for (const term of getBlockedWords()) {
    for (const w of words) {
      if (w === term || w === `${term}s`) return true;
      if (term.length >= 5 && w.startsWith(term)) return true;
      if (term === 'fuck' && w.includes(term)) return true;
    }
  }
  return false;
};

/**
 * utils/notificationPrefs.js
 * A player's push notification switches. All on by default; each is a users
 * column, so the send paths can filter recipients in the same query.
 *
 *   followingPlaying → someone I follow starts a game   (socialApi.notifyFollowers)
 *   newFollower      → someone asks to follow me, or accepts my request
 *                      (socialApi.notifyFollowRequest / notifyFollowAccepted)
 *   newGame          → a new game goes live              (fcm.sendGameLiveNotification)
 *
 * Admin "custom" announcements are not covered by any switch.
 */

const PREF_COLUMNS = Object.freeze({
  followingPlaying: 'notify_following_playing',
  newFollower:      'notify_new_follower',
  newGame:          'notify_new_game',
});

const SELECT_PREFS = Object.values(PREF_COLUMNS).join(', ');

/** The API shape from a users row (missing columns count as on). */
const prefsFromRow = (row = {}) =>
  Object.fromEntries(Object.entries(PREF_COLUMNS).map(([key, col]) => [key, row[col] !== 0 && row[col] !== false]));

/**
 * The column updates in a request body: only known keys with a boolean value.
 * @returns {{ columns: string[], values: number[] } | null} null when it has none
 */
function updatesFromBody(body = {}) {
  const columns = [];
  const values = [];
  for (const [key, col] of Object.entries(PREF_COLUMNS)) {
    if (typeof body[key] === 'boolean') {
      columns.push(col);
      values.push(body[key] ? 1 : 0);
    }
  }
  return columns.length ? { columns, values } : null;
}

module.exports = { PREF_COLUMNS, SELECT_PREFS, prefsFromRow, updatesFromBody };

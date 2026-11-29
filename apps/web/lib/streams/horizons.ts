/**
 * How far ahead "upcoming" reaches, shared by the home feed's Upcoming tab and
 * the paginated `/streams/upcoming` page so "See all upcoming" is always a true
 * superset of the cards the viewer just left. Keep the two in one place: a
 * comment-only link between two literals drifted once already.
 */
export const UPCOMING_HORIZON_HOURS = 24 * 7;
export const UPCOMING_HORIZON_DAYS = UPCOMING_HORIZON_HOURS / 24;

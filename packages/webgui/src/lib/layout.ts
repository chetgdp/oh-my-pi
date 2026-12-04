/**
 * Layout breakpoint constants.
 *
 * CSS custom properties cannot be used inside @media queries,
 * so we export the raw numbers here and use literal px values
 * in media queries with a comment naming the token.
 */

/** Sidebar appears (--bp-md) */
export const BP_MD = 720;

/** Inspector appears (--bp-lg), or from --bp-md with a mouse; only touch devices drop it below --bp-lg */
export const BP_LG = 1100;

/** Keep in sync with the inspector @media rules in shell.css */
export const INSPECTOR_QUERY = `(min-width: ${BP_LG}px), (min-width: ${BP_MD}px) and (pointer: fine)`;

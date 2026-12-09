/** Custom message type of a message injected from the peer host (SPEC 4.2). */
export const HOSTLINK_INCOMING_CUSTOM_TYPE = "hostlink:incoming";

/** Notice source shown next to a host link status line. */
export const HOSTLINK_NOTICE_SOURCE = "hostlink";

/**
 * How long `peer_send` with `expect_reply` keeps the session unsettled waiting
 * for the peer. The peer may be asleep; after this the turn ends as if no
 * answer were expected.
 */
export const PEER_REPLY_TIMEOUT_MS = 120_000;

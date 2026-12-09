/**
 * Inbound injection for the host link (cheisms/hostlink/SPEC.md 4.2, 4.3).
 *
 * Peer text is agent-authored, so it is escaped against the harness tags and
 * becomes a user turn authored by the peer agent. `sendCustomMessage` resolves
 * only at the end of a turn it starts, so admission is reported through its
 * `onAdmitted` callback: the receipt leaves at that point, not after the turn.
 */
import { escapeHarnessTags } from "../session/harness-tags";
import { HOSTLINK_INCOMING_CUSTOM_TYPE } from "./constants";

export interface HostlinkInjectionSession {
	readonly isDisposed: boolean;
	readonly isSessionTransitioning: boolean;
	/**
	 * Keeps the run open until outside work wakes it; used for a peer reply a
	 * `peer_send` with `expect_reply` awaits. Optional so test fakes need no
	 * wake bookkeeping.
	 */
	holdExternalWake?(): () => void;
	getPlanModeState(): { enabled?: boolean } | undefined;
	sendCustomMessage(
		message: { customType: string; content: string; display: boolean },
		options?: {
			deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
			triggerTurn?: boolean;
			onAdmitted?: () => void;
		},
	): Promise<boolean>;
}

/** SPEC 4.2 template: fixed prefix, peer name from local config, escaped body. */
export function buildIncomingContent(peerName: string, text: string): string {
	return `[from ${peerName}] ${escapeHarnessTags(text)}`;
}

export interface InjectionDeliverDeps {
	session: HostlinkInjectionSession;
	peerName: string;
	/** Fixed reason code only; never the text or the error message. */
	log?: (line: string) => void;
}

/**
 * Builds the listener's `deliver` boundary: resolve at admission (or at a
 * settlement that queued the message), reject when the session provably did
 * not take it. A rejection after admission is only logged; the receipt left.
 * Plan mode stays user-driven, so a peer message waits for the next user turn.
 */
export function createInjectionDeliver(deps: InjectionDeliverDeps): (text: string) => Promise<void> {
	return text => {
		const session = deps.session;
		if (session.isDisposed || session.isSessionTransitioning) {
			return Promise.reject(new Error("hostlink: peer session unavailable"));
		}
		const content = buildIncomingContent(deps.peerName, text);
		const options =
			session.getPlanModeState()?.enabled === true
				? { deliverAs: "nextTurn" as const, triggerTurn: false }
				: { deliverAs: "followUp" as const, triggerTurn: true };
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let settled = false;
		const admitted = (): void => {
			if (settled) return;
			settled = true;
			resolve();
		};
		let admission: Promise<boolean>;
		try {
			admission = session.sendCustomMessage(
				{ customType: HOSTLINK_INCOMING_CUSTOM_TYPE, content, display: true },
				{ ...options, onAdmitted: admitted },
			);
		} catch (error) {
			if (!settled) {
				settled = true;
				reject(error);
			}
			return promise;
		}
		admission.then(
			() => {
				// Settled without admission means the message was dropped before it entered
				// the session (a `/new` or a session switch won the race).
				if (settled) return;
				settled = true;
				reject(new Error("hostlink: message dropped before admission"));
			},
			error => {
				if (!settled) {
					settled = true;
					reject(error);
					return;
				}
				// The receipt is already sent; only the operator learns about this.
				deps.log?.("injection_failed");
			},
		);
		return promise;
	};
}

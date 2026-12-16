// notificationsApi — the host half of window.chatoss.notifications.
//
// A "notifications" app posts an OS notification banner. The capability is
// prompt-gated (Phase 0 trust model §2, D3): the FIRST send from an external app
// prompts the user (Allow once / Allow always / Deny); a trusted app auto-allows
// (handled in approvals.ts); built-ins are pre-approved. The security gate lives
// here + in approvals.ts — the Rust `notify` command just renders the banner and
// owns the macOS system-notification permission.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';
import { requestApproval } from './approvals';

export interface SendNotificationOptions {
    title: string;
    body?: string;
}

export interface NotificationAppContext {
    appId: string;
    appName: string;
    builtIn?: boolean;
}

/**
 * Show an OS notification on behalf of an app. External apps are approval-gated
 * (capability "notifications"); built-ins are pre-approved. Returns false if the
 * user denied, true if the notification was dispatched. Rejects off-desktop or
 * on an empty title.
 */
export const sendNotification = async (
    opts: SendNotificationOptions,
    ctx: NotificationAppContext,
): Promise<boolean> => {
    if (!hasDesktopBridge()) {
        throw new Error('Notifications need the ChatOSS desktop app.');
    }
    const title = String(opts?.title ?? '').trim();
    if (!title) {
        throw new Error('notifications.send needs a non-empty title.');
    }

    if (!ctx.builtIn) {
        const decision = await requestApproval({
            appId: ctx.appId,
            appName: ctx.appName,
            capability: 'notifications',
            what: 'Show system notifications',
            why: 'The app wants to post notification banners to your Notification Center.',
        });
        if (decision === 'denied') return false;
    }

    const body = opts?.body != null ? String(opts.body) : null;
    await invoke('notify', { req: { title, body } });
    return true;
};

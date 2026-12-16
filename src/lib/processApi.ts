// processApi — the host half of window.chatoss.process.
//
// The pipe-based subprocess API for .aip apps: spawn an arbitrary command with
// piped stdin/stdout/stderr (NO PTY — the sibling of terminal.spawn), stream
// stdout/stderr live, write to stdin, kill it. For MCP stdio servers and any
// long-running subprocess protocol where a PTY's line discipline would corrupt
// the wire format.
//
// Approval is the SAME as terminal (per command PREFIX, "Allow always"
// persists; manifest-declared prefixes pre-approved at install) — spawning a
// process is full machine access, so it rides the `terminal` capability.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { requestApproval, hasAlwaysGrant } from './approvals';

export interface ProcessSession {
    /** The Rust-minted session id (uuid). */
    id: string;
    /** Write raw bytes to the process's stdin (base64-framed). */
    write: (data: string) => Promise<void>;
    /** Kill the process and clean up. */
    kill: () => Promise<void>;
    /** Subscribe to STDOUT chunks (base64-decoded to a string). Returns an
     *  unsubscribe function. */
    onData: (callback: (chunk: string) => void) => () => void;
    /** Subscribe to STDERR chunks (base64-decoded to a string). Returns an
     *  unsubscribe function. */
    onStderr: (callback: (chunk: string) => void) => () => void;
    /** Subscribe to the EXIT event. Fires once with the exit code (null on
     *  signal/kill). Returns an unsubscribe function. */
    onExit: (callback: (code: number | null) => void) => () => void;
}

const base64ToString = (b64: string): string => {
    try {
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    } catch {
        return '';
    }
};

const stringToBase64 = (text: string): string => {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
};

/**
 * Spawn a command with piped stdin/stdout/stderr (no PTY). External apps get
 * the same per-prefix approval as terminal.exec/spawn; built-ins are
 * pre-approved. Returns a session handle or null if denied.
 */
export const spawnProcessSession = async (
    command: string,
    params: {
        appId: string;
        appName: string;
        justification: string;
        builtIn?: boolean;
        /** Command prefixes the app declared in its manifest and the user
         *  approved at install/update — these run WITHOUT a runtime prompt. */
        preApprovedPrefixes?: string[];
    },
    opts?: {
        args?: string[];
        cwd?: string | null;
        env?: Record<string, string>;
    },
): Promise<ProcessSession | null> => {
    const { appId, appName, justification, builtIn, preApprovedPrefixes } = params;

    // Approval gate — scoped to the command's FIRST TOKEN, same as terminal.
    if (!builtIn) {
        const prefix = command.trim().split(/\s+/)[0] || 'command';
        const declared = (preApprovedPrefixes ?? []).includes(prefix);
        if (!declared) {
            const alreadyGranted = await hasAlwaysGrant(appId, 'terminal', prefix);
            if (!alreadyGranted) {
                const decision = await requestApproval({
                    appId,
                    appName,
                    capability: 'terminal',
                    scope: prefix,
                    what: `Run command: ${command.slice(0, 80)}${command.length > 80 ? '…' : ''}`,
                    why: justification,
                });
                if (decision === 'denied') return null;
            }
        }
    }

    const id = await invoke<string>('process_spawn', {
        req: {
            cmd: command,
            args: opts?.args ?? [],
            cwd: opts?.cwd ?? null,
            env: opts?.env ?? {},
        },
    });

    const onData = (callback: (chunk: string) => void): (() => void) => {
        let unlisten: (() => void) | undefined;
        void (async () => {
            unlisten = await listen<string>(`chatoss://process-data/${id}`, (event) => {
                callback(base64ToString(event.payload));
            });
        })();
        return () => {
            unlisten?.();
        };
    };

    const onStderr = (callback: (chunk: string) => void): (() => void) => {
        let unlisten: (() => void) | undefined;
        void (async () => {
            unlisten = await listen<string>(`chatoss://process-stderr/${id}`, (event) => {
                callback(base64ToString(event.payload));
            });
        })();
        return () => {
            unlisten?.();
        };
    };

    const onExit = (callback: (code: number | null) => void): (() => void) => {
        let unlisten: (() => void) | undefined;
        void (async () => {
            unlisten = await listen<number | null>(`chatoss://process-exit/${id}`, (event) => {
                callback(event.payload);
            });
        })();
        return () => {
            unlisten?.();
        };
    };

    return {
        id,
        write: (data: string) => invoke('process_write', { id, dataB64: stringToBase64(data) }),
        kill: () => invoke('process_kill', { id }),
        onData,
        onStderr,
        onExit,
    };
};

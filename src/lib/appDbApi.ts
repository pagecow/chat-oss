// appDbApi — the host half of window.chatoss.db.
//
// An app that declares the "sqlite" capability gets its own PRIVATE SQLite
// database files under <app-data-dir>/app-dbs/<app-id>/<name>.db. The
// capability is declare-only (no prompt — it's the app's own storage, like
// scopedData), and it is enforced TWICE: the bridge refuses undeclared apps
// (capOff in appBridge.ts), and every Rust command re-verifies the app's
// INSTALLED manifest (src-tauri/src/app_db.rs) so app JS can't bypass the
// bridge. An app with NO installed record is an in-development (previewed) app
// and gets its own namespaced database — see authorize_app_db in app_db.rs.
// Names AND app ids are sanitized in Rust, so an app can never reach outside
// its own directory.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';

/** One result row: column name → SQLite value (string | number | boolean | null;
 *  blobs arrive as base64 strings). */
export interface AppDbRow {
    [column: string]: string | number | boolean | null;
}

const requireDesktop = (): void => {
    if (!hasDesktopBridge()) {
        throw new Error('SQLite databases need the ChatOSS desktop app.');
    }
};

/** Open (or create) the app's database `<name>`. Returns the sanitized name. */
export const appDbOpen = async (appId: string, name: string): Promise<string> => {
    requireDesktop();
    return invoke<string>('app_db_open', { appId, name: String(name ?? '') });
};

/** Run DDL/DML (CREATE TABLE, INSERT, UPDATE, DELETE, …). `params` is a JSON
 *  array bound positionally ('?' placeholders) — the SAME shape query() takes,
 *  bound by the same Rust code (app_db.rs `bind_params`). Returns the affected
 *  row count.
 *
 *  🔴 `params` used to be dropped on the floor here (the signature took none and
 *  Rust ran `conn.execute(&sql, [])`), so every parameterised write from a .aip
 *  app failed on placeholder count even though the docs and the bridge both
 *  promised it. Keep the argument threaded through all three layers. */
export const appDbExec = async (
    appId: string,
    name: string,
    sql: string,
    params?: unknown[],
): Promise<number> => {
    requireDesktop();
    return invoke<number>('app_db_exec', {
        appId,
        name: String(name ?? ''),
        sql: String(sql ?? ''),
        params: Array.isArray(params) ? params : [],
    });
};

/** Run a parameterized statement that returns rows. `params` is a JSON array
 *  bound positionally ('?' placeholders). Returns an array of row objects. */
export const appDbQuery = async (
    appId: string,
    name: string,
    sql: string,
    params?: unknown[],
): Promise<AppDbRow[]> => {
    requireDesktop();
    const rows = await invoke<AppDbRow[]>('app_db_query', {
        appId,
        name: String(name ?? ''),
        sql: String(sql ?? ''),
        params: Array.isArray(params) ? params : [],
    });
    return Array.isArray(rows) ? rows : [];
};

/** Drop the cached connection for `<name>`. The database FILE persists — close()
 *  only releases the handle. Idempotent. */
export const appDbClose = async (appId: string, name: string): Promise<void> => {
    requireDesktop();
    await invoke('app_db_close', { appId, name: String(name ?? '') });
};

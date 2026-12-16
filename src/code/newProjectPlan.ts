// The pure decision logic behind the Code sidebar's create action, shared by
// both modes, extracted so the "no template files in Code mode" rule can be
// unit-tested for real (see newProjectPlan.test.ts).
//
//   • Code mode (isCreate === false) — the action reads "New folder": create a
//     PLAIN directory for any kind of project and open it. NOTHING is written
//     into it — no app.json, no template scaffolding.
//   • Create mode (isCreate === true) — the action reads "Create new project":
//     scaffold the .aip app template (createProjectTemplate.ts) into the
//     folder and open it for editing.
//
// This module is intentionally dependency-free (kebab.ts only, itself pure) so
// `npx tsx` can load it standalone and exercise the real decision — unlike
// createProjectTemplate.ts, which pulls in the Tauri bridge. The filesystem
// work stays in CodeSection.tsx; this only decides WHICH work to do.

import { toKebab } from './kebab';

/** The last path segment of a path — handles both / and \ separators. */
const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/**
 * What the create-project handler must do, derived from the dialog fields.
 *
 * `folder` is the kebab-cased subfolder slug in BOTH variants: '' means the
 * picked folder IS the project root (nothing to create as a subfolder); a
 * non-empty slug means the project lives in <parent>/<folder>.
 */
export type NewProjectPlan =
    | {
          /** Code mode: just create/open the folder — never write template files. */
          kind: 'folder';
          folder: string;
      }
    | {
          /** Create mode: scaffold the .aip template into the project root. */
          kind: 'template';
          folder: string;
          /** Manifest display name (falls back to the folder slug, like before). */
          display: string;
          /** Folder-slug source for the manifest id suffix (toSafeIdSuffix handles ''). */
          idFolder: string;
      };

/**
 * Decide what the dialog's "Create" action must do, from the current mode and
 * the raw form fields. Pure — the caller performs the filesystem work.
 *
 * @param input.createMode  true when the sidebar is in Create mode (isCreate).
 * @param input.parent      the folder picked in the dialog (the location).
 * @param input.folderInput the raw "Project folder name" field value.
 * @param input.displayInput the raw "Display name" field value — used by
 *                          Create mode's manifest only, ignored in Code mode.
 */
export function planNewProject(input: {
    createMode: boolean;
    parent: string;
    folderInput: string;
    displayInput: string;
}): NewProjectPlan {
    // The on-disk subfolder slug. Blank means "use the picked folder itself as
    // the project root" (no subfolder) — in both modes.
    const folder = toKebab(input.folderInput);
    if (!input.createMode) {
        // Code mode: a plain new folder. The display name is deliberately not
        // used — nothing is written into the folder, so there is no manifest to
        // label and no template to interpolate. No template data exists on this
        // variant at all, which is what makes "Code mode writes no template
        // files" structural rather than a conditional the handler must respect.
        return { kind: 'folder', folder };
    }
    // Create mode: the original "Create new project" derivation, unchanged —
    // when no subfolder is named the manifest id suffix derives from the picked
    // folder's basename so the id is still meaningful (toSafeIdSuffix falls
    // back to 'myapp' for garbage names).
    const idFolder = folder || toKebab(baseName(input.parent));
    const display = input.displayInput.trim() || idFolder;
    return { kind: 'template', folder, display, idFolder };
}

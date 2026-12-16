import React from 'react';
import type { CodeMode } from '../code/codeEngineTypes';
import { MODE_OPTIONS } from '../code/pane/ModeSelector';
import { canHideMode, setModeHidden } from '../lib/modeVisibility';

// Settings → Agents → "Modes in the mode selector": one checkbox per Code mode, all checked by
// default. Unchecking a mode hides it from the mode selector and the `/` menu (the HIDDEN list is
// what is stored — lib/modeVisibility.ts explains why). The list is DERIVED from MODE_OPTIONS, so a
// mode added later gets a row here without anyone remembering to add one.
//
// Two rows can never be unchecked, and the UI says why instead of silently ignoring the click: the
// DEFAULT mode (new chats start in it) and the LAST visible mode (a selector must offer something).

const ALL_MODES: CodeMode[] = MODE_OPTIONS.map((option) => option.value);

export const ModeVisibilityField: React.FC<{
    hidden: readonly CodeMode[];
    defaultMode: CodeMode;
    onChange: (hidden: CodeMode[]) => void;
}> = ({ hidden, defaultMode, onChange }) => (
    <div className="field">
        <span className="field-label">Modes in the mode selector</span>
        <span className="field-hint">
            Uncheck the modes you don&rsquo;t use to hide them from the mode selector and the / menu. They are only
            hidden &mdash; typing the full command (for example /launch) still switches to them, and a chat already in
            a hidden mode keeps it.
        </span>
        <div className="mode-check-list" role="group" aria-label="Modes in the mode selector">
            {MODE_OPTIONS.map((option) => {
                const checked = !hidden.includes(option.value);
                const isDefault = option.value === defaultMode;
                const locked = checked && !canHideMode(option.value, hidden, ALL_MODES, defaultMode);
                return (
                    <label
                        key={option.value}
                        className={`mode-check-row${locked ? ' locked' : ''}`}
                        title={
                            locked
                                ? isDefault
                                    ? 'This is your default mode — pick another default first to hide it'
                                    : 'At least one mode has to stay in the selector'
                                : undefined
                        }
                    >
                        <input
                            type="checkbox"
                            checked={checked}
                            disabled={locked}
                            onChange={(event) =>
                                onChange(setModeHidden(hidden, option.value, !event.target.checked, ALL_MODES, defaultMode))
                            }
                        />
                        <span className="mode-check-main">
                            <span className="mode-check-name">
                                {option.name}
                                {isDefault && <span className="mode-check-tag">default</span>}
                            </span>
                            <span className="mode-check-sub">{option.sub}</span>
                        </span>
                    </label>
                );
            })}
        </div>
        {hidden.length > 0 && (
            <button type="button" className="mode-check-reset" onClick={() => onChange([])}>
                Show all modes
            </button>
        )}
    </div>
);

export default ModeVisibilityField;

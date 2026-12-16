// Shared color helpers for Kanban labels. One source of truth for the curated
// swatch palette (offered in the editor), the name→hex mapping (so the AI agent
// can say "red" instead of a hex code), and the contrast math that keeps a colored
// chip's text legible on both light and dark themes.
//
// Chips render the option's color as a fixed background with a computed black/white
// text color, so legibility is theme-independent by construction; the surrounding
// border is themed in CSS (see KanbanBoard.css .kanban-label-chip).

export interface Swatch {
    name: string;
    hex: string;
}

// Curated palette: saturated enough to read on white, not so dark it vanishes on
// black. Names double as the keywords the agent can pass to color a label option.
export const LABEL_SWATCHES: Swatch[] = [
    { name: 'red', hex: '#e23b3b' },
    { name: 'orange', hex: '#f2802e' },
    { name: 'amber', hex: '#f0a818' },
    { name: 'yellow', hex: '#e6c52c' },
    { name: 'green', hex: '#2faa55' },
    { name: 'teal', hex: '#15a89b' },
    { name: 'blue', hex: '#2f6fed' },
    { name: 'indigo', hex: '#5a5fe0' },
    { name: 'purple', hex: '#9047d6' },
    { name: 'pink', hex: '#e056a6' },
    { name: 'brown', hex: '#a3702f' },
    { name: 'gray', hex: '#7a828c' },
];

// The default color for a new option when the user/agent doesn't pick one: rotate
// through the palette by how many options the label already has, so a fresh label's
// options come out visually distinct without anyone choosing colors.
export const defaultOptionColor = (existingCount: number): string =>
    LABEL_SWATCHES[existingCount % LABEL_SWATCHES.length].hex;

// The default accent for a NEW Space: the first swatch no existing Space uses, so
// the first several spaces come out visually distinct with zero effort. Falls back
// to plain rotation once every swatch is in use.
export const nextUnusedAccent = (usedAccents: readonly string[]): string =>
    LABEL_SWATCHES.find((swatch) => !usedAccents.includes(swatch.hex))?.hex ??
    defaultOptionColor(usedAccents.length);

// Common synonyms the agent might use, mapped onto a palette name.
const COLOR_ALIASES: Record<string, string> = {
    grey: 'gray',
    silver: 'gray',
    slate: 'gray',
    cyan: 'teal',
    turquoise: 'teal',
    violet: 'purple',
    magenta: 'pink',
    rose: 'pink',
    lime: 'green',
    emerald: 'green',
    gold: 'amber',
    navy: 'indigo',
};

const HEX_RE = /^#?[0-9a-fA-F]{6}$/;

// Resolve a color the agent passed — a palette name, a known synonym, or a raw
// 6-digit hex — to a hex string. Returns undefined when nothing matches so the
// caller can fall back to a rotating default.
export const resolveColorInput = (input: string | undefined): string | undefined => {
    if (!input) return undefined;
    const raw = input.trim().toLowerCase();
    if (!raw) return undefined;
    if (HEX_RE.test(raw)) return raw.startsWith('#') ? raw : `#${raw}`;
    const name = COLOR_ALIASES[raw] ?? raw;
    const swatch = LABEL_SWATCHES.find((entry) => entry.name === name);
    return swatch?.hex;
};

// Parse a #rrggbb (or #rgb) string to [r,g,b]; defaults to mid-gray on garbage so
// the contrast math never throws on a malformed stored color.
const toRgb = (hex: string): [number, number, number] => {
    let value = hex.trim().replace('#', '');
    if (value.length === 3) value = value.split('').map((c) => c + c).join('');
    if (value.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(value)) return [128, 128, 128];
    return [
        parseInt(value.slice(0, 2), 16),
        parseInt(value.slice(2, 4), 16),
        parseInt(value.slice(4, 6), 16),
    ];
};

// Pick black or white text for a given background using perceived luminance (the
// standard sRGB-weighted formula). The 0.6 threshold leans slightly toward white
// text, which reads better on our mid-saturation palette.
export const readableTextOn = (hex: string): string => {
    const [r, g, b] = toRgb(hex);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.6 ? '#1a1a1a' : '#ffffff';
};

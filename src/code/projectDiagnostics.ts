import { pathKey, relativeUnderRoot, toPosix } from '../lib/paths';

export interface ProjectDiagnostic {
    path: string;
    line: number;
    column: number;
    code: number;
    message: string;
    severity: 'error' | 'warning';
}

/** tsc --pretty false currently prints path(line,column): error TS… . The
 * second form covers older/newer toolchains that print path:line:column. */
const PAREN = /^(.*?)\((\d+),(\d+)\):\s+(error|warning)\s+TS(\d+):\s+(.*)$/;
const COLON = /^(.*?):(\d+):(\d+)\s*-\s+(error|warning)\s+TS(\d+):\s+(.*)$/;

export const parseTypeScriptDiagnostics = (output: string): ProjectDiagnostic[] => {
    const diagnostics: ProjectDiagnostic[] = [];
    for (const line of output.split(/\r?\n/)) {
        const match = PAREN.exec(line) ?? COLON.exec(line);
        if (match) {
            diagnostics.push({
                path: match[1].trim(),
                line: Math.max(1, Number(match[2])),
                column: Math.max(1, Number(match[3])),
                severity: match[4] as 'error' | 'warning',
                code: Number(match[5]),
                message: match[6].trim(),
            });
        } else if (diagnostics.length > 0 && /^\s+\S/.test(line)) {
            // tsc wraps long errors onto indented continuation lines.
            const current = diagnostics[diagnostics.length - 1];
            current.message = `${current.message} ${line.trim()}`;
        }
    }
    return diagnostics;
};

export const isProjectTypeScriptFile = (path: string): boolean => /\.(?:[cm]?[jt]sx?)$/i.test(path);

export const diagnosticsForProjectFile = (
    output: string,
    root: string,
    filePath: string,
): ProjectDiagnostic[] => {
    const fileKey = pathKey(filePath);
    return parseTypeScriptDiagnostics(output).filter((diagnostic) => {
        const absolute = toPosix(diagnostic.path).startsWith('/') || /^[a-zA-Z]:\//.test(toPosix(diagnostic.path));
        const candidate = absolute
            ? diagnostic.path
            : `${toPosix(root).replace(/\/+$/, '')}/${toPosix(diagnostic.path).replace(/^\.\//, '')}`;
        if (pathKey(candidate) === fileKey) return true;
        const relative = relativeUnderRoot(root, diagnostic.path);
        return relative !== null && pathKey(relative) === pathKey(relativeUnderRoot(root, filePath) ?? filePath);
    });
};

/** Never use npx here: a missing local install must fail closed, not download an
 * arbitrary compiler from the network. The fixed command stays shell-safe. */
export const typeScriptCheckCommand = (platform: string): string =>
    platform === 'windows' ? 'node_modules\\.bin\\tsc.cmd --noEmit --pretty false' : './node_modules/.bin/tsc --noEmit --pretty false';

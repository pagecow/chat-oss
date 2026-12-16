import React from 'react';
import { DiffEditor } from '@monaco-editor/react';
import { getLanguage } from '../components/CodeEditor';

// Read-only side-by-side diff of the open file: `original` is the baseline (the
// on-disk content when the file was opened / last saved), `modified` is the
// current buffer. An agent edit shows up here as a diff against the baseline.
interface DiffViewProps {
    fileName: string;
    original: string;
    modified: string;
    theme: 'vs' | 'vs-dark';
}

const DiffView: React.FC<DiffViewProps> = ({ fileName, original, modified, theme }) => (
    <div className="code-diff">
        <DiffEditor
            height="100%"
            language={getLanguage(fileName)}
            original={original}
            modified={modified}
            theme={theme}
            options={{
                readOnly: true,
                renderSideBySide: true,
                automaticLayout: true,
                minimap: { enabled: false },
                fontSize: 13,
                scrollBeyondLastLine: false,
                renderOverviewRuler: false,
            }}
        />
    </div>
);

export default DiffView;

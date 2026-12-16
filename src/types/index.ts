export interface ChatMessage {
    role: 'user' | 'assistant' | 'system';
    content: string;
}

export interface FileNode {
     name: string;
     path: string;
     isDirectory: boolean;
     children?: FileNode[];
}

export interface ExecOutput {
     stdout: string;
     stderr: string;
     exitCode: number;
}

export type ProjectFile = {
     name: string;
     path: string;
     content: string;
     isDirectory: boolean;
};

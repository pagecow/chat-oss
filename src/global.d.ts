declare namespace monaco {
     export interface IStandaloneCodeEditor {
         addCommand(binding: number, handler: () => void): void;
         getModel(): monaco.editor.IStandaloneCodeModel | null;
         setValue(value: string): void;
     }
     export interface IStandaloneCodeModel {
         getValue(): string;
     }
     namespace editor {
         interface IStandaloneCodeModel {}
     }
}

declare module 'monaco-editor' {
     export default monaco.editor;
}

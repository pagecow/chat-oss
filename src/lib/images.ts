// Helpers for attaching images to chat messages. Images are downscaled and
// re-encoded so payloads (and localStorage) stay small, then sent to Ollama as
// base64 for vision-capable models.

export interface Attachment {
    id: string;
    dataUrl: string;
    name: string;
}

const MAX_DIMENSION = 1280;
const JPEG_QUALITY = 0.85;

export const isImageFile = (file: File): boolean => file.type.startsWith('image/');

const createId = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const readAsDataUrl = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error ?? new Error('Could not read file'));
        reader.readAsDataURL(file);
    });

const loadImage = (src: string): Promise<HTMLImageElement> =>
    new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('Could not decode image'));
        image.src = src;
    });

// Read a File, downscale it to fit MAX_DIMENSION, and return a JPEG data URL.
// Falls back to the original data URL if the canvas isn't available.
export async function fileToAttachment(file: File): Promise<Attachment> {
    const original = await readAsDataUrl(file);

    try {
        const image = await loadImage(original);
        let { width, height } = image;
        if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
            const scale = MAX_DIMENSION / Math.max(width, height);
            width = Math.round(width * scale);
            height = Math.round(height * scale);
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        if (context) {
            context.drawImage(image, 0, 0, width, height);
            return { id: createId(), dataUrl: canvas.toDataURL('image/jpeg', JPEG_QUALITY), name: file.name };
        }
    } catch {
        // fall through to the original
    }

    return { id: createId(), dataUrl: original, name: file.name };
}

// Read a non-image File as a base64 data URL (preserving the original MIME type so
// download/open round-trip correctly), without the downscaling images get. Used
// for Kanban card file attachments so download and open-in-default-app can recover
// the real bytes from the stored dataUrl.
export const fileToDataUrlAttachment = async (file: File): Promise<Attachment> => {
    const dataUrl = await readAsDataUrl(file);
    return { id: createId(), dataUrl, name: file.name };
};

// Strip the "data:image/...;base64," prefix — Ollama wants the raw base64.
export const dataUrlToBase64 = (dataUrl: string): string => {
    const comma = dataUrl.indexOf(',');
    return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
};

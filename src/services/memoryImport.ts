import { unzipSync } from 'fflate';

import { containsSecret } from './memorySafety.js';

/**
 * Memory import from another AI assistant.
 *
 * Users arrive with an export from ChatGPT/Claude/etc: usually a zip of
 * Markdown or JSON files, sometimes a single Markdown file. Rather than trying
 * to understand every vendor's schema, the importer extracts plain text and lets
 * one model pass turn it into structured facts — which is exactly the job the
 * extractor already does for conversations.
 *
 * Nothing is written here: the caller decides whether to persist. Secret
 * screening runs on every extracted chunk before the model ever sees it.
 */

const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS = 24_000;

export type ImportedFile = { name: string; text: string };

export type MemoryImportResult = {
  files: ImportedFile[];
  /** Concatenated, screened text ready for extraction. */
  text: string;
  truncated: boolean;
  skipped: string[];
};

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function isTextFile(name: string): boolean {
  return /\.(md|markdown|txt|json|csv)$/i.test(name);
}

/** Pulls readable text out of a JSON export without assuming a schema. */
function textFromJson(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const chunks: string[] = [];
    const walk = (value: unknown, depth: number) => {
      if (depth > 6 || chunks.length > 400) return;
      if (typeof value === 'string') {
        if (value.trim().length > 8) chunks.push(value.trim());
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item, depth + 1);
        return;
      }
      if (value && typeof value === 'object') {
        for (const item of Object.values(value as Record<string, unknown>)) walk(item, depth + 1);
      }
    };
    walk(parsed, 0);
    return chunks.join('\n');
  } catch {
    return raw;
  }
}

/**
 * Accepts a base64 zip/markdown payload.
 *
 * Zip members are decoded individually so one binary entry (an avatar, a PDF)
 * cannot poison the whole import.
 */
export function parseMemoryArchive(input: {
  /** Base64 of the uploaded bytes. */
  base64?: string;
  /** Plain text, used when the client sent a .md file directly. */
  text?: string;
  filename?: string;
}): MemoryImportResult {
  const skipped: string[] = [];
  const files: ImportedFile[] = [];

  if (input.text && input.text.trim()) {
    files.push({ name: input.filename ?? 'import.md', text: input.text.trim() });
  }

  if (input.base64) {
    const binary = Uint8Array.from(Buffer.from(input.base64, 'base64'));
    if (binary.byteLength > MAX_ARCHIVE_BYTES) {
      throw new Error(`压缩包过大（上限 ${MAX_ARCHIVE_BYTES / 1024 / 1024}MB）`);
    }

    // A zip always starts with "PK\x03\x04"; anything else is treated as text.
    const isZip =
      binary[0] === 0x50 && binary[1] === 0x4b && (binary[2] === 3 || binary[2] === 5);
    if (!isZip) {
      files.push({ name: input.filename ?? 'import.txt', text: decodeText(binary).trim() });
    } else {
      let entries: Record<string, Uint8Array>;
      try {
        entries = unzipSync(binary);
      } catch (error) {
        throw new Error(
          `无法解压：${error instanceof Error ? error.message : '压缩格式不受支持'}`,
        );
      }
      for (const [name, bytes] of Object.entries(entries)) {
        if (name.endsWith('/')) continue;
        if (!isTextFile(name)) {
          skipped.push(name);
          continue;
        }
        const raw = decodeText(bytes);
        const text = /\.json$/i.test(name) ? textFromJson(raw) : raw;
        if (text.trim()) files.push({ name, text: text.trim() });
      }
    }
  }

  if (files.length === 0) {
    throw new Error('没有找到可导入的文本内容（支持 .zip 内的 .md/.txt/.json）');
  }

  // Secret screen before anything reaches the model or the database.
  let joined = '';
  let truncated = false;
  for (const file of files) {
    if (containsSecret(file.text)) {
      skipped.push(`${file.name}（含疑似密码/验证码，已跳过）`);
      continue;
    }
    if (joined.length >= MAX_TEXT_CHARS) {
      truncated = true;
      break;
    }
    const remaining = MAX_TEXT_CHARS - joined.length;
    joined += `${joined ? '\n\n' : ''}### ${file.name}\n${file.text.slice(0, remaining)}`;
    if (file.text.length > remaining) truncated = true;
  }

  if (!joined.trim()) {
    throw new Error('导入内容全部被安全过滤跳过（可能含密码/验证码）');
  }

  return { files, text: joined, truncated, skipped };
}
